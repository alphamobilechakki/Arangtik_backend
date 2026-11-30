const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const mongoose = require('mongoose');
const connectDB = require('../src/config/db.config');
const NotificationTemplate = require('../src/modules/notification/template.model');

const FORCE_OVERWRITE = process.argv.includes('--force');

/**
 * Master Notification Templates Seed Data
 * Matches EVENT_NOTIFICATIONS.md (v2.0.0)
 */
const DEFAULT_TEMPLATES = [
  // =========================================================================
  // CATEGORY A: ORDERS & DOORSTEP LAUNDRY SERVICES
  // =========================================================================
  {
    templateKey: 'ORDER_CREATED',
    name: 'Order Placed (Customer)',
    description: 'Sent to customer immediately when a new service or laundry order is placed.',
    category: 'ORDERS',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'Order #{{orderNumber}} Placed! 🧺',
        body: "Hi {{userName}}, we've received your request for {{serviceName}} (₹{{totalAmount}}). Assigning a local expert now.",
      },
      hi: {
        title: 'ऑर्डर #{{orderNumber}} कन्फर्म हो गया! 🧺',
        body: 'नमस्ते {{userName}}, {{serviceName}} (₹{{totalAmount}}) के लिए आपका ऑर्डर मिल गया है। जल्द ही एक्सपर्ट असाइन किया जाएगा।',
      },
    },
    variables: ['userName', 'orderNumber', 'serviceName', 'totalAmount', 'orderId'],
    sampleVariables: {
      userName: 'Aarav',
      orderNumber: 'ORD-1042',
      serviceName: 'Steam Ironing & Wash',
      totalAmount: '350',
      orderId: '6749a1234567890abcdef123',
    },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_orders',
      sound: 'default',
      priority: 'high',
      ttlSeconds: 86400,
      deepLink: 'arangtik://orders/{{orderId}}',
      actions: [{ id: 'view_order', title: 'View Order', deepLink: 'arangtik://orders/{{orderId}}' }],
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'ORDER_CREATED_ADMIN',
    name: 'New Order Alert (Admin)',
    description: 'Sent to admin operations when a new order is placed in a cluster.',
    category: 'ORDERS',
    targetRole: 'ADMIN',
    languages: {
      en: {
        title: 'New Order in {{clusterName}}',
        body: 'Order #{{orderNumber}} (₹{{totalAmount}}) waiting for vendor assignment.',
      },
      hi: {
        title: '{{clusterName}} में नया ऑर्डर',
        body: 'ऑर्डर #{{orderNumber}} (₹{{totalAmount}}) वेंडर असाइनमेंट के लिए प्रतीक्षा में है।',
      },
    },
    variables: ['clusterName', 'orderNumber', 'totalAmount', 'orderId'],
    sampleVariables: {
      clusterName: 'Greenwood Residency',
      orderNumber: 'ORD-1042',
      totalAmount: '350',
      orderId: '6749a1234567890abcdef123',
    },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_orders',
      sound: 'default',
      priority: 'high',
      ttlSeconds: 86400,
      deepLink: 'arangtik://admin/orders/{{orderId}}',
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'ORDER_VENDOR_ASSIGNED',
    name: 'Vendor Assigned (Customer)',
    description: 'Sent to customer when a vendor partner is assigned to their order.',
    category: 'ORDERS',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'Vendor Assigned for #{{orderNumber}} 🤝',
        body: '{{vendorName}} from {{clusterName}} will handle your garments. Pickup scheduled soon.',
      },
      hi: {
        title: 'ऑर्डर #{{orderNumber}} के लिए वेंडर असाइन हुआ 🤝',
        body: '{{clusterName}} से {{vendorName}} आपके कपड़ों की देखभाल करेंगे। पिकअप जल्द होगा।',
      },
    },
    variables: ['vendorName', 'orderNumber', 'clusterName', 'orderId'],
    sampleVariables: {
      vendorName: 'Sparkle Dry Cleaners',
      orderNumber: 'ORD-1042',
      clusterName: 'Greenwood Residency',
      orderId: '6749a1234567890abcdef123',
    },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_orders',
      sound: 'order_chime.mp3',
      priority: 'high',
      ttlSeconds: 86400,
      deepLink: 'arangtik://orders/{{orderId}}',
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'VENDOR_NEW_ORDER_ASSIGNED',
    name: 'New Order Assigned (Vendor)',
    description: 'Sent to vendor partner when a new order is assigned to them.',
    category: 'ORDERS',
    targetRole: 'VENDOR',
    languages: {
      en: {
        title: 'New Order Assigned! 🚨',
        body: 'Order #{{orderNumber}} in {{clusterName}} requires pickup by {{pickupTime}}. Tap to review.',
      },
      hi: {
        title: 'नया ऑर्डर मिला है! 🚨',
        body: '{{clusterName}} में ऑर्डर #{{orderNumber}} का पिकअप {{pickupTime}} तक करना है।',
      },
    },
    variables: ['orderNumber', 'clusterName', 'pickupTime', 'orderId'],
    sampleVariables: {
      orderNumber: 'ORD-1042',
      clusterName: 'Greenwood Residency',
      pickupTime: '4:00 PM',
      orderId: '6749a1234567890abcdef123',
    },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_orders',
      sound: 'order_chime.mp3',
      priority: 'high',
      ttlSeconds: 86400,
      deepLink: 'arangtik://vendor/orders/{{orderId}}',
      actions: [
        { id: 'accept_order', title: 'Accept Order', deepLink: 'arangtik://vendor/orders/{{orderId}}/accept' },
        { id: 'decline_order', title: 'Decline', deepLink: 'arangtik://vendor/orders/{{orderId}}/decline' },
      ],
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'ORDER_PICKUP_EN_ROUTE',
    name: 'Executive En Route for Pickup',
    description: 'Sent when delivery executive is on the way to pick up garments.',
    category: 'ORDERS',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'Executive on the Way for Pickup 🛵',
        body: '{{agentName}} is arriving at your doorstep in ~{{etaMinutes}} mins for order #{{orderNumber}}. Keep clothes ready!',
      },
      hi: {
        title: 'पिकअप के लिए एग्जीक्यूटिव आ रहे हैं 🛵',
        body: '{{agentName}} ऑर्डर #{{orderNumber}} के लिए लगभग {{etaMinutes}} मिनट में पहुँच रहे हैं। कपड़े तैयार रखें!',
      },
    },
    variables: ['agentName', 'etaMinutes', 'orderNumber', 'agentPhone', 'orderId'],
    sampleVariables: {
      agentName: 'Ramesh',
      etaMinutes: '10',
      orderNumber: 'ORD-1042',
      agentPhone: '+919876543210',
      orderId: '6749a1234567890abcdef123',
    },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_orders',
      sound: 'default',
      priority: 'high',
      ttlSeconds: 3600,
      deepLink: 'arangtik://orders/{{orderId}}',
      actions: [
        { id: 'call_agent', title: 'Call Executive' },
        { id: 'live_track', title: 'Live Track', deepLink: 'arangtik://orders/{{orderId}}/track' },
      ],
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'ORDER_PICKED_UP',
    name: 'Garments Picked Up',
    description: 'Sent when garments are collected from the customer.',
    category: 'ORDERS',
    targetRole: 'USER',
    languages: {
      en: {
        title: '{{itemCount}} Items Picked Up ✅',
        body: 'Garments for order #{{orderNumber}} collected by {{vendorName}}. Care processing has begun.',
      },
      hi: {
        title: '{{itemCount}} कपड़े पिकअप हो गए ✅',
        body: '{{vendorName}} ने ऑर्डर #{{orderNumber}} के कपड़े ले लिए हैं। धुलाई प्रक्रिया शुरू हो गई है।',
      },
    },
    variables: ['itemCount', 'orderNumber', 'vendorName', 'orderId'],
    sampleVariables: {
      itemCount: '8',
      orderNumber: 'ORD-1042',
      vendorName: 'Sparkle Dry Cleaners',
      orderId: '6749a1234567890abcdef123',
    },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_orders',
      sound: 'default',
      priority: 'normal',
      ttlSeconds: 86400,
      deepLink: 'arangtik://orders/{{orderId}}',
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'ORDER_PROCESSING_UPDATE',
    name: 'Order Processing Milestone',
    description: 'Sent when garments enter washing, dry cleaning, or steam ironing.',
    category: 'ORDERS',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'Order #{{orderNumber}}: {{stageName}} ✨',
        body: 'Your garments are currently in {{stageName}} with premium fabric protection.',
      },
      hi: {
        title: 'ऑर्डर #{{orderNumber}}: {{stageName}} ✨',
        body: 'आपके कपड़े अभी {{stageName}} स्टेज में हैं।',
      },
    },
    variables: ['orderNumber', 'stageName', 'orderId'],
    sampleVariables: {
      orderNumber: 'ORD-1042',
      stageName: 'Steam Ironing',
      orderId: '6749a1234567890abcdef123',
    },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_orders',
      sound: 'default',
      priority: 'normal',
      ttlSeconds: 86400,
      collapseKeyPrefix: 'order_stage_',
      deepLink: 'arangtik://orders/{{orderId}}',
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'ORDER_READY_FOR_DELIVERY',
    name: 'Order Out for Delivery',
    description: 'Sent when order is packed and dispatched for delivery.',
    category: 'ORDERS',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'Out for Delivery! 🚚',
        body: 'Your fresh garments for #{{orderNumber}} are on the way with {{agentName}}. Expected by {{expectedTime}}.',
      },
      hi: {
        title: 'डिलीवरी के लिए तैयार! 🚚',
        body: 'ऑर्डर #{{orderNumber}} के ताज़ा कपड़े {{agentName}} द्वारा {{expectedTime}} तक डिलीवर किए जाएंगे।',
      },
    },
    variables: ['orderNumber', 'agentName', 'expectedTime', 'agentPhone', 'deliveryOtp', 'orderId'],
    sampleVariables: {
      orderNumber: 'ORD-1042',
      agentName: 'Ramesh',
      expectedTime: '6:15 PM',
      agentPhone: '+919876543210',
      deliveryOtp: '4829',
      orderId: '6749a1234567890abcdef123',
    },
    channels: { fcm: true, inApp: true, sms: true, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_orders',
      sound: 'order_chime.mp3',
      priority: 'high',
      ttlSeconds: 86400,
      deepLink: 'arangtik://orders/{{orderId}}',
      actions: [
        { id: 'call_agent', title: 'Call Agent' },
        { id: 'view_otp', title: 'View OTP', deepLink: 'arangtik://orders/{{orderId}}' },
      ],
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'ORDER_DELIVERED',
    name: 'Order Delivered',
    description: 'Sent when order is handed over and marked delivered.',
    category: 'ORDERS',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'Order #{{orderNumber}} Delivered 🎉',
        body: 'Delivered fresh to your doorstep! Please rate your laundry care experience with {{vendorName}}.',
      },
      hi: {
        title: 'ऑर्डर #{{orderNumber}} डिलीवर हो गया 🎉',
        body: 'आपके कपड़े सुरक्षित डिलीवर कर दिए गए हैं! कृपया {{vendorName}} के साथ अपना अनुभव रेट करें।',
      },
    },
    variables: ['orderNumber', 'vendorName', 'orderId'],
    sampleVariables: {
      orderNumber: 'ORD-1042',
      vendorName: 'Sparkle Dry Cleaners',
      orderId: '6749a1234567890abcdef123',
    },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_orders',
      sound: 'default',
      priority: 'high',
      ttlSeconds: 86400,
      deepLink: 'arangtik://orders/{{orderId}}/review',
      actions: [
        { id: 'rate_order', title: 'Rate 5 Stars ⭐', deepLink: 'arangtik://orders/{{orderId}}/review' },
        { id: 'view_invoice', title: 'View Invoice', deepLink: 'arangtik://orders/{{orderId}}/receipt' },
      ],
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'ORDER_CANCELLED',
    name: 'Order Cancelled (Customer)',
    description: 'Sent to customer when an order is cancelled.',
    category: 'ORDERS',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'Order #{{orderNumber}} Cancelled',
        body: 'Your order was cancelled ({{cancelReason}}). {{refundNote}}',
      },
      hi: {
        title: 'ऑर्डर #{{orderNumber}} रद्द किया गया',
        body: 'आपका ऑर्डर रद्द कर दिया गया है ({{cancelReason}})। {{refundNote}}',
      },
    },
    variables: ['orderNumber', 'cancelReason', 'refundNote', 'orderId'],
    sampleVariables: {
      orderNumber: 'ORD-1042',
      cancelReason: 'Requested by customer',
      refundNote: 'Refund initiated to source.',
      orderId: '6749a1234567890abcdef123',
    },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_orders',
      sound: 'default',
      priority: 'high',
      ttlSeconds: 86400,
      deepLink: 'arangtik://orders/{{orderId}}',
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'ORDER_CANCELLED_VENDOR',
    name: 'Order Cancelled (Vendor)',
    description: 'Sent to vendor when an assigned order is cancelled.',
    category: 'ORDERS',
    targetRole: 'VENDOR',
    languages: {
      en: {
        title: 'Order #{{orderNumber}} Cancelled by User',
        body: 'Customer cancelled order #{{orderNumber}}. Disregard this pickup task.',
      },
      hi: {
        title: 'यूज़र द्वारा ऑर्डर #{{orderNumber}} रद्द',
        body: 'ग्राहक ने ऑर्डर #{{orderNumber}} रद्द कर दिया है। कृपया इस पिकअप को रोक दें।',
      },
    },
    variables: ['orderNumber', 'orderId'],
    sampleVariables: {
      orderNumber: 'ORD-1042',
      orderId: '6749a1234567890abcdef123',
    },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_orders',
      sound: 'default',
      priority: 'high',
      ttlSeconds: 86400,
      deepLink: 'arangtik://vendor/orders/{{orderId}}',
    },
    bypassQuietHours: false,
  },

  // =========================================================================
  // CATEGORY B: PAYMENTS, WALLET & BILLING
  // =========================================================================
  {
    templateKey: 'PAYMENT_SUCCESS',
    name: 'Payment Received',
    description: 'Sent when an order or invoice payment is confirmed.',
    category: 'PAYMENTS',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'Payment Received: ₹{{amount}} ✅',
        body: 'Payment for order #{{orderNumber}} confirmed via {{paymentMethod}}. Invoice is ready.',
      },
      hi: {
        title: 'भुगतान प्राप्त हुआ: ₹{{amount}} ✅',
        body: 'ऑर्डर #{{orderNumber}} के लिए {{paymentMethod}} से भुगतान सफल रहा। रसीद तैयार है।',
      },
    },
    variables: ['amount', 'orderNumber', 'paymentMethod', 'transactionId', 'orderId'],
    sampleVariables: {
      amount: '350',
      orderNumber: 'ORD-1042',
      paymentMethod: 'UPI',
      transactionId: 'pay_PQR123456',
      orderId: '6749a1234567890abcdef123',
    },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_wallet_billing',
      sound: 'default',
      priority: 'high',
      ttlSeconds: 86400,
      deepLink: 'arangtik://orders/{{orderId}}/receipt',
      actions: [{ id: 'download_invoice', title: 'Download Invoice', deepLink: 'arangtik://orders/{{orderId}}/receipt' }],
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'PAYMENT_FAILED',
    name: 'Payment Failed',
    description: 'Sent when a payment transaction fails or drops.',
    category: 'PAYMENTS',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'Payment Failed for #{{orderNumber}} ⚠️',
        body: 'Transaction of ₹{{amount}} could not be completed. Tap to retry securely.',
      },
      hi: {
        title: 'ऑर्डर #{{orderNumber}} का भुगतान विफल ⚠️',
        body: '₹{{amount}} का भुगतान पूरा नहीं हो सका। पुनः प्रयास करने के लिए टैप करें।',
      },
    },
    variables: ['orderNumber', 'amount', 'orderId'],
    sampleVariables: {
      orderNumber: 'ORD-1042',
      amount: '350',
      orderId: '6749a1234567890abcdef123',
    },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_wallet_billing',
      sound: 'default',
      priority: 'high',
      ttlSeconds: 86400,
      deepLink: 'arangtik://orders/{{orderId}}/pay',
      actions: [{ id: 'retry_payment', title: 'Retry Payment', deepLink: 'arangtik://orders/{{orderId}}/pay' }],
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'PAYMENT_PENDING_REMINDER',
    name: 'Pending Bill Reminder',
    description: 'Sent when an invoice remains unpaid after delivery.',
    category: 'PAYMENTS',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'Pending Bill for Order #{{orderNumber}}',
        body: 'Hi {{userName}}, an outstanding balance of ₹{{amount}} is pending for your recent service. Pay now with 1 tap.',
      },
      hi: {
        title: 'ऑर्डर #{{orderNumber}} का बकाया बिल',
        body: 'नमस्ते {{userName}}, आपकी सेवा के लिए ₹{{amount}} का भुगतान बाकी है। अभी भुगतान करने के लिए टैप करें।',
      },
    },
    variables: ['userName', 'orderNumber', 'amount', 'dueDate', 'orderId'],
    sampleVariables: {
      userName: 'Aarav',
      orderNumber: 'ORD-1042',
      amount: '350',
      dueDate: 'Tomorrow',
      orderId: '6749a1234567890abcdef123',
    },
    channels: { fcm: true, inApp: true, sms: true, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_wallet_billing',
      sound: 'default',
      priority: 'normal',
      ttlSeconds: 86400,
      deepLink: 'arangtik://orders/{{orderId}}/pay',
      actions: [{ id: 'pay_now', title: 'Pay Now', deepLink: 'arangtik://orders/{{orderId}}/pay' }],
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'REFUND_PROCESSED',
    name: 'Refund Processed',
    description: 'Sent when a refund is credited back to the customer.',
    category: 'PAYMENTS',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'Refund of ₹{{amount}} Processed',
        body: 'Your refund for order #{{orderNumber}} has been credited. Reference ID: {{refundId}}.',
      },
      hi: {
        title: '₹{{amount}} का रिफंड प्रोसेस हो गया',
        body: 'ऑर्डर #{{orderNumber}} के लिए आपका रिफंड भेज दिया गया है। रेफरेंस ID: {{refundId}}।',
      },
    },
    variables: ['amount', 'orderNumber', 'refundId'],
    sampleVariables: {
      amount: '350',
      orderNumber: 'ORD-1042',
      refundId: 'rfnd_XYZ987654',
    },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_wallet_billing',
      sound: 'default',
      priority: 'normal',
      ttlSeconds: 86400,
      deepLink: 'arangtik://wallet/transactions',
    },
    bypassQuietHours: false,
  },

  // =========================================================================
  // CATEGORY C: SUBSCRIPTIONS & COINS ECONOMY
  // =========================================================================
  {
    templateKey: 'SUBSCRIPTION_ACTIVATED',
    name: 'Subscription Activated',
    description: 'Sent when user activates or upgrades a membership plan.',
    category: 'SUBSCRIPTIONS',
    targetRole: 'USER',
    languages: {
      en: {
        title: "You're Now on {{planName}} Plan! 🌟",
        body: 'Hi {{userName}}, enjoy unlimited AI styling, priority laundry turnaround, and perks until {{expiryDate}}.',
      },
      hi: {
        title: 'आपका {{planName}} प्लान शुरू हो गया है! 🌟',
        body: 'नमस्ते {{userName}}, {{expiryDate}} तक अनलिमिटेड AI स्टाइलिंग और प्राथमिकता लॉन्ड्री सेवाओं का आनंद लें।',
      },
    },
    variables: ['userName', 'planName', 'expiryDate'],
    sampleVariables: {
      userName: 'Aarav',
      planName: 'Arangtik Pro',
      expiryDate: '30 Dec 2026',
    },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_wallet_billing',
      sound: 'default',
      priority: 'high',
      ttlSeconds: 86400,
      deepLink: 'arangtik://subscription/my-plan',
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'SUBSCRIPTION_EXPIRING_SOON',
    name: 'Subscription Expiring Soon',
    description: 'Sent 3 days or 24 hours before plan expiration.',
    category: 'SUBSCRIPTIONS',
    targetRole: 'USER',
    languages: {
      en: {
        title: '{{daysLeft}} Days Left on {{planName}} Membership ⏳',
        body: 'Renew today to keep your complimentary laundry pickups and active AI Wardrobe perks.',
      },
      hi: {
        title: '{{planName}} प्लान में {{daysLeft}} दिन बाकी हैं ⏳',
        body: 'अपने मुफ़्त लॉन्ड्री पिकअप और AI वॉर्डरोब लाभ जारी रखने के लिए आज ही रिन्यू करें।',
      },
    },
    variables: ['planName', 'daysLeft', 'expiryDate'],
    sampleVariables: {
      planName: 'Arangtik Pro',
      daysLeft: '3',
      expiryDate: '03 Dec 2026',
    },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_wallet_billing',
      sound: 'default',
      priority: 'high',
      ttlSeconds: 86400,
      deepLink: 'arangtik://subscription/renew',
      actions: [{ id: 'renew_plan', title: 'Renew Now', deepLink: 'arangtik://subscription/renew' }],
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'SUBSCRIPTION_EXPIRED',
    name: 'Subscription Expired',
    description: 'Sent when subscription expires without renewal.',
    category: 'SUBSCRIPTIONS',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'Your {{planName}} Plan Has Expired',
        body: 'Your membership expired today. Reactivate now to continue enjoying seamless benefits.',
      },
      hi: {
        title: 'आपका {{planName}} प्लान समाप्त हो गया है',
        body: 'आपकी सदस्यता आज समाप्त हो गई। सभी लाभ जारी रखने के लिए अभी री-एक्टिवेट करें।',
      },
    },
    variables: ['planName'],
    sampleVariables: { planName: 'Arangtik Pro' },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_wallet_billing',
      sound: 'default',
      priority: 'normal',
      ttlSeconds: 86400,
      deepLink: 'arangtik://subscription/plans',
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'COINS_CREDITED',
    name: 'Coins Added to Wallet',
    description: 'Sent when coins are purchased or awarded.',
    category: 'SUBSCRIPTIONS',
    targetRole: 'USER',
    languages: {
      en: {
        title: '🪙 +{{coinsCount}} Coins Added!',
        body: 'Your Arangtik Coin balance is now {{newBalance}}. Use coins for virtual try-on and wardrobe AI.',
      },
      hi: {
        title: '🪙 +{{coinsCount}} कॉइन्स जोड़े गए!',
        body: 'आपका Arangtik कॉइन बैलेंस अब {{newBalance}} है। वर्चुअल ट्राई-ऑन और वॉर्डरोब AI के लिए उपयोग करें।',
      },
    },
    variables: ['coinsCount', 'newBalance'],
    sampleVariables: { coinsCount: '500', newBalance: '1500' },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_wallet_billing',
      sound: 'coin_drop.mp3',
      priority: 'normal',
      ttlSeconds: 86400,
      deepLink: 'arangtik://wallet',
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'COINS_LOW_BALANCE',
    name: 'Low Coin Balance Alert',
    description: 'Sent when user has insufficient coins for an AI operation.',
    category: 'SUBSCRIPTIONS',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'Low Coin Balance ({{currentBalance}} Left)',
        body: 'You need {{requiredCoins}} coins to run this AI Wardrobe feature. Recharge coins in 10 seconds.',
      },
      hi: {
        title: 'कम कॉइन बैलेंस ({{currentBalance}} शेष)',
        body: 'इस AI वॉर्डरोब फीचर के लिए {{requiredCoins}} कॉइन्स की आवश्यकता है। अभी रिचार्ज करें।',
      },
    },
    variables: ['currentBalance', 'requiredCoins'],
    sampleVariables: { currentBalance: '20', requiredCoins: '100' },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_wallet_billing',
      sound: 'default',
      priority: 'normal',
      ttlSeconds: 86400,
      deepLink: 'arangtik://wallet/packages',
      actions: [{ id: 'topup_coins', title: 'Top Up Coins', deepLink: 'arangtik://wallet/packages' }],
    },
    bypassQuietHours: false,
  },

  // =========================================================================
  // CATEGORY D: FREQUENT CONNECT (FC) & WALKIE-TALKIE
  // =========================================================================
  {
    templateKey: 'FC_INCOMING_WALKIE_CALL',
    name: 'Incoming Walkie-Talkie Call',
    description: 'High-priority urgent alert when someone initiates a PTT walkie call.',
    category: 'FREQUENT_CONNECT',
    targetRole: 'USER',
    languages: {
      en: {
        title: '📻 Walkie-Talkie Call: {{callerName}}',
        body: '{{callerName}} is calling from {{clusterName}}. Tap to answer or hold to speak.',
      },
      hi: {
        title: '📻 वॉकी-टॉकी कॉल: {{callerName}}',
        body: '{{clusterName}} से {{callerName}} कॉल कर रहे हैं। बात करने के लिए टैप करें।',
      },
    },
    variables: ['callerName', 'clusterName', 'sessionId'],
    sampleVariables: {
      callerName: 'Security Gate 1',
      clusterName: 'Greenwood Residency',
      sessionId: 'sess_9911',
    },
    channels: { fcm: true, inApp: false, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_urgent_calls',
      sound: 'walkie_ring.mp3',
      priority: 'high',
      ttlSeconds: 30,
      collapseKeyPrefix: 'walkie_call_',
      deepLink: 'arangtik://frequent-connect/call/{{sessionId}}',
      actions: [
        { id: 'accept_call', title: 'Accept Call', deepLink: 'arangtik://frequent-connect/call/{{sessionId}}' },
        { id: 'decline_call', title: 'Decline' },
      ],
    },
    bypassQuietHours: true,
  },
  {
    templateKey: 'FC_CLUSTER_ANNOUNCEMENT',
    name: 'Cluster Announcement',
    description: 'Broadcast announcement from society or cluster admin.',
    category: 'FREQUENT_CONNECT',
    targetRole: 'USER',
    languages: {
      en: {
        title: '📢 {{clusterName}} Alert: {{announcementTitle}}',
        body: '{{summaryText}}. Tap to read full details from facility management.',
      },
      hi: {
        title: '📢 {{clusterName}} सूचना: {{announcementTitle}}',
        body: '{{summaryText}}। पूरी जानकारी पढ़ने के लिए टैप करें।',
      },
    },
    variables: ['clusterName', 'announcementTitle', 'summaryText', 'announcementId'],
    sampleVariables: {
      clusterName: 'Greenwood Residency',
      announcementTitle: 'Water Supply Maintenance',
      summaryText: 'Tank cleaning scheduled from 2 PM to 4 PM today',
      announcementId: 'ann_102',
    },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_orders',
      sound: 'announcement.mp3',
      priority: 'high',
      ttlSeconds: 86400,
      deepLink: 'arangtik://frequent-connect/announcements/{{announcementId}}',
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'FC_NEW_CHAT_MESSAGE',
    name: 'New Frequent Connect Message',
    description: 'Sent when recipient is offline or backgrounded during chat.',
    category: 'FREQUENT_CONNECT',
    targetRole: 'USER',
    languages: {
      en: {
        title: '{{senderName}} ({{roomTitle}})',
        body: '{{messageSnippet}}',
      },
      hi: {
        title: '{{senderName}} ({{roomTitle}})',
        body: '{{messageSnippet}}',
      },
    },
    variables: ['senderName', 'roomTitle', 'messageSnippet', 'roomId'],
    sampleVariables: {
      senderName: 'Priya Sharma',
      roomTitle: 'Tower B Group',
      messageSnippet: 'Has the laundry van arrived yet?',
      roomId: 'room_789',
    },
    channels: { fcm: true, inApp: false, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_orders',
      sound: 'default',
      priority: 'high',
      ttlSeconds: 3600,
      collapseKeyPrefix: 'chat_',
      deepLink: 'arangtik://frequent-connect/chat/{{roomId}}',
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'FC_WALKIE_MISSED_CALL',
    name: 'Missed Walkie-Talkie Call',
    description: 'Sent when an incoming walkie call goes unanswered.',
    category: 'FREQUENT_CONNECT',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'Missed Walkie Call: {{callerName}}',
        body: 'Missed voice call at {{callTime}}. Tap to call back.',
      },
      hi: {
        title: 'मिस्ड वॉकी कॉल: {{callerName}}',
        body: '{{callTime}} पर वॉकी कॉल मिस हुई। वापस कॉल करने के लिए टैप करें।',
      },
    },
    variables: ['callerName', 'callTime'],
    sampleVariables: { callerName: 'Security Gate 1', callTime: '11:20 AM' },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_orders',
      sound: 'default',
      priority: 'normal',
      ttlSeconds: 86400,
      deepLink: 'arangtik://frequent-connect/history',
    },
    bypassQuietHours: false,
  },

  // =========================================================================
  // CATEGORY E: SMART HARDWARE & IOT
  // =========================================================================
  {
    templateKey: 'HARDWARE_CAPTURE_READY',
    name: 'Kitchen Box Snapshot Ready',
    description: 'Sent when Smart Kitchen Box captures and uploads pantry inventory.',
    category: 'HARDWARE',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'New Pantry Snapshot Ready 📸',
        body: '{{deviceName}} updated your pantry inventory at {{captureTime}}. Tap to check spice/grain levels.',
      },
      hi: {
        title: 'नया पैंट्री स्नैपशॉट तैयार है 📸',
        body: '{{deviceName}} ने {{captureTime}} पर आपकी पैंट्री इन्वेंट्री अपडेट की है। देखने के लिए टैप करें।',
      },
    },
    variables: ['deviceName', 'captureTime', 'deviceId', 'captureId'],
    sampleVariables: {
      deviceName: 'Main Kitchen Box',
      captureTime: '09:00 AM',
      deviceId: 'dev_01',
      captureId: 'cap_55',
    },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_hardware_alerts',
      sound: 'default',
      priority: 'normal',
      ttlSeconds: 86400,
      deepLink: 'arangtik://hardware/box/{{deviceId}}/capture/{{captureId}}',
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'HARDWARE_DEVICE_OFFLINE',
    name: 'Hardware Device Offline Alert',
    description: 'Sent when Smart Hub or Kitchen Box misses heartbeat > 15 minutes.',
    category: 'HARDWARE',
    targetRole: 'USER',
    languages: {
      en: {
        title: '⚠️ Hardware Offline: {{deviceName}}',
        body: 'Your {{deviceName}} in {{locationName}} disconnected at {{offlineSince}}. Check Wi-Fi or power connection.',
      },
      hi: {
        title: '⚠️ हार्डवेयर ऑफ़लाइन: {{deviceName}}',
        body: '{{locationName}} में आपका {{deviceName}} {{offlineSince}} से डिस्कनेक्ट है। कृपया Wi-Fi या पावर जांचें।',
      },
    },
    variables: ['deviceName', 'locationName', 'offlineSince', 'deviceId'],
    sampleVariables: {
      deviceName: 'Wardrobe Hub #1',
      locationName: 'Master Bedroom',
      offlineSince: '10:45 AM',
      deviceId: 'dev_02',
    },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_hardware_alerts',
      sound: 'security_alert.mp3',
      priority: 'high',
      ttlSeconds: 86400,
      deepLink: 'arangtik://hardware/devices/{{deviceId}}',
    },
    bypassQuietHours: true,
  },
  {
    templateKey: 'HARDWARE_DEVICE_ONLINE',
    name: 'Hardware Device Back Online',
    description: 'Sent when an offline smart device reconnects.',
    category: 'HARDWARE',
    targetRole: 'USER',
    languages: {
      en: {
        title: '{{deviceName}} Reconnected ✅',
        body: 'Device is back online and streaming telemetry.',
      },
      hi: {
        title: '{{deviceName}} फिर से ऑनलाइन ✅',
        body: 'आपका डिवाइस वापस ऑनलाइन आ गया है और सिंक हो रहा है।',
      },
    },
    variables: ['deviceName', 'deviceId'],
    sampleVariables: { deviceName: 'Wardrobe Hub #1', deviceId: 'dev_02' },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_hardware_alerts',
      sound: 'default',
      priority: 'normal',
      ttlSeconds: 86400,
      deepLink: 'arangtik://hardware/devices/{{deviceId}}',
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'HARDWARE_LOW_BATTERY',
    name: 'Hardware Low Battery Alert',
    description: 'Sent when smart hardware battery drops below 15%.',
    category: 'HARDWARE',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'Low Battery Alert: {{deviceName}} ({{batteryLevel}}%) 🪫',
        body: 'Please connect {{deviceName}} to the power supply to prevent monitoring downtime.',
      },
      hi: {
        title: 'कम बैटरी अलर्ट: {{deviceName}} ({{batteryLevel}}%) 🪫',
        body: 'कृपया {{deviceName}} को चार्ज करें ताकि इन्वेंट्री मॉनिटरिंग बंद न हो।',
      },
    },
    variables: ['deviceName', 'batteryLevel', 'deviceId'],
    sampleVariables: { deviceName: 'Pantry Sensor', batteryLevel: '12', deviceId: 'dev_03' },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_hardware_alerts',
      sound: 'default',
      priority: 'high',
      ttlSeconds: 86400,
      deepLink: 'arangtik://hardware/devices/{{deviceId}}',
    },
    bypassQuietHours: false,
  },

  // =========================================================================
  // CATEGORY F: AI STYLIST & DIGITAL WARDROBE
  // =========================================================================
  {
    templateKey: 'AI_OUTFIT_SUGGESTION_READY',
    name: 'AI Outfit Suggestion Ready',
    description: 'Sent when AI Stylist queue generates curated outfit recommendations.',
    category: 'AI_STYLIST',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'Your Outfit of the Day is Ready! ✨',
        body: 'Good morning {{userName}}! Your AI Stylist selected a great {{occasion}} match from your closet.',
      },
      hi: {
        title: 'आज का आपका आउटफिट तैयार है! ✨',
        body: 'सुप्रभात {{userName}}! आपके AI स्टाइलिस्ट ने {{occasion}} के लिए एक शानदार लुक चुना है।',
      },
    },
    variables: ['userName', 'occasion', 'outfitId'],
    sampleVariables: { userName: 'Aarav', occasion: 'Office Formal', outfitId: 'out_11' },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_stylist_wardrobe',
      sound: 'gentle_bell.mp3',
      priority: 'normal',
      ttlSeconds: 86400,
      deepLink: 'arangtik://stylist/outfits/{{outfitId}}',
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'AI_GARMENT_ANALYSIS_COMPLETED',
    name: 'AI Garment Digitization Complete',
    description: 'Sent when garment AI completes fabric, color, and care tag extraction.',
    category: 'AI_STYLIST',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'Garment Digitized Successfully 👗',
        body: 'Your {{garmentName}} is now in your smart wardrobe with personalized wash & iron rules.',
      },
      hi: {
        title: 'कपड़ा डिजिटल वॉर्डरोब में जुड़ गया 👗',
        body: 'आपका {{garmentName}} धुलाई और प्रेस के निर्देशों के साथ स्मार्ट वॉर्डरोब में जुड़ गया है।',
      },
    },
    variables: ['garmentName', 'itemId'],
    sampleVariables: { garmentName: 'Navy Linen Shirt', itemId: 'item_55' },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_stylist_wardrobe',
      sound: 'gentle_bell.mp3',
      priority: 'normal',
      ttlSeconds: 86400,
      deepLink: 'arangtik://wardrobe/items/{{itemId}}',
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'WARDROBE_LAUNDRY_REMINDER',
    name: 'Smart Laundry Basket Reminder',
    description: 'Sent when unwashed clothes exceed threshold in digital wardrobe.',
    category: 'AI_STYLIST',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'Laundry Pile Reminder 🧺',
        body: 'You have {{unwashedCount}} unwashed garments waiting. Book a pickup in 30 seconds for clean clothes by tomorrow.',
      },
      hi: {
        title: 'लॉन्ड्री रिमाइंडर 🧺',
        body: 'आपकी बास्केट में {{unwashedCount}} कपड़े धुलाई के लिए हैं। कल तक साफ कपड़े पाने के लिए अभी पिकअप बुक करें।',
      },
    },
    variables: ['unwashedCount'],
    sampleVariables: { unwashedCount: '7' },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_stylist_wardrobe',
      sound: 'gentle_bell.mp3',
      priority: 'normal',
      ttlSeconds: 86400,
      deepLink: 'arangtik://orders/create?category=laundry',
      actions: [{ id: 'book_pickup', title: 'Book Pickup', deepLink: 'arangtik://orders/create?category=laundry' }],
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'AVATAR_3D_GENERATED',
    name: '3D Digital Avatar Ready',
    description: 'Sent when background 3D avatar rendering completes.',
    category: 'AI_STYLIST',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'Your 3D Digital Avatar is Ready! 👤',
        body: 'Virtual try-on unlocked! See how your wardrobe clothes fit your personalized body model.',
      },
      hi: {
        title: 'आपका 3D अवतार तैयार है! 👤',
        body: 'वर्चुअल ट्राई-ऑन अनलॉक हो गया है! देखें कि आपके कपड़े आप पर कैसे दिखते हैं।',
      },
    },
    variables: ['avatarId'],
    sampleVariables: { avatarId: 'avt_01' },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_stylist_wardrobe',
      sound: 'gentle_bell.mp3',
      priority: 'normal',
      ttlSeconds: 86400,
      deepLink: 'arangtik://stylist/avatar',
    },
    bypassQuietHours: false,
  },

  // =========================================================================
  // CATEGORY G: JEWELLERY & VALUABLES
  // =========================================================================
  {
    templateKey: 'JEWELLERY_VAULT_ALERT',
    name: 'Jewellery Vault Activity Alert',
    description: 'Security notification when a high-value jewellery item status changes.',
    category: 'JEWELLERY',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'Vault Activity: {{itemName}} 💍',
        body: "{{itemName}} status changed to '{{newStatus}}' on {{timestamp}}. If this wasn't authorized, tap immediately.",
      },
      hi: {
        title: 'वॉल्ट गतिविधि: {{itemName}} 💍',
        body: '{{timestamp}} को {{itemName}} की स्थिति बदलकर "{{newStatus}}" हो गई है। यदि यह आपने नहीं किया, तो तुरंत जांचें।',
      },
    },
    variables: ['itemName', 'newStatus', 'timestamp', 'itemId'],
    sampleVariables: {
      itemName: 'Gold Diamond Necklace',
      newStatus: 'Checked Out',
      timestamp: '30 Nov, 11:10 AM',
      itemId: 'jew_09',
    },
    channels: { fcm: true, inApp: true, sms: true, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_hardware_alerts',
      sound: 'security_alert.mp3',
      priority: 'high',
      ttlSeconds: 86400,
      deepLink: 'arangtik://jewellery/items/{{itemId}}',
    },
    bypassQuietHours: true,
  },
  {
    templateKey: 'JEWELLERY_AUDIT_DUE',
    name: 'Valuables Audit Reminder',
    description: 'Scheduled reminder to audit registered jewellery items.',
    category: 'JEWELLERY',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'Valuables Audit Reminder 🛡️',
        body: 'Hi {{userName}}, verify your {{itemCount}} registered jewellery items to keep your valuation report updated.',
      },
      hi: {
        title: 'कीमती सामान ऑडिट रिमाइंडर 🛡️',
        body: 'नमस्ते {{userName}}, अपनी वैल्यूएशन रिपोर्ट अपडेट रखने के लिए अपने {{itemCount}} आभूषणों की जांच करें।',
      },
    },
    variables: ['userName', 'itemCount'],
    sampleVariables: { userName: 'Aarav', itemCount: '12' },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_stylist_wardrobe',
      sound: 'default',
      priority: 'normal',
      ttlSeconds: 86400,
      deepLink: 'arangtik://jewellery/audit',
    },
    bypassQuietHours: false,
  },

  // =========================================================================
  // CATEGORY H: AUTHENTICATION & ACCOUNT SECURITY
  // =========================================================================
  {
    templateKey: 'AUTH_WELCOME',
    name: 'Welcome to Arangtik',
    description: 'Sent once when a new user completes registration.',
    category: 'SECURITY',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'Welcome to Arangtik, {{userName}}! 🌸',
        body: 'Your AI-powered home, wardrobe & laundry care partner is ready. Take a 1-minute quick tour!',
      },
      hi: {
        title: 'Arangtik में आपका स्वागत है, {{userName}}! 🌸',
        body: 'आपका स्मार्ट वॉर्डरोब और लॉन्ड्री केयर पार्टनर अब तैयार है।',
      },
    },
    variables: ['userName'],
    sampleVariables: { userName: 'Aarav' },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_orders',
      sound: 'default',
      priority: 'normal',
      ttlSeconds: 86400,
      deepLink: 'arangtik://home',
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'AUTH_NEW_DEVICE_LOGIN',
    name: 'New Device Login Detected',
    description: 'Critical security alert on login from unrecognized device.',
    category: 'SECURITY',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'New Login Detected 🔐',
        body: "Logged in from {{deviceModel}} in {{cityName}} at {{loginTime}}. If this wasn't you, revoke access immediately.",
      },
      hi: {
        title: 'नए डिवाइस से लॉगिन अलर्ट 🔐',
        body: '{{loginTime}} पर {{cityName}} में {{deviceModel}} से लॉगिन हुआ है। यदि यह आप नहीं थे, तो तुरंत एक्सेस बंद करें।',
      },
    },
    variables: ['deviceModel', 'cityName', 'loginTime'],
    sampleVariables: { deviceModel: 'Pixel 8 Pro', cityName: 'Mumbai', loginTime: '11:05 AM' },
    channels: { fcm: true, inApp: true, sms: true, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_hardware_alerts',
      sound: 'security_alert.mp3',
      priority: 'high',
      ttlSeconds: 86400,
      deepLink: 'arangtik://settings/security',
      actions: [{ id: 'lock_account', title: 'Secure Account', deepLink: 'arangtik://settings/security' }],
    },
    bypassQuietHours: true,
  },
  {
    templateKey: 'AUTH_PASSWORD_OR_PIN_CHANGED',
    name: 'Password or PIN Updated',
    description: 'Sent when account password or security PIN is changed.',
    category: 'SECURITY',
    targetRole: 'USER',
    languages: {
      en: {
        title: 'Security Credentials Changed',
        body: 'Your password or PIN was updated on {{timestamp}}. Contact support if you did not request this.',
      },
      hi: {
        title: 'सुरक्षा पासवर्ड/पिन बदला गया',
        body: 'आपका पासवर्ड या पिन {{timestamp}} को अपडेट किया गया था। यदि आपने यह नहीं किया है तो सपोर्ट से संपर्क करें।',
      },
    },
    variables: ['timestamp'],
    sampleVariables: { timestamp: '30 Nov 2026, 11:00 AM' },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_orders',
      sound: 'default',
      priority: 'high',
      ttlSeconds: 86400,
      deepLink: 'arangtik://settings/security',
    },
    bypassQuietHours: true,
  },

  // =========================================================================
  // CATEGORY I: MARKETING & SYSTEM BROADCASTS
  // =========================================================================
  {
    templateKey: 'MARKETING_PROMO_BROADCAST',
    name: 'Promotional Offer Broadcast',
    description: 'Template for seasonal offers and coupon announcements.',
    category: 'MARKETING',
    targetRole: 'USER',
    languages: {
      en: {
        title: '{{promoTitle}} 🎁',
        body: '{{promoBody}}. Use promo code {{couponCode}} for {{discountPercent}}% off!',
      },
      hi: {
        title: '{{promoTitle}} 🎁',
        body: '{{promoBody}}। {{discountPercent}}% छूट के लिए कोड {{couponCode}} इस्तेमाल करें!',
      },
    },
    variables: ['promoTitle', 'promoBody', 'couponCode', 'discountPercent', 'campaignId'],
    sampleVariables: {
      promoTitle: 'Weekend Dry Clean Special',
      promoBody: 'Refresh your winter jackets at half the wait time',
      couponCode: 'CLEAN25',
      discountPercent: '25',
      campaignId: 'camp_01',
    },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_marketing',
      sound: 'default',
      priority: 'normal',
      ttlSeconds: 86400,
      deepLink: 'arangtik://offers/{{campaignId}}',
    },
    bypassQuietHours: false,
  },
  {
    templateKey: 'SYSTEM_MAINTENANCE_ALERT',
    name: 'System Maintenance Notice',
    description: 'Notice for scheduled server downtime or critical updates.',
    category: 'SYSTEM',
    targetRole: 'ALL',
    languages: {
      en: {
        title: 'Scheduled Maintenance Notice ⚙️',
        body: 'Arangtik services will undergo scheduled maintenance on {{maintenanceDate}} ({{timeWindow}}).',
      },
      hi: {
        title: 'सिस्टम मेंटेनेंस सूचना ⚙️',
        body: 'Arangtik सेवाएं {{maintenanceDate}} ({{timeWindow}}) के दौरान रखरखाव के लिए अस्थायी रूप से बंद रहेंगी।',
      },
    },
    variables: ['maintenanceDate', 'timeWindow'],
    sampleVariables: { maintenanceDate: '02 Dec 2026', timeWindow: '2:00 AM - 3:00 AM IST' },
    channels: { fcm: true, inApp: true, sms: false, whatsapp: false },
    fcmConfig: {
      channelId: 'arangtik_orders',
      sound: 'default',
      priority: 'high',
      ttlSeconds: 86400,
      deepLink: 'arangtik://notifications',
    },
    bypassQuietHours: true,
  },
];

async function seed() {
  try {
    await connectDB();
    console.log('\n============================================================');
    console.log(`SEEDING NOTIFICATION TEMPLATES (${FORCE_OVERWRITE ? 'FORCE MODE' : 'SAFE SYNC MODE'})...`);
    console.log('============================================================\n');

    let created = 0;
    let updated = 0;
    let skipped = 0;

    for (const tpl of DEFAULT_TEMPLATES) {
      const existing = await NotificationTemplate.findOne({ templateKey: tpl.templateKey });

      if (!existing) {
        await NotificationTemplate.create({
          ...tpl,
          version: 1,
          isActive: true,
        });
        created++;
        console.log(`  [CREATED] ${tpl.templateKey.padEnd(32)} (${tpl.category})`);
      } else if (FORCE_OVERWRITE) {
        Object.assign(existing, tpl);
        existing.version = (existing.version || 1) + 1;
        await existing.save();
        updated++;
        console.log(`  [OVERWRITTEN] ${tpl.templateKey.padEnd(28)} (${tpl.category})`);
      } else {
        // Safe mode: keep admin-customized copy/isActive intact, only sync new variable definitions
        existing.variables = tpl.variables;
        existing.sampleVariables = tpl.sampleVariables;
        await existing.save();
        skipped++;
        console.log(`  [SYNCED VARS] ${tpl.templateKey.padEnd(28)} (Kept admin copy)`);
      }
    }

    console.log('\n------------------------------------------------------------');
    console.log(`Summary: ${created} created, ${updated} overwritten, ${skipped} synced safely.`);
    console.log('------------------------------------------------------------\n');
    process.exit(0);
  } catch (err) {
    console.error('[Seed Notification Templates Error]:', err);
    process.exit(1);
  }
}

seed();
