# Digital Purchase Implementation Plan

## Objective

Sell the same subscription benefits and coin quantities through iOS and Android while allowing a different price and store product ID on each platform. For example, Plus monthly can cost ₹299 on Android and ₹399 on iOS while both grant the same Plus limits and duration. Keep one canonical plan/package definition, provider-specific purchase verification, and shared backend fulfillment.

This document records the phased implementation plan and work completed so far. Phase 4 backend code is implemented in this workspace; Android client integration and store configuration remain separate release work.

## Existing structure and constraints

- Backend uses Express, Mongoose, and feature modules under `Backend/src/modules`, with model → service → controller → routes. `src/routes/index.js` already mounts `/subscription`, `/coins`, and `/admin`.
- Subscription catalogue is `subscription/plan.model.js`; it has `pricing[]` with duration and one generic price. `UserSubscription` stores an entitlement snapshot plus Razorpay-specific order/payment fields. `subscription.service.js` creates and verifies Razorpay orders and activates subscriptions.
- Coin catalogue is `subscription/coins/coinPackage.model.js`; it has one generic price. `CoinPurchase` stores a Razorpay order/payment identity. `coin.service.js` verifies Razorpay and credits `User.wallet` and `CoinTransaction`.
- Admin catalogue flows are in `adminSubscription.service.js` and `admin/subscription/coins/coinPackage.service.js`. Admin pages are React. `Frontend` contains no native iOS/Android client or StoreKit/Play Billing code.
- `Backend/AGENTS.md` requests `MASTER_REQUIREMENTS.md` and `WARDROBE_MODULE_REQUIREMENTS.md`, but those files are not present in this workspace. Check whether they exist in another project location before implementation.

## Target model shape

### SubscriptionPlan: one plan, platform price and SKU per duration

Keep `code`, `name`, `limits`, and other plan details shared. Put each platform’s configured price, currency, and store product ID inside that duration. Keep the legacy generic `price` temporarily for current Razorpay/web clients; remove it only after its consumers and data migration are deliberately handled.

```js
{
  code: 'plus',
  name: 'Plus',
  limits: { wardrobes: 5, clothingItems: 100 }, // shared entitlement
  pricing: [
    {
      durationMonths: 1,
      price: 349, // legacy/web/Razorpay price during coexistence
      platforms: {
        android: {
          price: 299,       // configured/reference price, INR here
          currency: 'INR',
          productId: 'plus_monthly'
        },
        ios: {
          price: 399,
          currency: 'INR',
          productId: 'plus.monthly'
        }
      }
    }
  ]
}
```

StoreKit and Play Billing remain the source of the localized checkout display price and currency. The backend `platform.price` is useful for admin configuration, intended-price review, and catalog display/fallback, but it must not be treated as proof of the amount charged. Verification uses the store transaction and canonical SKU mapping. Decide whether admin-configured platform prices must be reconciled against live store prices; do not silently assume the two are synchronized.

### CoinPackage: one quantity/bonus, platform price and SKU

Keep `coins` and `bonusCoins` shared. Android and iOS mappings identify different store products and allow different prices.

```js
{
  name: '500 Coins',
  coins: 500,
  bonusCoins: 50, // same grant on both stores
  price: 199,     // legacy/web/Razorpay price during coexistence
  currency: 'INR',
  platforms: {
    android: { price: 179, currency: 'INR', productId: 'coins_500' },
    ios: { price: 229, currency: 'INR', productId: 'coins.500' }
  }
}
```

Coin packs are consumables. The store product ID and verified transaction select the package; the backend package snapshot determines coins and bonus. A retry or restore must never credit the same consumable twice.

### Purchase records and existing entitlements

Introduce a provider-neutral purchase ledger, or incrementally extend `UserSubscription` and `CoinPurchase` with equivalent provider fields if migration risk makes that safer. Prefer a single ledger when it gives one consistent place for transaction uniqueness, notification deduplication, verification state, and reconciliation.

```js
{
  userId,
  productType: 'subscription', // or 'coin_pack'
  productRef,                  // canonical plan/package ID
  provider: 'apple',           // 'google' or legacy 'razorpay'
  providerProductId: 'plus.monthly',
  environment: 'production',
  providerTransactionId,       // stable verified identity; never client-invented
  providerOriginalTransactionId,
  status: 'verified',          // pending | verified | fulfilled | revoked | failed
  benefitSnapshot: { /* plan/duration/limits or coin/bonus quantities */ },
  amountPaid,
  currency,
  purchasedAt,
  expiresAt,
  fulfilledAt,
  notificationIds: []
}
```

Use partial unique indexes for provider transaction identities and notification IDs where supported. Scope identities by provider/environment if the provider’s identifier is not globally unique. Store tokens only if required for later provider API lookups, encrypt/restrict them, and never log them. `UserSubscription` remains the access/expiry record; `User.wallet` and `CoinTransaction` remain the wallet and coin audit records. Ledger entries link verified store facts to those existing business records.

## Backend files and intended changes

### Shared subscription and coin purchase path

- `Backend/src/modules/subscription/plan.model.js` — add nested platform price/currency/product mappings per duration; retain legacy `price` during migration.
- `Backend/src/modules/subscription/userSubscription.model.js` — add provider-neutral purchase reference/provider metadata only if needed for lookup and admin visibility; keep current plan/limits snapshots.
- `Backend/src/modules/subscription/subscription.service.js` — extract/reuse one subscription activation/renewal/revocation operation. Preserve Razorpay methods and route them through the same entitlement operation where safe.
- `Backend/src/modules/subscription/subscription.controller.js` and `subscription.routes.js` — add authenticated native verification/restore endpoints and unauthenticated provider notification endpoint(s), with validation before controllers.
- `Backend/src/modules/subscription/coins/coinPackage.model.js` — add nested Android/iOS price, currency, and product ID mappings; preserve current generic fields for Razorpay/web coexistence.
- `Backend/src/modules/subscription/coins/coinPurchase.model.js` — add or link provider-neutral purchase identity/status fields if not using a separate ledger.
- `Backend/src/modules/subscription/coins/coin.service.js` — reuse one idempotent coin fulfillment operation for Razorpay/Apple/Google; atomically prevent repeated credits and record provider purchase reference in `CoinTransaction` metadata or ledger link.
- `Backend/src/modules/subscription/coins/coin.controller.js` and `coin.routes.js` — add authenticated verification endpoint for store purchases and notification route as needed; retain current `/create-order`, `/verify`, `/webhook` contracts.
- New `Backend/src/modules/subscription/purchase/` files — provider-neutral ledger/model/service and provider adapters for Apple and Google; add only after defining exact provider API contract. Keep provider SDK/API handling out of controllers.
- `Backend/src/routes/index.js` — only update if new routes are mounted outside existing subscription/coins routers; prefer mounting within existing routers to avoid unnecessary central routing changes.

### Admin catalogue and API

- `Backend/src/modules/admin/subscription/adminSubscription.service.js` — accept, normalize, and persist nested platform mappings in plan create/update; validate unique duration entries and product mappings.
- `Backend/src/modules/admin/subscription/adminSubscription.controller.js` and `adminSubscription.routes.js` — retain existing CRUD endpoints; add request validation middleware for plan bodies if absent and expose configured mappings through existing read endpoints.
- `Backend/src/modules/admin/subscription/coins/coinPackage.validation.js` — validate optional `platforms.android` and `platforms.ios` price, currency, and product ID fields on create/update.
- `Backend/src/modules/admin/subscription/coins/coinPackage.service.js` — persist partial nested platform mapping updates without erasing the other platform’s configuration.
- `Backend/src/modules/admin/subscription/coins/coinPackage.controller.js` and `coinPackage.routes.js` — preserve current endpoints; ensure validation middleware covers new fields.
- Existing admin `CoinPackage`/plan catalogue response contracts — include mappings without exposing provider secrets or raw transactions.

### Frontend administration and API types

- `Frontend/src/pages/admin/SubscriptionPlansPage.tsx` — edit/display Android and iOS price, currency, and product ID for each duration; retain existing price field while Razorpay/web depends on it.
- `Frontend/src/services/adminSubscriptionService.ts` — update plan types and request payload types to match nested platform pricing.
- `Frontend/src/pages/admin/CoinPackagesPage.tsx` — edit/display each platform’s price, currency, and product ID while keeping coins/bonus shared.
- `Frontend/src/types/coinPackage.ts` and `Frontend/src/services/adminCoinPackageService.ts` — represent optional platform mapping fields and request payloads.
- `Frontend/src/services/subscriptionService.ts` — update public catalogue response types if the native-client catalog contract is shared through this API; preserve existing Razorpay request/response types.
- The native app repositories (not present here) — fetch StoreKit/Play product details, display store-localized checkout prices, submit verified purchase proofs/tokens to backend, and refresh entitlements/wallet after response.

## Phased implementation

### Phase 0 — Confirm contracts and store setup

**Work:** Confirm supported durations, plan/package SKU lists, platform identifiers, target countries/currencies, intended iOS/Android price differences, subscription renewal behavior, account-linking policy, and refund/chargeback handling. Confirm missing requirement docs and identify the native app repositories/owners. Decide whether generic legacy `price` remains the web/Razorpay price. Agree that store localized prices control native checkout presentation.

**Affected files:** Documentation/API contract only initially; no code changes required.

**Exit criteria:** One mapping table exists for every sellable plan duration and coin pack on both platforms. Product IDs are unique within each store. Product and benefit ownership is unambiguous.

### Phase 1 — Catalogue schema and admin editing

**Work:** Add platform subdocuments and validation to the two catalogue models. Plan mapping is nested inside each existing `pricing[]` duration, so no Apple/Android duplicate plans are created. Coin mapping sits on the existing `CoinPackage`, while coin amounts and bonuses remain shared. Update admin service validation and forms. Backfill existing records with empty mappings and preserve existing generic prices. Reject duplicate duration entries and duplicate product IDs within a provider; allow a product ID to be absent while a SKU is not yet configured, but do not sell an unmapped item on that platform.

**Affected files:**

- `Backend/src/modules/subscription/plan.model.js`
- `Backend/src/modules/admin/subscription/adminSubscription.service.js`
- `Backend/src/modules/admin/subscription/adminSubscription.controller.js`, `adminSubscription.routes.js` (validation wiring if needed)
- `Backend/src/modules/subscription/coins/coinPackage.model.js`
- `Backend/src/modules/admin/subscription/coins/coinPackage.validation.js`
- `Backend/src/modules/admin/subscription/coins/coinPackage.service.js`
- `Backend/src/modules/admin/subscription/coins/coinPackage.controller.js`, `coinPackage.routes.js` (validation wiring if needed)
- `Frontend/src/pages/admin/SubscriptionPlansPage.tsx`, `Frontend/src/services/adminSubscriptionService.ts`
- `Frontend/src/pages/admin/CoinPackagesPage.tsx`, `Frontend/src/types/coinPackage.ts`, `Frontend/src/services/adminCoinPackageService.ts`

**Exit criteria:** Existing records and Razorpay clients still work. Admin can configure Android and iOS independently, and editing one platform does not clear the other.

### Phase 2 — Provider-neutral ledger and shared fulfillment

**Work:** Add the purchase ledger and explicit state transitions. Extract focused shared service operations for subscription activation/renewal/revocation and coin credit. Make fulfillment idempotent using unique provider transaction identities and atomic state changes. Link subscription and coin history to the ledger. Route the existing Razorpay verify/webhook flows through shared fulfillment without changing their public request/response contracts. Add reconciliation for ledger entries verified but not fulfilled. Decide on Mongo transaction support; if unavailable, use durable idempotent ordering/recovery so wallet and transaction records cannot silently diverge.

**Affected files:**

- New `Backend/src/modules/subscription/purchase/purchase.model.js` and `purchase.service.js`
- `Backend/src/modules/subscription/userSubscription.model.js` and `subscription.service.js`
- `Backend/src/modules/subscription/coins/coinPurchase.model.js`, `coinTransaction.model.js` as needed, and `coin.service.js`
- `Backend/src/modules/admin/subscription/adminSubscription.service.js` and `Backend/src/modules/admin/subscription/coins/adminCoin.service.js` for provider-aware audit visibility, if admin purchase history is in scope

**Exit criteria:** Razorpay and new provider paths can share fulfillment; duplicate/concurrent fulfillment attempts result in one entitlement grant or coin credit. Legacy purchases remain queryable.

### Phase 3 — Apple verification and lifecycle

**Work:** Implement Apple adapter and credentials/configuration. Client submits signed transaction data; the backend reads the product ID from the verified transaction and checks it against the platform mapping, bundle, environment, account binding, and current status. Add restore/reconciliation for subscriptions. Add App Store Server Notifications V2 processing with event deduplication and authoritative status lookup for renewal, expiration, refund/revocation, and subscription state changes. Update entitlement from verified provider dates/state, not from client claims.

**Current implementation:** The backend now exposes `GET /api/subscription/apple/account-token`, `POST /api/subscription/apple/purchases/verify`, `POST /api/subscription/apple/restore`, and `POST /api/subscription/apple/notifications`. The unified Apple verify endpoint handles `subscription` and `coin_pack` through a `productType` field. Production verification uses Apple’s Server API when configured; sandbox verification uses signed transactions and notifications. The app-specific bundle ID, app ID, and App Store Connect credentials must be configured before production use.

**Affected files:**

- New `Backend/src/modules/subscription/purchase/providers/apple.provider.js`
- `Backend/src/modules/subscription/purchase/purchase.service.js`
- `Backend/src/modules/subscription/subscription.controller.js`, `subscription.routes.js`, plus request validation module (new if needed)
- `Backend/src/modules/subscription/coins/coin.controller.js`, `coin.routes.js` only if coin verification remains in the coin router; avoid parallel implementations
- `Backend/src/config/env.config.js` and deployment secret configuration for Apple credentials
- `Backend/src/modules/auth/user.model.js` for the stable, unique Apple account token binding
- `Backend/src/modules/subscription/purchase/apple.service.js`, `apple.validation.js`, and `purchase/providers/apple.provider.js`
- `Backend/src/modules/subscription/purchase/certificates/` for Apple PKI trust roots
- Native iOS repository for StoreKit purchase, restore, finish-transaction timing, and account linking

**Exit criteria:** Sandbox purchase and restore grant correct benefits once; renewal extends access; cancellation/expiration/refund/revocation updates server access; invalid, replayed, wrong-user, or wrong-product transactions are rejected.

### Phase 4 — Google Play verification and lifecycle

**Work:** Implement Google adapter with service account credentials and Play Developer API verification. Client submits purchase token and product ID; server verifies package/product/state, pending/completed status, acknowledgement/consumption requirements, user binding, and SKU map. Add RTDN ingestion (Pub/Sub push or pull as deployment chooses); treat RTDN as a signal and fetch authoritative current state from Google before changing entitlements. Handle subscription renewal, grace/hold/pause/expiry/revocation and one-time product purchase/void/refund events. Reconcile missed events.

**Implemented in this phase:** `GET /api/subscription/google/account-id` returns a stable HMAC-obfuscated account binding; `POST /api/subscription/google/purchases/verify` verifies subscription or coin-pack tokens through the Android Publisher API; `POST /api/subscription/google/notifications` authenticates Pub/Sub OIDC push and reads authoritative purchase state. The flow validates active Android SKU mappings, shares subscription/coin fulfillment with Apple, acknowledges subscriptions after successful grant, consumes coin products after idempotent wallet credit, and records token hashes rather than raw purchase tokens. Coin void/cancel events are flagged for review because automatic wallet clawback policy is not defined.

**Remaining before production:** Configure the real Android package name, Play Developer service account/API access, account-binding HMAC secret, and Pub/Sub push OIDC audience/service-account email. Complete Android Billing Library purchase/account binding and license-tester lifecycle coverage, validate event handling against the actual Play Console setup, and add operational reconciliation/monitoring in Phase 6.

**Affected files:**

- New `Backend/src/modules/subscription/purchase/providers/google.provider.js`
- `Backend/src/modules/subscription/purchase/purchase.service.js`
- Existing subscription/coin controllers and routes or a single purchase notification controller/route, according to the Phase 2 boundary
- `Backend/src/config/env.config.js` and deployment secret configuration for Google credentials and Pub/Sub configuration
- Native Android repository for Play Billing purchase, pending state, acknowledgement/consumption, and account linking
- `Backend/src/modules/subscription/purchase/google.service.js`, `google.validation.js`, and `purchase/fulfillment.service.js`
- `Backend/src/modules/subscription/subscription.controller.js` and `subscription.routes.js`
- `Backend/src/modules/auth/user.model.js` for the unique Play obfuscated account binding
- `Backend/src/config/env.config.js`, `Backend/.env.example`, and `Backend/package.json` for Play API/RTDN credentials and Google auth
- `Backend/APIDOC.md` for the Android endpoints and setup contract

**Exit criteria:** License tester flows cover purchase, pending completion, renewal, cancellation, refund/void, and repeated RTDN. Backend verification and idempotent fulfillment remain authoritative.

### Phase 5 — Native catalog and user purchase experience

**Work:** Each native client requests canonical benefits and platform SKU mapping from the backend, then fetches product details from its store. Render the price/currency returned by StoreKit or Play Billing, which can differ between iOS and Android and vary by storefront. On purchase, submit proof/token; after backend success refresh `/subscription/my` or `/coins/wallet`. Provide subscription restore/manage guidance and clear pending/failure states. Do not pass price, duration, coin quantity, expiry, or entitlement claims as grant authority.

**Implemented in this workspace:** Public catalog endpoints accept optional `platform=android|ios`. Platform-filtered responses omit plans/durations and coin packages without a configured SKU, include only the requested platform mapping, and present that mapping's configured price/currency as reference data. Existing unfiltered callers retain their previous response shape. Frontend catalog types are shared separately from admin service types, and typed subscription/coin catalog methods accept a platform. `Backend/APIDOC.md` describes the store-localized display-price rule.

**Native work still required:** This workspace contains no iOS or Android app project, so StoreKit/Play Billing purchase screens, pending/error UI, transaction finishing, restore/manage flows, and calls with an end-user auth token must be implemented in the native repositories. Do not use the admin frontend's `apiClient` as a native auth client. The native apps should call these backend endpoints directly using their normal authenticated API client, fetch localized prices from their store SDK, verify on the backend, then refresh subscription/wallet state.

**Affected files:** Native iOS/Android repositories (outside current workspace), plus `Frontend/src/services/subscriptionService.ts` and coin catalog service/types only if native apps use the same catalog endpoints.
- `Backend/src/modules/subscription/catalog/platformCatalog.js`, `subscription.service.js`, `subscription.controller.js`, and `coins/coin.service.js` for platform-filtered catalog responses
- `Frontend/src/types/subscription.ts`, `Frontend/src/types/coinPackage.ts`, `Frontend/src/services/subscriptionService.ts`, and `Frontend/src/services/coinCatalogService.ts`
- `Backend/APIDOC.md` for platform-specific catalog and native price-display guidance

**Exit criteria:** One canonical Plus entitlement behaves the same across platforms while platform-specific store prices are displayed and charged by the respective store. Coin amounts are identical across platforms for the mapped package.

### Phase 6 — Rollout and operations

**Work:** Enable in sandbox/test tracks first, then limited production cohorts. Add provider/status/SKU/transaction identifiers to admin purchase detail views with secrets and tokens redacted. Add metrics for verification failure, pending age, duplicate notification, fulfillment failure, refund/revocation, and reconciliation. Add an operational job/process to retry verified-but-unfulfilled purchases safely. Keep Razorpay web purchase support during migration and only remove legacy fields after usage and migration checks.

**Implemented in this phase:** Added admin ledger list/detail/metrics/reconcile APIs and an operations panel under Admin → Subscriptions. The panel filters providers/status, shows aged pending/verified/fulfillment-lock counts and 30-day verification, duplicate notification, fulfillment, revocation, and reconciliation activity. Detail responses redact token hashes, encrypted proofs, and notification IDs. Apple JWS proofs and Google purchase tokens are encrypted at rest with AES-256-GCM; Razorpay recovery rechecks captured payments through Razorpay before the shared idempotent grant path. Reconciliation is an explicit admin-operated recovery process so provider APIs are called only for records that need attention. Operational event records expire after 90 days.

**Deployment and rollout still required:** Set and back up `PURCHASE_PROOF_ENCRYPTION_KEY` before accepting store purchases; retain it across deployments and re-encrypt stored proofs before any key rotation. Existing ledger rows from before proof encryption have no recoverable provider proof; the user must resubmit the store proof/token for those rows before reconciliation is available. Provision Apple/Google/Razorpay credentials, configure store products and Pub/Sub, create/verify production indexes, run license-tester lifecycle checks, and enable production gradually. Alerts, dashboards, release cohort controls, and final store approval/configuration are deployment operations outside this workspace.

**Affected files:** Relevant admin subscription/coin services and pages, `Backend/src/modules/subscription/purchase/` reconciliation service, deployment configuration, and API documentation (`Backend/APIDOC.md` / OpenAPI docs as appropriate).
- `Backend/src/modules/subscription/purchase/purchaseProofCrypto.js`, `purchaseReconciliation.service.js`, `purchaseOperations.service.js`, `purchaseOperationEvent.model.js`, `purchase.model.js`, and `purchase.service.js`
- `Backend/src/modules/admin/subscription/digitalPurchaseAdmin.service.js`, `adminSubscription.controller.js`, and `adminSubscription.routes.js`
- `Backend/src/config/env.config.js`, `Backend/.env.example`, and `Backend/APIDOC.md`
- `Frontend/src/services/adminDigitalPurchaseService.ts` and `Frontend/src/pages/admin/DigitalPurchasesSection.tsx`, mounted on the admin subscriptions page

**Exit criteria:** Operators can find and repair stuck purchases without manual wallet edits; alerts and dashboards distinguish provider failures from fulfillment issues; rollback can disable a provider without corrupting existing entitlements.

## API boundaries

Keep controllers thin and provider-neutral. Suggested authenticated calls:

- `POST /api/subscription/apple/purchases/verify` — `{ productType, signedTransactionInfo }`; `productType` selects subscription or coin-pack fulfillment after SKU validation.
- `GET /api/subscription/apple/account-token` and `POST /api/subscription/apple/restore` — establish StoreKit account binding and reconcile signed-in account subscription state.
- Add the matching Google purchase-verification endpoint in the Google phase; keep the same product-type and shared-fulfillment contract to avoid a second coin grant implementation.
- Existing `/api/subscription/create-order`, `/api/subscription/verify`, `/api/coins/create-order`, `/api/coins/verify`, and Razorpay webhooks remain supported during rollout.
- `POST /api/subscription/apple/notifications` and the Google RTDN endpoint are public provider callbacks but must validate signature/authentication, deduplicate events, and retrieve current provider state before fulfillment.

The service resolves `provider + productId` to one active canonical duration/package and verifies the transaction. Never let the client choose canonical coins, limits, duration, amount, or user ID. Use the authenticated user and a store account-binding identifier to prevent attaching one purchase to multiple Arangtik accounts.

## Security and consistency requirements

- Validate Apple signed transaction data and query Apple server state as appropriate; verify Google purchases using the Google Play Developer API. Do not grant from client success callbacks or notification payload alone.
- Treat server notifications as at-least-once. Use unique transaction/event keys, atomic state transitions, and replay protection.
- Credit coins and record the corresponding `CoinTransaction` consistently. Prefer MongoDB transactions when supported by deployment; otherwise persist recoverable ledger state and make each step idempotent.
- Store secrets in environment/secret configuration. Do not log raw Apple signed payloads, Google purchase tokens, private keys, or credentials.
- Keep indexes aligned with access patterns: user purchase history, provider transaction identity, notification identity, and pending reconciliation status.
- A coin refund/void after coins have been spent needs an explicit business policy. Define whether to permit negative wallet balance, block/limit future spending, or review manually before implementation.

## Implementation acceptance criteria

- There is one `plus` plan and one coin package definition; Android and iOS have separate price/currency/SKU mappings and the same underlying benefits/coin grant.
- The admin can configure both platform branches independently without duplicating catalogue records.
- Native checkout displays store-localized prices; backend mapping and provider verification determine the grant.
- Valid purchase is granted once; retries, duplicate notifications, concurrent requests, transaction replay, and wrong-user/product attempts cannot double-grant or transfer ownership.
- Subscription renewal, expiration, cancellation, refund/revocation, and restore synchronize server entitlement state.
- Coin purchase snapshots base and bonus coins and credits the existing wallet/transaction history exactly once.
- Existing Razorpay clients and purchase history stay compatible during phased rollout.
- Sandbox/test lifecycle coverage and operational reconciliation are in place before general availability.

## Platform references

- [Apple App Review Guidelines, section 3.1](https://developer.apple.com/app-store/review/guidelines/) — in-app purchases and digital goods/currency.
- [App Store Server API](https://developer.apple.com/documentation/appstoreserverapi) and [App Store Server Notifications](https://developer.apple.com/documentation/AppStoreServerNotifications) — transaction verification and lifecycle updates.
- [Google Play Billing backend integration](https://developer.android.com/google/play/billing/backend) — secure verification and purchase lifecycle.
- [Google Play RTDN setup](https://developer.android.com/google/play/billing/getting-ready) — notification configuration and authoritative Developer API lookup.

Store policies and APIs can change; reconfirm target storefront requirements during Phase 0 and before release.
