# Rainbow Enterprises — Razorpay Activation Readiness & Staging Runbook

> [!IMPORTANT]
> **Status:** Application hardening is complete; **online payments and cron schedules remain disabled** until merchant Razorpay credentials are provisioned and Staging Test-mode QA completes.

---

## 1. Environment Variables & Webhook Configuration

### Required Server-Only Environment Variables

| Variable | Staging / Preview (`VERCEL_ENV=preview` or `PAYMENT_ENVIRONMENT=staging`) | Live Production (`VERCEL_ENV=production`) | Client Exposed? |
| --- | --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | Isolated Staging Supabase URL | Live Production Supabase URL | Public URL only |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Staging Publishable/Anon Key | Production Publishable/Anon Key | Public key only |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Staging Anon Key | Production Anon Key | Public key only |
| `SUPABASE_SECRET_KEY` | Staging Service Role / Secret Key | Production Service Role / Secret Key | **Server-only** |
| `NEXT_PUBLIC_SITE_URL` | Staging Preview HTTPS URL | Confirmed Custom Production HTTPS URL | Public URL |
| `CHECKOUT_RETRY_SECRET` | Staging 64-char random hex secret | Production 64-char random hex secret (`!=` staging) | **Server-only** |
| `SUPABASE_RATE_LIMIT_RPC_ENABLED` | `true` | `true` | **Server-only** |
| `COD_ORDERS_ENABLED` | **`false`** (permanent) | **`false`** (permanent) | **Server-only** |
| `ONLINE_PAYMENTS_ENABLED` | `false` until Test-mode QA begins, then `true` | `false` until Production cutover approval, then `true` | **Server-only** |
| `ENABLE_PUBLIC_GUEST_TRACKING` | `false` | `false` (unless explicitly enabled) | **Server-only** |
| `PAYMENT_ENVIRONMENT` | `staging` (explicit staging opt-in outside Vercel Preview) | Leave unset or `production` (ignored if `VERCEL_ENV=production`) | **Server-only** |
| `RAZORPAY_KEY_ID` | Razorpay **Test Mode** key (`rzp_test_...`) | Razorpay **Live Mode** key (`rzp_live_...` ONLY) | Passed dynamically to Checkout UI (`keyId` only) |
| `RAZORPAY_KEY_SECRET` | Razorpay Test Secret | Razorpay Live Secret | **Server-only** |
| `RAZORPAY_WEBHOOK_SECRET` | Staging Webhook Signing Secret (`>= 16` chars) | Production Webhook Signing Secret (`!=` staging) | **Server-only** |
| `CRON_SECRET` / `PAYMENT_RECONCILIATION_CRON_SECRET` | Staging 64-char hex bearer secret | Production 64-char hex bearer secret (`>= 32` chars) | **Server-only** |

### Production Safeguard Against Test-Mode Keys
Implemented in [razorpay-client.ts](file:///e:/freelancing/RAINBOW-ENTERPRICES/src/lib/payments/razorpay-client.ts) and [razorpay-service.ts](file:///e:/freelancing/RAINBOW-ENTERPRICES/src/lib/payments/razorpay-service.ts):
- `isLiveProductionEnvironment(env)` evaluates `true` whenever `VERCEL_ENV === 'production'`, `NEXT_PUBLIC_VERCEL_ENV === 'production'`, `PAYMENT_ENVIRONMENT === 'production'`, or `NODE_ENV === 'production'` with a non-local HTTPS `NEXT_PUBLIC_SITE_URL` (unless `VERCEL_ENV === 'preview'` / `PAYMENT_ENVIRONMENT === 'staging'`).
- Whenever `isLiveProductionEnvironment(env)` is `true`, any non-`rzp_live_*` key (including `rzp_test_*`) causes:
  - `hasRazorpayCredentialsConfigured()` -> `false` (so `/api/checkout/validate` reports `onlinePaymentsAvailable: false`)
  - `getRazorpayCredentials()`, `createRazorpayClient()`, and `/api/checkout/razorpay/create-order` -> fail closed with `503 RAZORPAY_TEST_CREDENTIALS_BLOCKED_IN_PRODUCTION`.

### Razorpay Dashboard Webhook Configuration
Configure separately in Razorpay **Test Mode** (pointing to Staging domain) and **Live Mode** (pointing to Production domain):
- **Endpoint URL:** `https://<environment-domain>/api/webhooks/razorpay`
- **Secret:** Unique random secret matching server `RAZORPAY_WEBHOOK_SECRET`
- **Subscribed Events (all 7 required):**
  1. `payment.authorized`
  2. `payment.captured`
  3. `payment.failed`
  4. `order.paid`
  5. `refund.created`
  6. `refund.processed`
  7. `refund.failed`

---

## 2. Isolated Staging Database Setup (Zero Production Impact)

1. Create a **separate** Supabase project (e.g., `rainbow-enterprises-staging`) using separate project URL, anon/publishable keys, and service-role secret key. **Never share `.env` or secrets between staging and live production.**
2. In the Staging Supabase SQL Editor, execute **only** these 7 online-payment files in exact order:
   1. [01_consolidated_production_schema.sql](file:///e:/freelancing/RAINBOW-ENTERPRICES/database/01_consolidated_production_schema.sql)
   2. [02_safe_production_seed.sql](file:///e:/freelancing/RAINBOW-ENTERPRICES/database/02_safe_production_seed.sql)
   3. [04_supabase_rate_limiting_and_nonces.sql](file:///e:/freelancing/RAINBOW-ENTERPRICES/database/04_supabase_rate_limiting_and_nonces.sql)
   4. [04b_migration_04_pair_ttl_amendment.sql](file:///e:/freelancing/RAINBOW-ENTERPRICES/database/04b_migration_04_pair_ttl_amendment.sql)
   5. [05_product_stock_version_concurrency.sql](file:///e:/freelancing/RAINBOW-ENTERPRICES/database/05_product_stock_version_concurrency.sql)
   6. [06_razorpay_payment_architecture_schema.sql](file:///e:/freelancing/RAINBOW-ENTERPRICES/database/06_razorpay_payment_architecture_schema.sql)
   7. [07_razorpay_payment_lifecycle_rpcs.sql](file:///e:/freelancing/RAINBOW-ENTERPRICES/database/07_razorpay_payment_lifecycle_rpcs.sql)
   - *Do NOT run legacy/retired COD files:* `03_cod_order_atomic_rpc.sql`, `04_cod_order_lifecycle_atomic.sql`, `05_cod_create_order_coupon_id_amendment.sql`, or legacy `schema.sql` / `seed.sql`.
3. Provision one staging test customer and one staging admin account (`UPDATE public.profiles SET is_admin = true WHERE email = '<staging-admin-email>';`).
4. Verify staging baseline counts match production pre-activation (`147` active products, `stock_version = 1` across all 147, `18` categories, `2` coupons, `0` orders/payments/refunds/reservations).

---

## 3. End-to-End Staging Verification Checklist

Execute these checks in **Staging with Razorpay Test Mode** before enabling Live Production:

### Payments & Checkout Recovery
- [ ] **Standard Capture (Authenticated + Guest):** Free shipping rule (`subtotal >= ₹500 -> ₹0`, `< ₹500 -> ₹50`), `RAINBOW10` & `WELCOME50` coupon calculation, Razorpay Checkout modal renders authoritative paise total, `/api/checkout/razorpay/verify` settles order (`payment_status = 'paid'`, `reservation_status = 'consumed'`), cart clears only after HTTP 200, receipt renders safely.
- [ ] **Tamper Rejection:** Altered client item prices/totals/discounts are ignored by server pricing; mutated `razorpay_signature` returns `400/401` and preserves cart.
- [ ] **Modal Dismissal & Refresh Recovery:** Dismissing Razorpay modal keeps reservation alive; refreshing checkout restores request identity and `/api/checkout/razorpay/status` re-opens active modal or recovers settled payment without creating duplicate orders.
- [ ] **Payment Failure & Retry:** Failed card/UPI test case records failed `payment_transactions` attempt without releasing reservation; retry reuses existing Razorpay order cleanly.
- [ ] **Authorized Awaiting Capture:** Webhook/status `authorized` records attempt without marking `paid` or allowing fulfillment until `payment.captured`.

### Bounded Expiry, Concurrency & Ambiguity
- [ ] **Gateway-Linked Bounded Expiry Protection:** Confirm worker batches capped by `maxReconcileOrders` or `deadlineMs` (or experiencing gateway timeouts) NEVER call `release_expired_razorpay_reservations_atomic` on unverified gateway-linked orders (`skippedUnverifiedGatewayOrders` increments; reservations remain intact).
- [ ] **Unclaimed & Verified-Unpaid Expiry:** Orders with `gateway_order_state = 'unclaimed'` or confirmed-unpaid at Razorpay release atomically (1 transaction per order), restoring exact SKU `stock` and `coupons.times_used`.
- [ ] **Late Capture vs. Explicit Cancellation:** Payment captured after automatic `system_expiry` recovers if SKU stock & coupon eligibility still hold, otherwise marks `requires_manual_review = true` (`LATE_CAPTURE_*`). Payment captured after explicit admin/customer cancellation remains `status = 'Cancelled'` (`CAPTURED_AFTER_EXPLICIT_CANCELLATION`) for refund.
- [ ] **Gateway Cancellation Guard:** Both customer (`/api/checkout/razorpay/cancel`) and admin (`/api/admin/orders/[id]/cancel-unpaid` and `PATCH Cancelled`) refuse cancellation when credentials are missing, gateway lookup errors, or a payment exists.

### Webhooks, Refunds & Admin Ledger
- [ ] **Webhook Delivery & Replay:** Verify `X-Razorpay-Signature` acceptance, duplicate `X-Razorpay-Event-Id` idempotency, conflicting payload rejection (`409`), and replay of `unmatched_order` / `ambiguous_reconciliation` events by `/api/internal/payments/reconcile`.
- [ ] **Admin Partial & Full Refund:**
  - Partial refund leaves `grossCapturedPayments` intact, increments `processedRefundsTotal`, reduces `netCapturedRevenue`, keeps unshipped order open without restoring stock.
  - Full refund on unshipped order (`New`/`Accepted`/`Packed`) cancels order and restores stock/coupon once; shipped/delivered full refund does NOT auto-restock.
  - Simulated refund timeout recovers via `reconcilePendingRefunds` / admin Reconcile using `notes.internal_refund_id` + `idempotency_key` + `X-Refund-Idempotency` without duplicate refunds.
- [ ] **Duplicate Capture Anomaly:** Confirm duplicate payment capture on one order sets `is_primary_settlement = false`, keeps order out of normal revenue, surfaces in duplicate breakdown (`gross`, `refunded`, `remaining`), blocks fulfillment advancement until resolved, and clears review flag once excess tx is refunded.
- [ ] **Test-Mode Production Blocker:** Confirm setting `VERCEL_ENV=production` with `rzp_test_...` rejects checkout validation (`onlinePaymentsAvailable: false`) and `/api/checkout/razorpay/create-order` (`503 RAZORPAY_TEST_CREDENTIALS_BLOCKED_IN_PRODUCTION`).

---

## 4. Production Deployment & Emergency Rollback Checklist

### Pre-Cutover (Staging -> Live Production)
1. Confirm **0 failed assertions** across all automated tests and staging E2E checklist items above.
2. Confirm **Supabase Pro (\$25/mo)** (automated daily backups, no 7-day pause) and **Vercel Pro (\$20/mo)** (commercial hosting + Legacy Cron eligibility).
3. Take a fresh manual `pg_dump 17.12` pre-launch backup of live Supabase.
4. Set **Live** environment variables in Vercel Production (`RAZORPAY_KEY_ID=rzp_live_...`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `CRON_SECRET`, `COD_ORDERS_ENABLED=false`, `ONLINE_PAYMENTS_ENABLED=false` initially).
5. Deploy updated build, then run smoke check on `/checkout` (verify honest unavailable state before cutover) and test Bearer auth on `GET /api/internal/payments/reconcile`.
6. Flip `ONLINE_PAYMENTS_ENABLED=true` in Vercel Production + redeploy/apply env, and register `vercel.json` `*/5 * * * *` Cron Job per [payment-reconciliation-scheduler.md](file:///e:/freelancing/RAINBOW-ENTERPRICES/docs/payment-reconciliation-scheduler.md).
7. Execute **one** controlled live low-value real transaction, verify settlement in `/admin/dashboard` Payments & Overview, and refund + reconcile cleanly.

### Immediate Emergency Rollback Procedure
If any live payment anomaly occurs after activation:
1. **Immediate Soft Kill-Switch (< 30 seconds, zero data loss):**
   - Set `ONLINE_PAYMENTS_ENABLED=false` in Vercel Production Environment Variables and trigger immediate redeploy (or roll back Vercel deployment).
   - Effect: `/api/checkout/validate` and `/api/checkout/razorpay/create-order` immediately stop accepting new payment sessions (`503 ONLINE_PAYMENT_UNAVAILABLE`), while `/api/webhooks/razorpay`, `/api/checkout/razorpay/verify`, `/api/internal/payments/reconcile`, and `/api/admin/payments/*` **continue functioning** so already-initiated/captured payments and refunds settle safely!
2. **Preserve Audit & Ledger:** Do NOT drop tables, disable triggers, or delete `orders` / `payment_transactions` / `payment_refunds` / `order_lifecycle_audit_logs`.
3. **Reconcile & Refund In-Flight Orders:** Keep the reconciliation cron running cleanly or trigger `GET/POST /api/internal/payments/reconcile` with `Bearer <CRON_SECRET>` until pending reservations expire and ambiguous/captured orders settle, then process any needed refunds from `/admin/dashboard` -> `Payments`.
