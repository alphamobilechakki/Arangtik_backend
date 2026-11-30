# Arangtik Centralized FCM Notification System: Senior Engineering Architecture & Implementation Plan
> **Production-Grade, Enterprise Resilient, Event-Driven Notification System**  
> **Target Stack:** Node.js, Express, MongoDB (Mongoose), Redis (BullMQ), Firebase Admin SDK (HTTP v1), Socket.IO  
> **Compliance & Standards:** Idempotency Guards, User Preferences, Timezone-Aware Quiet Hours, Token Auto-Pruning, Template Versioning & Audit Logs.

---

## 1. Senior Engineer Review: Identified Gaps & Production Hardening

A naive notification system will fail in production under scale, concurrency, and real-world mobile behavior. Here are the **8 architectural safeguards** implemented to make this system enterprise-ready:

| Production Risk | Naive Implementation | Senior Engineering Solution |
| :--- | :--- | :--- |
| **Duplicate Push Spam** | Network retry or duplicate webhook sends 2x/3x notifications to customer. | **Idempotency & Dedup Keys** (`dedupKey = notif:{eventKey}:{userId}:{resourceId}`). 5-min Redis SETNX window. |
| **FCM HTTP v1 Crash** | Passing numbers/booleans or payloads >4KB throws FCM 400 rejection. | **Payload Normalizer**: Strictly converts all `data` values to strings and validates payload size < 4KB. |
| **Middle-of-Night Spam** | Server in UTC fires promotional reminder at 2:30 AM local time. | **Timezone-Aware Quiet Hours**: Inspects user's timezone (`Asia/Kolkata` default); defers non-critical alerts to 8:30 AM. |
| **User Privacy & Opt-Out** | User receives marketing/reminders even if they want only order alerts. | **User Preference Granularity**: Checks user's channel & category opt-in flags before dispatching. |
| **Stale Device Token Leak** | Dead or reinstalled app tokens accumulate, wasting FCM quota. | **Automated Token Pruner**: Immediately deactivates `UNREGISTERED` tokens on multicast response. |
| **Admin Template Typos** | Admin saves unclosed `{{userName` or invalid placeholder, breaking push. | **Template Linter & Validator**: Pre-validates brackets and allowed variable whitelist before saving. |
| **Admin Audit Trail** | Nobody knows who changed a production notification text or when. | **Template Versioning & Audit**: Tracks `version`, `updatedBy` (Admin ID), and revision history. |
| **In-App Real-time Lag** | User is inside app but badge doesn't update until page refresh. | **Dual Dispatch (FCM + Socket.IO)**: Emits real-time socket event `notification:new` for instant badge update. |

---

## 2. Updated File & Folder Structure

```
Backend/
├── src/
│   ├── config/
│   │   ├── firebase.config.js                    # [Existing] Firebase Admin SDK singleton & mock mode
│   │   └── redis.config.js                       # [Existing] Redis client connection
│   │
│   ├── modules/
│   │   ├── notification/                         # Core Notification Domain
│   │   │   ├── deviceToken.model.js              # [Existing] User device FCM tokens & metadata
│   │   │   ├── notification.model.js             # [Existing] User in-app notification inbox history
│   │   │   ├── notificationPreference.model.js   # [NEW] User category opt-ins & quiet hours prefs
│   │   │   ├── template.model.js                 # [NEW] Dynamic templates with i18n, variables & versioning
│   │   │   ├── campaign.model.js                 # [NEW] Admin broadcast & marketing campaigns
│   │   │   ├── notification.service.js           # [Enhanced] User notification & inbox queries
│   │   │   ├── notification.controller.js        # [Existing] User-facing routes (get inbox, mark read)
│   │   │   ├── notification.routes.js            # [Existing] /api/v1/notifications
│   │   │   ├── notification.validation.js        # [Existing] Input validation schemas
│   │   │   │
│   │   │   ├── dispatcher/                       # [NEW] Central Event Engine
│   │   │   │   ├── notificationDispatcher.js     # Unified facade with deduplication & preference checks
│   │   │   │   ├── templateEngine.js             # {{variable}} parser, linter & locale resolver
│   │   │   │   ├── templateCache.js              # Redis cache with instant invalidation
│   │   │   │   └── payloadSanitizer.js           # FCM HTTP v1 string-only & size limiter
│   │   │   │
│   │   │   └── admin/                            # [NEW] Admin Panel Management
│   │   │       ├── adminNotification.controller.js # CRUD templates, test send, campaigns
│   │   │       ├── adminNotification.routes.js     # /api/v1/admin/notifications/*
│   │   │       ├── adminNotification.service.js    # Business logic, audit log & analytics
│   │   │       └── adminNotification.validation.js # Template syntax & variable whitelist validation
│   │   │
│   │   └── admin/
│   │       └── admin.routes.js                   # [Existing] Mounts /admin/notifications
│   │
│   ├── queues/                                   # BullMQ Background Processing
│   │   ├── notification/                         # [NEW] Asynchronous Push Queue
│   │   │   ├── notification.queue.js             # Job producer (sendPush, sendBroadcast, scheduleDeferred)
│   │   │   └── notification.worker.js            # Consumer: batching, retries, FCM v1, Socket.IO sync
│   │   └── index.js                              # [Existing] Registers and starts all workers
│   │
│   └── scripts/
│       └── seedNotificationTemplates.js          # [NEW] Seeds all 35 default event templates
```

---

## 3. Database Models (Senior Engineering Specifications)

### A. `NotificationTemplate` (`template.model.js`)
```javascript
{
  templateKey: { type: String, required: true, unique: true, index: true }, // e.g. 'ORDER_READY_FOR_DELIVERY'
  name: { type: String, required: true },                                    // 'Out for Delivery'
  description: { type: String },
  category: { 
    type: String, 
    enum: ['ORDERS', 'PAYMENTS', 'SUBSCRIPTIONS', 'FREQUENT_CONNECT', 'HARDWARE', 'AI_STYLIST', 'JEWELLERY', 'SECURITY', 'MARKETING', 'SYSTEM'],
    required: true,
    index: true
  },
  targetRole: { type: String, enum: ['USER', 'VENDOR', 'ADMIN', 'ALL'], default: 'USER' },
  
  // Multi-Language Support
  languages: {
    en: {
      title: { type: String, required: true },
      body: { type: String, required: true }
    },
    hi: {
      title: { type: String },
      body: { type: String }
    }
  },
  
  // Whitelist of allowed dynamic variables for syntax checking
  variables: [{ type: String }], // e.g. ['userName', 'orderNumber', 'expectedTime', 'agentName']
  
  // Channel controls
  channels: {
    fcm: { type: Boolean, default: true },
    inApp: { type: Boolean, default: true },
    sms: { type: Boolean, default: false },
    whatsapp: { type: Boolean, default: false }
  },
  
  // FCM Android / iOS Technical Delivery Tuning
  fcmConfig: {
    channelId: { type: String, default: 'arangtik_orders' },
    sound: { type: String, default: 'default' },
    priority: { type: String, enum: ['high', 'normal'], default: 'high' },
    ttlSeconds: { type: Number, default: 86400 }, // Time-to-live
    collapseKeyPrefix: { type: String, default: '' },
    clickAction: { type: String, default: 'FLUTTER_NOTIFICATION_CLICK' },
    deepLink: { type: String, default: 'arangtik://orders/{{orderId}}' }
  },
  
  // Operational rules
  bypassQuietHours: { type: Boolean, default: false }, // true for Walkie-Talkie & Security alerts
  isActive: { type: Boolean, default: true, index: true },
  
  // Enterprise Audit & Versioning
  version: { type: Number, default: 1 },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
  history: [
    {
      version: Number,
      languages: Object,
      fcmConfig: Object,
      updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
      updatedAt: { type: Date, default: Date.now }
    }
  ]
}
```

### B. `NotificationPreference` (`notificationPreference.model.js`)
Allows users to personalize their notifications:
```javascript
{
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', unique: true, index: true },
  categories: {
    ORDERS: { type: Boolean, default: true },
    PAYMENTS: { type: Boolean, default: true },
    FREQUENT_CONNECT: { type: Boolean, default: true },
    HARDWARE: { type: Boolean, default: true },
    AI_STYLIST: { type: Boolean, default: true },
    JEWELLERY: { type: Boolean, default: true },
    MARKETING: { type: Boolean, default: true }
  },
  channels: {
    push: { type: Boolean, default: true },
    inApp: { type: Boolean, default: true },
    sms: { type: Boolean, default: false }
  },
  timezone: { type: String, default: 'Asia/Kolkata' },
  quietHours: {
    enabled: { type: Boolean, default: true },
    startHour: { type: Number, default: 22 }, // 10:00 PM
    endHour: { type: Number, default: 8 }     // 8:00 AM
  }
}
```

---

## 4. Phase-by-Phase Senior Engineering Roadmap

```mermaid
flowchart TD
    subgraph Phase 1 [Phase 1: Schemas & Seed]
        M1["Template & Campaign Models"]
        M2["User Preferences Model"]
        M3["Seed 35 Master Events"]
    end

    subgraph Phase 2 [Phase 2: Core Dispatcher]
        D1["Template Engine (Linter + Cache)"]
        D2["Payload Sanitizer (FCM HTTP v1)"]
        D3["Idempotency & Quiet Hours Engine"]
    end

    subgraph Phase 3 [Phase 3: BullMQ & FCM Worker]
        Q1["Notification Queue (BullMQ)"]
        Q2["FCM HTTP v1 Multicast Worker"]
        Q3["Invalid Token Auto-Prune"]
        Q4["Socket.IO Live Sync"]
    end

    subgraph Phase 4 [Phase 4: Admin Panel APIs]
        A1["Template CRUD + Versioning"]
        A2["Live Preview & Variable Linter"]
        A3["Test Send & Broadcast Campaign Engine"]
    end

    subgraph Phase 5 [Phase 5: Domain Integration]
        I1["Orders & Laundry Hooks"]
        I2["Frequent Connect & Walkie PTT Hooks"]
        I3["Hardware, IoT & AI Worker Hooks"]
        I4["Auth & Security Hooks"]
    end

    subgraph Phase 6 [Phase 6: E2E Verification]
        V1["Unit & Integration Tests"]
        V2["FCM Mock & Live Validation"]
    end

    Phase 1 --> Phase 2 --> Phase 3 --> Phase 4 --> Phase 5 --> Phase 6
```

### Detailed Phase Execution Breakdown:

#### Phase 1: Models, Schemas & Master Seeding
* Create `src/modules/notification/template.model.js`.
* Create `src/modules/notification/notificationPreference.model.js`.
* Create `src/modules/notification/campaign.model.js`.
* Build `src/scripts/seedNotificationTemplates.js` containing all 35 events with English & Hindi defaults.
* Add npm script: `"seed:notifications": "node scripts/seedNotificationTemplates.js"`.

#### Phase 2: Dispatcher Core, Sanitizer & Cache
* Create `templateEngine.js`:
  * String replacement: replaces `{{key}}` with sanitized value.
  * Linter: verifies unclosed braces and checks unknown variables.
* Create `templateCache.js`:
  * Redis `GET / SETEX` with fallback to in-memory `Map` if Redis is temporarily unreachable.
* Create `payloadSanitizer.js`:
  * Ensures every field in the `data` payload is a `string` (converts numbers/booleans/objects safely).
  * Enforces the 4KB limit to prevent FCM HTTP 400 rejection.
* Build `notificationDispatcher.js`:
  * Checks Redis deduplication window (`SETNX notif:dedup:{key}:{userId}:{resourceId}`).
  * Checks `NotificationPreference` (if user opted out of marketing, aborts gracefully).
  * Evaluates quiet hours against user timezone (defers if non-urgent).

#### Phase 3: BullMQ Background Queue & Worker
* Create `src/queues/notification/notification.queue.js`:
  * Defines BullMQ producer with exponential backoff retry (`attempts: 3`).
* Create `src/queues/notification/notification.worker.js`:
  * Retrieves target user active tokens from `DeviceToken`.
  * Calls `messaging.sendEachForMulticast()`.
  * Auto-deactivates dead tokens (`messaging/registration-token-not-registered`).
  * Creates `Notification` document (in-app history).
  * Emits `socket.to(userId).emit('notification:new', doc)` for real-time badge sync.
* Register worker in `src/queues/index.js`.

#### Phase 4: Admin Panel REST Endpoints
* Mount routes under `/api/v1/admin/notifications`:
  * `GET /templates`: List all templates with filters and search.
  * `GET /templates/:key`: Get template details and allowed variable list.
  * `PUT /templates/:key`: Update template text, channels, sound, or toggle status (saves audit revision).
  * `POST /templates/test`: Dispatch test push to admin device token with dummy variables.
  * `POST /broadcast`: Create broadcast campaign targeting all users, vendors, or specific cluster.
  * `GET /analytics`: Live delivery rates, token health, and failure counts.

#### Phase 5: Domain Services Integration
* Connect single-line dispatch calls in:
  * `order.service.js` (Created, Pickup, In Process, Ready for Delivery, Delivered, Cancelled)
  * `transaction.controller.js` (Payment Success/Fail)
  * `frequentConnect` controllers/sockets (Walkie call, announcement)
  * `aiStylist.worker.js` & `garmentAi.worker.js` (AI recommendations ready)
  * `hardware` (Kitchen Box capture & offline alerts)
  * `auth.service.js` (Welcome, new device login)

#### Phase 6: E2E Verification & Test Suite
* Run load/unit test verifying:
  * Zero dropped events under rapid consecutive triggers.
  * Proper fallback to mock mode if FCM credentials are not in local dev environment.
  * Proper deduplication preventing duplicate sends.
  * Immediate token deactivation on unregistered errors.

---

## 5. Developer Code Example: How Services Will Trigger Notifications

After this architecture is built, triggering any notification in any controller or service is clean, readable, and decoupled:

```javascript
const notificationDispatcher = require('../notification/dispatcher/notificationDispatcher');

// Example: When order status changes to 'READY_FOR_DELIVERY'
await notificationDispatcher.send('ORDER_READY_FOR_DELIVERY', {
  userId: order.customerId,
  resourceId: order._id.toString(), // Used for idempotency deduplication
  variables: {
    userName: customer.name,
    orderNumber: order.orderNumber,
    expectedTime: '4:30 PM',
    agentName: agent.name,
    agentPhone: agent.phone,
    orderId: order._id.toString()
  },
  customData: {
    screen: 'ORDER_DETAIL',
    orderId: order._id.toString()
  }
});
```
* **No hardcoded text** in the controller.
* **Non-blocking**: Takes < 5ms to validate and queue into BullMQ.
* **Resilient**: Background worker handles retries, FCM delivery, in-app storage, and Socket.IO badge sync.
