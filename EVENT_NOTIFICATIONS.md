# Arangtik Event & Notification Master Specification (Production Grade)
> **Centralized, Dynamic & Multi-Channel Notification Engine**  
> **Version:** 2.0.0 | **Architecture:** Event-Driven (EDA) + Redis BullMQ + Firebase HTTP v1  
> **Controllable via Admin Panel:** Dynamic copy, localization, placeholders, channel routing, quiet hours & action buttons.

---

## 1. Architectural Highlights

```
                       [ DOMAIN EVENT EMITTED ]
       (Order, FrequentConnect, Hardware IoT, Subscription, Wardrobe)
                                  │
                                  ▼
               [ Notification Orchestrator / Dispatcher ]
                                  │
         ┌────────────────────────┼────────────────────────┐
         ▼                        ▼                        ▼
[ Rate Limiter & ]       [ Template Resolver ]    [ Target User Resolver ]
[ Quiet Hours Engine ]   (Redis Cache / Mongo)    (Active FCM Tokens, Devices,
         │                        │                Preferences, Locale)
         │                        ▼                        │
         └──────────────► [ Payload Builder ] ◄────────────┘
                         (Substitutes {{vars}})
                                  │
                                  ▼
                    [ BullMQ Persistent Queue ]
                  (Exponential backoff, Priority)
                                  │
         ┌────────────────────────┼────────────────────────┐
         ▼                        ▼                        ▼
  [ FCM HTTP v1 ]          [ In-App Inbox ]         [ SMS / WhatsApp ]
(Push to Android/iOS)    (Persisted in DB /       (Critical Alerts /
                          Real-time Socket.IO)     OTP Fallback)
```

### Core Production Pillars:
1. **Dynamic Templating & i18n:** Every notification text, title, banner image, and deep-link is editable by Admins at runtime per language (`en`, `hi`, etc.).
2. **Actor Perspectives:** A single event (e.g. `ORDER_CREATED`) automatically triggers role-specific messages to the **Customer**, **Vendor**, and **Admin Operations**.
3. **Interactive Action Buttons:** Direct CTAs in the notification shade (e.g., *[Accept]* / *[Reject]* for Vendors; *[Pay Now]* for Bills; *[Connect]* for Walkie-Talkie).
4. **FCM Delivery Optimization:** Custom Android Notification Channels, TTL (Time-To-Live), Collapse Keys to prevent spamming, and Priority (`HIGH` vs `NORMAL`).
5. **Anti-Spam & Quiet Hours Guard:** Automatically delays non-critical marketing/reminders during sleep hours (10:00 PM – 8:00 AM) unless marked `CRITICAL_SECURITY` or `REALTIME_CALL`.

---

## 2. Global Technical Standards

### FCM Channel Matrix (Android Notification Channels)
| Channel ID | Name | Importance | Sound | Vibration |
| :--- | :--- | :--- | :--- | :--- |
| `arangtik_urgent_calls` | Walkie-Talkie & Calls | `HIGH` (Max) | `walkie_ring.mp3` | Long pattern |
| `arangtik_orders` | Orders & Deliveries | `HIGH` | `order_chime.mp3` | Default |
| `arangtik_hardware_alerts` | Smart Hardware Alerts | `HIGH` | `security_alert.mp3` | Fast double |
| `arangtik_wallet_billing` | Wallet, Payments & Coins | `DEFAULT` | `coin_drop.mp3` | Default |
| `arangtik_stylist_wardrobe` | AI Stylist & Reminders | `DEFAULT` | `gentle_bell.mp3` | Soft |
| `arangtik_marketing` | Offers & Community | `LOW` | `default` | Off / Silent |

### Standard Data Payload Structure (Sent to Mobile App)
Every push notification includes a standardized `data` payload so the mobile client (Flutter/React Native) can perform background routing and state synchronization:
```json
{
  "notificationId": "6749...",
  "eventKey": "ORDER_READY_FOR_DELIVERY",
  "category": "ORDERS",
  "priority": "HIGH",
  "clickAction": "FLUTTER_NOTIFICATION_CLICK",
  "deepLink": "arangtik://orders/ORD-98421",
  "route": "/orders/detail",
  "routeParams": "{\"orderId\":\"ORD-98421\",\"status\":\"READY_FOR_DELIVERY\"}",
  "actions": "[{\"id\":\"track\",\"title\":\"Live Track\"},{\"id\":\"call_agent\",\"title\":\"Call Driver\"}]",
  "collapseKey": "order_ORD-98421",
  "timestamp": "1732958400000"
}
```

---

## 3. Comprehensive Master Event Catalog

---

### Category A: Orders & Doorstep Laundry Services

#### 1. `ORDER_CREATED`
* **Trigger:** Customer places a new laundry, dry-cleaning, or product order.
* **Recipients & Messages:**
  * **Customer (`USER`):**
    * **Title:** `Order #{{orderNumber}} Placed! 🧺`
    * **Body:** `Hi {{userName}}, we've received your request for {{serviceName}} (₹{{totalAmount}}). Assigning a local expert now.`
    * **Actions:** `[View Order]`
  * **Admin Operations (`ADMIN`):**
    * **Title:** `New Order in {{clusterName}}`
    * **Body:** `Order #{{orderNumber}} (₹{{totalAmount}}) waiting for vendor assignment.`
* **Variables:** `userName`, `orderNumber`, `serviceName`, `totalAmount`, `clusterName`, `orderId`
* **Channel ID:** `arangtik_orders` | **Priority:** `HIGH` | **TTL:** 86400s (24h)
* **Deep Link:** `arangtik://orders/{{orderId}}`

#### 2. `ORDER_VENDOR_ASSIGNED`
* **Trigger:** Backend assigns order to an approved vendor partner.
* **Recipients & Messages:**
  * **Customer (`USER`):**
    * **Title:** `Vendor Assigned for #{{orderNumber}} 🤝`
    * **Body:** `{{vendorName}} from {{clusterName}} will handle your garments. Pickup scheduled soon.`
  * **Vendor Partner (`VENDOR`):**
    * **Title:** `New Order Assigned! 🚨`
    * **Body:** `Order #{{orderNumber}} in {{clusterName}} requires pickup by {{pickupTime}}. Tap to review.`
    * **Actions:** `[Accept Order]`, `[Decline]`
* **Variables:** `userName`, `vendorName`, `orderNumber`, `clusterName`, `pickupTime`, `orderId`
* **Channel ID:** `arangtik_orders` | **Priority:** `HIGH` | **Sound:** `order_chime.mp3`

#### 3. `ORDER_PICKUP_EN_ROUTE`
* **Trigger:** Delivery executive taps "Out for Pickup" in the vendor app.
* **Recipients & Messages:**
  * **Customer (`USER`):**
    * **Title:** `Executive on the Way for Pickup 🛵`
    * **Body:** `{{agentName}} is arriving at your doorstep in ~{{etaMinutes}} mins for order #{{orderNumber}}. Keep clothes ready!`
    * **Actions:** `[Call Executive]`, `[Live Track]`
* **Variables:** `userName`, `orderNumber`, `agentName`, `agentPhone`, `etaMinutes`, `orderId`
* **Channel ID:** `arangtik_orders` | **Priority:** `HIGH` | **TTL:** 3600s (1h)

#### 4. `ORDER_PICKED_UP`
* **Trigger:** Laundry garments inspected and collected (`status: 'PICKED_UP'`).
* **Recipients & Messages:**
  * **Customer (`USER`):**
    * **Title:** `{{itemCount}} Items Picked Up ✅`
    * **Body:** `Garments for order #{{orderNumber}} collected by {{vendorName}}. Care processing has begun.`
* **Variables:** `userName`, `orderNumber`, `itemCount`, `vendorName`, `orderId`
* **Channel ID:** `arangtik_orders` | **Priority:** `NORMAL`

#### 5. `ORDER_PROCESSING_UPDATE`
* **Trigger:** Vendor updates care milestone (e.g. *Washing*, *Steam Ironing*, *Dry Cleaning Complete*).
* **Recipients & Messages:**
  * **Customer (`USER`):**
    * **Title:** `Order #{{orderNumber}}: {{stageName}} ✨`
    * **Body:** `Your garments are currently in {{stageName}} with premium fabric protection.`
* **Variables:** `userName`, `orderNumber`, `stageName`, `orderId`
* **Channel ID:** `arangtik_orders` | **Priority:** `NORMAL` | **Collapse Key:** `order_stage_{{orderId}}`

#### 6. `ORDER_READY_FOR_DELIVERY`
* **Trigger:** Order packed and dispatched (`status: 'READY_FOR_DELIVERY'`).
* **Recipients & Messages:**
  * **Customer (`USER`):**
    * **Title:** `Out for Delivery! 🚚`
    * **Body:** `Your fresh garments for #{{orderNumber}} are on the way with {{agentName}}. Expected by {{expectedTime}}.`
    * **Actions:** `[Call Agent]`, `[View PIN/OTP]`
* **Variables:** `userName`, `orderNumber`, `expectedTime`, `agentName`, `agentPhone`, `deliveryOtp`, `orderId`
* **Channel ID:** `arangtik_orders` | **Priority:** `HIGH` | **Sound:** `order_chime.mp3`

#### 7. `ORDER_DELIVERED`
* **Trigger:** Delivery confirmed via OTP or customer signature (`status: 'DELIVERED'`).
* **Recipients & Messages:**
  * **Customer (`USER`):**
    * **Title:** `Order #{{orderNumber}} Delivered 🎉`
    * **Body:** `Delivered fresh to your doorstep! Please rate your laundry care experience with {{vendorName}}.`
    * **Actions:** `[Rate 5 Stars ⭐]`, `[View Invoice]`
* **Variables:** `userName`, `orderNumber`, `vendorName`, `orderId`
* **Channel ID:** `arangtik_orders` | **Priority:** `HIGH`

#### 8. `ORDER_CANCELLED`
* **Trigger:** Order cancelled due to rejection, user request, or operational conflict.
* **Recipients & Messages:**
  * **Customer (`USER`):**
    * **Title:** `Order #{{orderNumber}} Cancelled`
    * **Body:** `Your order was cancelled ({{cancelReason}}). {{refundNote}}`
  * **Vendor (`VENDOR`):**
    * **Title:** `Order #{{orderNumber}} Cancelled by User`
    * **Body:** `Customer cancelled order #{{orderNumber}}. Disregard this pickup task.`
* **Variables:** `userName`, `orderNumber`, `cancelReason`, `refundNote`, `orderId`
* **Channel ID:** `arangtik_orders` | **Priority:** `HIGH`

---

### Category B: Payments, Wallet & Billing

#### 9. `PAYMENT_SUCCESS`
* **Trigger:** Razorpay webhook or cash collection confirmed (`payment.status: 'PAID'`).
* **Customer (`USER`):**
  * **Title:** `Payment Received: ₹{{amount}} ✅`
  * **Body:** `Payment for order #{{orderNumber}} confirmed via {{paymentMethod}}. Invoice is ready.`
  * **Actions:** `[Download Invoice]`
* **Variables:** `userName`, `orderNumber`, `amount`, `paymentMethod`, `transactionId`, `orderId`
* **Channel ID:** `arangtik_wallet_billing` | **Priority:** `HIGH`

#### 10. `PAYMENT_FAILED`
* **Trigger:** Payment gateway failure or transaction dropped.
* **Customer (`USER`):**
  * **Title:** `Payment Failed for #{{orderNumber}} ⚠️`
  * **Body:** `Transaction of ₹{{amount}} could not be completed. Tap to retry securely.`
  * **Actions:** `[Retry Payment]`
* **Variables:** `userName`, `orderNumber`, `amount`, `orderId`
* **Channel ID:** `arangtik_wallet_billing` | **Priority:** `HIGH`

#### 11. `PAYMENT_PENDING_REMINDER`
* **Trigger:** COD/Invoice pending after delivery past due hours.
* **Customer (`USER`):**
  * **Title:** `Pending Bill for Order #{{orderNumber}}`
  * **Body:** `Hi {{userName}}, an outstanding balance of ₹{{amount}} is pending for your recent service. Pay now with 1 tap.`
  * **Actions:** `[Pay ₹{{amount}}]`
* **Variables:** `userName`, `orderNumber`, `amount`, `dueDate`, `orderId`
* **Channel ID:** `arangtik_wallet_billing` | **Priority:** `NORMAL` | **Quiet Hours:** Respected

---

### Category C: Subscriptions & Coins Economy

#### 12. `SUBSCRIPTION_ACTIVATED`
* **Trigger:** User buys or upgrades to an Arangtik membership plan.
* **Customer (`USER`):**
  * **Title:** `You're Now on {{planName}} Plan! 🌟`
  * **Body:** `Hi {{userName}}, enjoy unlimited AI styling, priority laundry turnaround, and 15% discount until {{expiryDate}}.`
  * **Actions:** `[Explore Perks]`
* **Variables:** `userName`, `planName`, `expiryDate`
* **Channel ID:** `arangtik_wallet_billing` | **Priority:** `HIGH`

#### 13. `SUBSCRIPTION_EXPIRING_SOON`
* **Trigger:** 3 days and 24 hours before subscription expiration.
* **Customer (`USER`):**
  * **Title:** `{{daysLeft}} Days Left on {{planName}} Membership ⏳`
  * **Body:** `Renew today to keep your complimentary laundry pickups and active AI Wardrobe perks.`
  * **Actions:** `[Renew Now - Special Offer]`
* **Variables:** `userName`, `planName`, `daysLeft`, `expiryDate`, `renewalDiscount`
* **Channel ID:** `arangtik_wallet_billing` | **Priority:** `HIGH` | **Quiet Hours:** Respected

#### 14. `COINS_CREDITED`
* **Trigger:** User buys coin bundle or earns referral/cashback coins.
* **Customer (`USER`):**
  * **Title:** `🪙 +{{coinsCount}} Coins Added!`
  * **Body:** `Your Arangtik Coin balance is now {{newBalance}}. Use coins for virtual try-on and wardrobe AI.`
  * **Actions:** `[Check Wallet]`
* **Variables:** `userName`, `coinsCount`, `newBalance`, `creditSource`
* **Channel ID:** `arangtik_wallet_billing` | **Priority:** `NORMAL`

#### 15. `COINS_LOW_BALANCE`
* **Trigger:** User tries an AI styling action without sufficient coin balance.
* **Customer (`USER`):**
  * **Title:** `Low Coin Balance ({{currentBalance}} Left)`
  * **Body:** `You need {{requiredCoins}} coins to run this AI Wardrobe feature. Recharge coins in 10 seconds.`
  * **Actions:** `[Top Up Coins]`
* **Variables:** `userName`, `currentBalance`, `requiredCoins`
* **Channel ID:** `arangtik_wallet_billing` | **Priority:** `NORMAL`

---

### Category D: Frequent Connect (FC) & Walkie-Talkie Communication

#### 16. `FC_INCOMING_WALKIE_CALL`
* **Trigger:** Incoming peer-to-peer or cluster walkie-talkie audio ping.
* **Customer (`USER`) / Admin (`ADMIN`):**
  * **Title:** `📻 Walkie-Talkie Call: {{callerName}}`
  * **Body:** `{{callerName}} is calling from {{clusterName}}. Tap to answer or hold to speak.`
  * **Actions:** `[Accept Call]`, `[Decline]`
* **Variables:** `callerName`, `clusterName`, `sessionId`, `channelId`
* **Channel ID:** `arangtik_urgent_calls` | **Priority:** `HIGH` (Max)
* **Sound:** `walkie_ring.mp3` | **TTL:** 30 seconds (Drops if not answered immediately)
* **Collapse Key:** `walkie_call_{{sessionId}}`

#### 17. `FC_CLUSTER_ANNOUNCEMENT`
* **Trigger:** Society or Cluster admin broadcasts an important message.
* **All Cluster Residents (`USER`):**
  * **Title:** `📢 {{clusterName}} Alert: {{announcementTitle}}`
  * **Body:** `{{summaryText}}. Tap to read full details from facility management.`
  * **Actions:** `[Read Announcement]`
* **Variables:** `clusterName`, `announcementTitle`, `summaryText`, `announcementId`
* **Channel ID:** `arangtik_orders` | **Priority:** `HIGH` | **Sound:** `announcement.mp3`

#### 18. `FC_NEW_CHAT_MESSAGE`
* **Trigger:** Message sent to user in a 1-to-1 or group room while app is backgrounded.
* **Customer (`USER`):**
  * **Title:** `{{senderName}} ({{roomTitle}})`
  * **Body:** `{{messageSnippet}}`
  * **Actions:** `[Reply Directly]`
* **Variables:** `senderName`, `roomTitle`, `messageSnippet`, `roomId`
* **Channel ID:** `arangtik_orders` | **Priority:** `HIGH` | **Collapse Key:** `chat_{{roomId}}`

#### 19. `FC_WALKIE_MISSED_CALL`
* **Trigger:** Walkie-talkie call timed out or declined.
* **Customer (`USER`):**
  * **Title:** `Missed Walkie Call: {{callerName}}`
  * **Body:** `Missed voice call at {{callTime}}. Tap to call back.`
  * **Actions:** `[Call Back]`
* **Variables:** `callerName`, `clusterName`, `callTime`, `callerId`
* **Channel ID:** `arangtik_orders` | **Priority:** `NORMAL`

---

### Category E: Smart Hardware & IoT (Kitchen Box & Hubs)

#### 20. `HARDWARE_CAPTURE_READY`
* **Trigger:** Smart Kitchen Box triggers camera and finishes AI pantry upload.
* **Customer (`USER`):**
  * **Title:** `New Pantry Snapshot Ready 📸`
  * **Body:** `{{deviceName}} updated your pantry inventory at {{captureTime}}. Tap to check spice/grain levels.`
  * **Actions:** `[View Snapshot]`
* **Variables:** `userName`, `deviceName`, `captureTime`, `deviceId`, `captureId`
* **Channel ID:** `arangtik_hardware_alerts` | **Priority:** `NORMAL`

#### 21. `HARDWARE_DEVICE_OFFLINE`
* **Trigger:** Smart Hub or Kitchen Box loses cloud heartbeat for > 15 minutes.
* **Customer (`USER`) & Ops (`ADMIN`):**
  * **Title:** `⚠️ Hardware Offline: {{deviceName}}`
  * **Body:** `Your {{deviceName}} in {{locationName}} disconnected at {{offlineSince}}. Check Wi-Fi or adapter connection.`
  * **Actions:** `[Troubleshoot Guide]`
* **Variables:** `deviceName`, `locationName`, `offlineSince`, `deviceId`
* **Channel ID:** `arangtik_hardware_alerts` | **Priority:** `HIGH` | **Sound:** `security_alert.mp3`

#### 22. `HARDWARE_DEVICE_ONLINE`
* **Trigger:** Smart device boots up and establishes MQTT/WebSocket socket connection.
* **Customer (`USER`):**
  * **Title:** `{{deviceName}} Reconnected ✅`
  * **Body:** `Device is back online and streaming telemetry.`
* **Variables:** `deviceName`, `locationName`, `deviceId`
* **Channel ID:** `arangtik_hardware_alerts` | **Priority:** `NORMAL`

#### 23. `HARDWARE_LOW_BATTERY`
* **Trigger:** IoT sensor/hub battery drops below 15%.
* **Customer (`USER`):**
  * **Title:** `Low Battery Alert: {{deviceName}} ({{batteryLevel}}%) 🪫`
  * **Body:** `Please connect {{deviceName}} to the power supply to prevent inventory monitoring downtime.`
* **Variables:** `deviceName`, `batteryLevel`, `deviceId`
* **Channel ID:** `arangtik_hardware_alerts` | **Priority:** `HIGH`

---

### Category F: AI Stylist & Digital Wardrobe

#### 24. `AI_OUTFIT_SUGGESTION_READY`
* **Trigger:** AI Stylist worker generates curated morning or event outfits.
* **Customer (`USER`):**
  * **Title:** `Your Outfit of the Day is Ready! ✨`
  * **Body:** `Good morning {{userName}}! Your AI Stylist selected a great {{occasion}} match from your closet.`
  * **Actions:** `[View Outfit]`
* **Variables:** `userName`, `occasion`, `weatherSnippet`, `outfitId`
* **Channel ID:** `arangtik_stylist_wardrobe` | **Priority:** `NORMAL` | **Quiet Hours:** 7:30 AM dispatch

#### 25. `AI_GARMENT_ANALYSIS_COMPLETED`
* **Trigger:** Deep learning model extracts fabric, color, type & care labels from photo.
* **Customer (`USER`):**
  * **Title:** `Garment Digitized Successfully 👗`
  * **Body:** `Your {{garmentName}} is now in your smart wardrobe with personalized wash & iron rules.`
  * **Actions:** `[Open Wardrobe]`
* **Variables:** `userName`, `garmentName`, `itemId`
* **Channel ID:** `arangtik_stylist_wardrobe` | **Priority:** `NORMAL`

#### 26. `WARDROBE_LAUNDRY_REMINDER`
* **Trigger:** Unwashed garments in virtual basket exceed threshold (e.g. 5+ pieces).
* **Customer (`USER`):**
  * **Title:** `Laundry Pile Reminder 🧺`
  * **Body:** `You have {{unwashedCount}} unwashed garments waiting. Book a pickup in 30 seconds for clean clothes by tomorrow.`
  * **Actions:** `[Book Doorstep Pickup]`
* **Variables:** `userName`, `unwashedCount`
* **Channel ID:** `arangtik_stylist_wardrobe` | **Priority:** `NORMAL` | **Rate Limit:** Max once per 3 days

#### 27. `AVATAR_3D_GENERATED`
* **Trigger:** User 3D Virtual Try-On avatar generation finishes rendering.
* **Customer (`USER`):**
  * **Title:** `Your 3D Digital Avatar is Ready! 👤`
  * **Body:** `Virtual try-on unlocked! See how your wardrobe clothes fit your personalized body model.`
  * **Actions:** `[Try On Outfits]`
* **Variables:** `userName`, `avatarId`
* **Channel ID:** `arangtik_stylist_wardrobe` | **Priority:** `NORMAL`

---

### Category G: Jewellery & Valuables Management

#### 28. `JEWELLERY_VAULT_ALERT`
* **Trigger:** High-value item checked out, transferred, or marked for repair.
* **Customer (`USER`):**
  * **Title:** `Vault Activity: {{itemName}} 💍`
  * **Body:** `{{itemName}} status changed to '{{newStatus}}' on {{timestamp}}. If this wasn't authorized, tap immediately.`
  * **Actions:** `[Audit Log]`, `[Secure Vault]`
* **Variables:** `userName`, `itemName`, `newStatus`, `timestamp`, `itemId`
* **Channel ID:** `arangtik_hardware_alerts` | **Priority:** `HIGH` | **Sound:** `security_alert.mp3`

#### 29. `JEWELLERY_AUDIT_DUE`
* **Trigger:** Scheduled monthly audit date arrives.
* **Customer (`USER`):**
  * **Title:** `Valuables Audit Reminder 🛡️`
  * **Body:** `Hi {{userName}}, verify your {{itemCount}} registered jewellery items to keep your valuation report updated.`
  * **Actions:** `[Start Quick Audit]`
* **Variables:** `userName`, `itemCount`
* **Channel ID:** `arangtik_stylist_wardrobe` | **Priority:** `NORMAL`

---

### Category H: Authentication & Account Security

#### 30. `AUTH_WELCOME`
* **Trigger:** New user registration & phone verification completed.
* **Customer (`USER`):**
  * **Title:** `Welcome to Arangtik, {{userName}}! 🌸`
  * **Body:** `Your AI-powered home, wardrobe & laundry care partner is ready. Take a 1-minute quick tour!`
  * **Actions:** `[Start Tour]`
* **Variables:** `userName`
* **Channel ID:** `arangtik_orders` | **Priority:** `NORMAL`

#### 31. `AUTH_NEW_DEVICE_LOGIN`
* **Trigger:** Account signed in from an unrecognized device token / user agent / IP.
* **Customer (`USER`):**
  * **Title:** `New Login Detected 🔐`
  * **Body:** `Logged in from {{deviceModel}} in {{cityName}} at {{loginTime}}. If this wasn't you, revoke access immediately.`
  * **Actions:** `[It Was Me]`, `[Lock Account]`
* **Variables:** `userName`, `deviceModel`, `cityName`, `loginTime`
* **Channel ID:** `arangtik_hardware_alerts` | **Priority:** `HIGH` | **Sound:** `security_alert.mp3`

#### 32. `AUTH_PASSWORD_OR_PIN_CHANGED`
* **Trigger:** Security credentials updated.
* **Customer (`USER`):**
  * **Title:** `Security Credentials Changed`
  * **Body:** `Your password or PIN was updated on {{timestamp}}. Contact support if you did not request this.`
* **Variables:** `userName`, `timestamp`
* **Channel ID:** `arangtik_orders` | **Priority:** `HIGH`

---

### Category I: Marketing & System Broadcasts

#### 33. `MARKETING_PROMO_BROADCAST`
* **Trigger:** Admin schedules promotional campaign for a cluster, city, or all users.
* **Customer (`USER`):**
  * **Title:** `{{promoTitle}} 🎁`
  * **Body:** `{{promoBody}}. Use promo code {{couponCode}} for {{discountPercent}}% off!`
  * **Actions:** `[Claim Offer]`
* **Variables:** `promoTitle`, `promoBody`, `couponCode`, `discountPercent`, `bannerImageUrl`, `campaignId`
* **Channel ID:** `arangtik_marketing` | **Priority:** `LOW` | **Quiet Hours:** Strictly Enforced

#### 34. `SYSTEM_MAINTENANCE_ALERT`
* **Trigger:** Admin issues scheduled cloud maintenance or feature rollout notice.
* **All Roles (`USER`, `VENDOR`, `ADMIN`):**
  * **Title:** `Scheduled Maintenance Notice ⚙️`
  * **Body:** `Arangtik services will undergo scheduled maintenance on {{maintenanceDate}} ({{timeWindow}}).`
* **Variables:** `maintenanceDate`, `timeWindow`
* **Channel ID:** `arangtik_orders` | **Priority:** `HIGH`

---

## 4. Multi-Language (i18n) Support in Admin Panel

Every template in the database stores copies indexed by language code:
```javascript
{
  templateKey: "ORDER_READY_FOR_DELIVERY",
  languages: {
    en: {
      title: "Out for Delivery! 🚚",
      body: "Your order #{{orderNumber}} is fresh, packed, and out for delivery with {{agentName}}."
    },
    hi: {
      title: "डिलीवरी के लिए तैयार! 🚚",
      body: "आपका ऑर्डर #{{orderNumber}} पूरी तरह तैयार है और {{agentName}} द्वारा डिलीवर किया जा रहा है।"
    }
  }
}
```
* If the user's mobile app language is Hindi (`hi`), the dispatcher automatically selects the Hindi version; otherwise, it falls back cleanly to English (`en`).

---

## 5. Summary Table: Event to Channel & Action Matrix

| Event Key | Channel ID | Priority | Sound | Interactive Actions | Quiet Hours Safe? |
| :--- | :--- | :---: | :--- | :--- | :---: |
| `ORDER_CREATED` | `arangtik_orders` | `HIGH` | `default` | `[View Order]` | No (Instant) |
| `ORDER_VENDOR_ASSIGNED` | `arangtik_orders` | `HIGH` | `order_chime` | `[Accept]`, `[Decline]` | No (Instant) |
| `ORDER_PICKUP_EN_ROUTE` | `arangtik_orders` | `HIGH` | `default` | `[Track]`, `[Call]` | No (Instant) |
| `ORDER_PICKED_UP` | `arangtik_orders` | `NORMAL`| `default` | - | Yes |
| `ORDER_READY_FOR_DELIVERY` | `arangtik_orders` | `HIGH` | `order_chime` | `[Call Agent]`, `[View OTP]` | No (Instant) |
| `ORDER_DELIVERED` | `arangtik_orders` | `HIGH` | `default` | `[Rate 5 Stars ⭐]` | No (Instant) |
| `PAYMENT_SUCCESS` | `arangtik_wallet_billing`| `HIGH` | `default` | `[View Invoice]` | No (Instant) |
| `SUBSCRIPTION_EXPIRING_SOON` | `arangtik_wallet_billing`| `HIGH` | `default` | `[Renew Now]` | Yes |
| `FC_INCOMING_WALKIE_CALL` | `arangtik_urgent_calls` | `HIGH` | `walkie_ring` | `[Answer]`, `[Decline]` | No (Bypasses) |
| `HARDWARE_DEVICE_OFFLINE` | `arangtik_hardware_alerts`| `HIGH`| `security_alert`| `[Troubleshoot]` | No (Alert) |
| `AI_OUTFIT_SUGGESTION_READY`| `arangtik_stylist_wardrobe`| `NORMAL`| `gentle_bell` | `[View Outfit]` | Yes (Morning) |
| `AUTH_NEW_DEVICE_LOGIN` | `arangtik_hardware_alerts`| `HIGH` | `security_alert`| `[Lock Account]` | No (Security) |
| `MARKETING_PROMO_BROADCAST` | `arangtik_marketing` | `LOW` | `default` | `[Claim Offer]` | Yes (Strict) |
