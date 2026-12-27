# Rainbow Enterprises — Payment Reconciliation Scheduler Deployment Guide

> [!IMPORTANT]
> **Preparation Only:** This document provides architecture comparison, configuration examples, and deployment steps. Do **not** register or activate schedules until Razorpay merchant credentials (`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`) are provisioned and verified.

---

## 1. Scheduler Comparison (Commercial Production Use)

| Option | Commercial Eligibility | Min Production Cost | Invocation Protocol | Frequency & Limits | Reliability & Tradeoffs |
| --- | --- | --- | --- | --- | --- |
| **Vercel Legacy Cron Jobs (Recommended for Vercel Pro)** | Permitted on **Vercel Pro** (Hobby forbids commercial sites) | **\$20/mo** Pro base (includes \$20 usage credit; \$0 extra cron fee) | `HTTP GET` to `/api/internal/payments/reconcile` with `Authorization: Bearer <CRON_SECRET>` | Up to `* * * * *` (recommended: `*/5 * * * *` = ~8,640 runs/mo); `maxDuration = 60` | **GA / stable**, native secret header injection, zero external infra. Hobby is limited to 1/day and non-commercial only. |
| **Vercel Schedules (Beta)** | Permitted on **Vercel Pro** (Hobby: non-commercial, min 15-min interval, 5,000 runs/mo cap) | **\$20/mo** Pro base | Path targets default to `HTTP POST` (or `requestMethod: "GET"`) with `Bearer <CRON_SECRET>` | Up to `* * * * *` on Pro; configurable 1–15 min jitter window | Flexible timezone/jitter support, but currently **Beta**. |
| **Supabase `pg_cron` + `pg_net`** | Commercial permitted on Free & Pro; Free pauses after 7 days inactivity | **\$25/mo** Supabase Pro (Free \$0 pauses if inactive & lacks backups) | SQL `net.http_post` via `pg_net` calling `POST /api/internal/payments/reconcile` with Vault Bearer token | Custom SQL cron (down to 1 minute); internal DB expiry RPCs can run in SQL | Must pair with Vault secrets (`vault.decrypted_secrets`). Adding Supabase Pro (\$25/mo) on top of Vercel Pro (\$20/mo) raises base hosting to **\$45/mo**, though Supabase Pro is still recommended independently for daily automated backups. |

### Recommendation
1. **Use Vercel Cron Jobs on Vercel Pro (\$20/month)** on a **every-5-minutes schedule (`*/5 * * * *`)** once online payments go live.
   - Because Rainbow Enterprises is a commercial e-commerce store, Vercel's Terms require Vercel Pro (\$20/month), which includes a \$20 monthly usage credit and native GA cron scheduling with no additional scheduler vendor cost.
   - Our worker route ([route.ts](file:///e:/freelancing/RAINBOW-ENTERPRICES/src/app/api/internal/payments/reconcile/route.ts)) exports both `GET` (for Legacy Vercel Cron Jobs) and `POST` (for Vercel Schedules or `pg_net`), enforces `maxDuration = 60`, enforces a 45s internal deadline (`deadlineMs`), and verifies `Authorization: Bearer <PAYMENT_RECONCILIATION_CRON_SECRET || CRON_SECRET>` in constant time.
2. **Database Tier Note:** Keep upgrading **Supabase to Pro (\$25/mo)** prior to public payment launch for daily automated PostgreSQL backups and zero inactivity pausing. Even if using Supabase Pro, triggering the Next.js worker from Vercel Cron keeps Razorpay HTTP API reconciliation and secret management in one place.

---

## 2. Correctness Under Delayed, Overlapping, or Interrupted Runs

The payment architecture stays safe even if scheduled runs overlap, arrive late, or hit the execution deadline:
- **Real-time self-healing outside cron:** Razorpay webhooks (`/api/webhooks/razorpay`) and customer checkout polling (`/api/checkout/razorpay/status`) settle captured payments and reconcile gateway leases on demand even if cron is delayed.
- **Overlapping runs:**
  - `release_expired_razorpay_reservations_atomic` acquires a non-blocking per-order advisory lock (`pg_try_advisory_xact_lock`) and skips orders held by another worker or active gateway lease (`lease_expires_at > now()`).
  - Gateway attempts and refunds use leased rows with monotonic `fencing_token` checks and `lease_token` UUIDs, rejecting stale completions cleanly.
- **Interrupted runs / Deadline termination:**
  - Each expired reservation releases in its **own single-order transaction** (`p_batch_size = 1`).
  - Worker phases enforce bounded batch limits (`maxOrders`, `maxRefunds`, `maxWebhookEvents`) and `deadlineMs` (default `45,000ms`), stopping cleanly before timeout so partially processed batches resume safely on the next run.

---

## 3. Configuration Examples (DO NOT COMMIT/ACTIVATE YET)

### Option A — Legacy Vercel Cron (`vercel.json` on Vercel Pro)
```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "crons": [
    {
      "path": "/api/internal/payments/reconcile",
      "schedule": "*/5 * * * *"
    }
  ]
}
```
Required Vercel Environment Variables (Production):
- `CRON_SECRET`: random 64-character hex string (`>= 32` chars; sent automatically by Vercel Cron as `Authorization: Bearer <CRON_SECRET>`)
- OR set `PAYMENT_RECONCILIATION_CRON_SECRET` to match `CRON_SECRET` if invoking manually as well (`reconciliation.ts` checks `PAYMENT_RECONCILIATION_CRON_SECRET || CRON_SECRET`).

### Option B — Supabase `pg_cron` + `pg_net` (Optional Alternative on Supabase Pro)
Store the bearer secret inside Supabase Vault (`cron_worker_secret`) and production worker URL (`cron_worker_url`), then schedule:
```sql
SELECT cron.schedule(
  'rainbow-payment-reconcile-every-5m',
  '*/5 * * * *',
  $$
  SELECT net.http_post(
    url := (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_worker_url'),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'cron_worker_secret')
    ),
    body := '{"maxExpiredOrders":20,"maxReconcileOrders":10,"maxRefunds":10,"maxWebhookEvents":10}'::jsonb
  );
  $$
);
```
