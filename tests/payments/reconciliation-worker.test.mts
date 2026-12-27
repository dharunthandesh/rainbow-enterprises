import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  verifyWorkerAuthorization,
  runExpiredReservationCleanup,
  reconcilePendingGatewayAttempts,
  reconcilePendingRefunds,
  reconcileAmbiguousRefundWebhooks,
  handlePaymentReconcileWorkerPost,
} from '@/lib/payments/reconciliation';
import {
  handleRazorpayOrderInitPost,
  handleRazorpayUnpaidCancelPost,
  verifyOrderSafeToCancelAtGateway,
} from '@/lib/payments/razorpay-service';
import {
  handleAdminUnpaidCancelPost,
} from '@/lib/admin/payments';
import {
  updateAdminOrderStatus,
} from '@/lib/admin/orders';
import {
  computeDashboardPaymentBreakdown,
} from '@/lib/admin/dashboard';
import {
  createSignedGuestCookieValue,
  deriveOrderUuidFromHmac,
} from '@/lib/checkout/orders';
import {
  RazorpayApiError,
  createRazorpayClient,
  getRazorpayCredentials,
  hasRazorpayCredentialsConfigured,
  isLiveProductionEnvironment,
  type RazorpayClient,
  type RazorpayPaymentEntity,
  type RazorpayRefundEntity,
} from '@/lib/payments/razorpay-client';

const TEST_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_CHECKOUT_SECRET = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
const ADMIN_ID = '99999999-9999-4999-8999-999999999999';
const USER_ID = '11111111-1111-4111-8111-111111111111';

interface HarnessState {
  orders: Array<Record<string, unknown>>;
  orderItems: Array<Record<string, unknown>>;
  attempts: Array<Record<string, unknown>>;
  txs: Array<Record<string, unknown>>;
  refunds: Array<Record<string, unknown>>;
  webhooks: Array<Record<string, unknown>>;
  rpcCalls: Array<{ fn: string; params: Record<string, unknown> }>;
  failReleaseOrderIds: Set<string>;
}

function createReconciliationHarness(): {
  client: SupabaseClient;
  state: HarnessState;
} {
  const state: HarnessState = {
    orders: [],
    orderItems: [],
    attempts: [],
    txs: [],
    refunds: [],
    webhooks: [],
    rpcCalls: [],
    failReleaseOrderIds: new Set(),
  };

  const client = {
    from(table: string) {
      const filters: Array<[string, unknown]> = [];
      let inFilter: { col: string; vals: unknown[] } | null = null;
      let notNullCol: string | null = null;
      let lteFilter: { col: string; val: unknown } | null = null;
      let limitVal: number | null = null;

      const q: Record<string, (...args: never[]) => unknown> = {
        select() {
          return q;
        },
        eq(col: string, val: unknown) {
          filters.push([col, val]);
          return q;
        },
        in(col: string, vals: unknown[]) {
          inFilter = { col, vals };
          return q;
        },
        not(col: string, op: string, val: unknown) {
          if (op === 'is' && val === null) notNullCol = col;
          return q;
        },
        lte(col: string, val: unknown) {
          lteFilter = { col, val };
          return q;
        },
        order() {
          return q;
        },
        limit(n: number) {
          limitVal = n;
          return q;
        },
        async maybeSingle() {
          const rows = computeRows();
          return { data: rows[0] ?? null, error: null };
        },
        then(onOk: (v: unknown) => unknown, onErr?: (e: unknown) => unknown) {
          return Promise.resolve({ data: computeRows(), error: null }).then(onOk, onErr);
        },
      };

      function computeRows(): Array<Record<string, unknown>> {
        const src =
          table === 'orders'
            ? state.orders
            : table === 'order_items'
              ? state.orderItems
              : table === 'razorpay_order_attempts'
                ? state.attempts
                : table === 'payment_transactions'
                  ? state.txs
                  : table === 'payment_refunds'
                    ? state.refunds
                    : table === 'payment_webhook_events'
                      ? state.webhooks
                      : [];

        let res = src.filter((r) => filters.every(([c, v]) => r[c] === v));
        if (inFilter) {
          res = res.filter((r) => inFilter!.vals.includes(r[inFilter!.col]));
        }
        if (notNullCol) {
          res = res.filter((r) => r[notNullCol!] !== null && r[notNullCol!] !== undefined);
        }
        if (lteFilter) {
          res = res.filter((r) => String(r[lteFilter!.col] ?? '') <= String(lteFilter!.val));
        }
        if (limitVal !== null) {
          res = res.slice(0, limitVal);
        }
        return res;
      }

      return q;
    },

    async rpc(fnName: string, params: Record<string, unknown>) {
      state.rpcCalls.push({ fn: fnName, params });

      if (fnName === 'release_expired_razorpay_reservations_atomic') {
        const orderId = String(params.p_order_id || '');
        if (state.failReleaseOrderIds.has(orderId)) {
          return { data: null, error: { message: 'LOCK_CONTENTION' } };
        }
        const ord = state.orders.find(
          (o) =>
            o.id === orderId &&
            o.payment_status === 'pending' &&
            o.status === 'New' &&
            o.reservation_status === 'active'
        );
        if (!ord) {
          return { data: { releasedCount: 0 }, error: null };
        }
        ord.reservation_status = 'expired';
        ord.status = 'Cancelled';
        ord.payment_status = 'failed';
        ord.cancellation_source = 'system_expiry';
        return { data: { releasedCount: 1 }, error: null };
      }

      if (fnName === 'claim_razorpay_order_lease_atomic') {
        const orderId = String(params.p_order_id);
        const ord = state.orders.find((o) => o.id === orderId);
        if (!ord) return { data: null, error: { message: 'ORDER_NOT_FOUND' } };
        if (ord.payment_status === 'paid') {
          return { data: { action: 'ALREADY_PAID', orderId }, error: null };
        }
        const attempt = state.attempts.find(
          (a) =>
            a.order_id === orderId &&
            ['creating', 'reconciling', 'ambiguous', 'reconciled_absent'].includes(
              String(a.status)
            )
        );
        if (!attempt) {
          return { data: { action: 'NO_ACTION' }, error: null };
        }
        attempt.status = 'reconciling';
        attempt.fencing_token = Number(attempt.fencing_token ?? 1) + 1;
        attempt.lease_token = crypto.randomUUID();
        attempt.lease_expires_at = new Date(Date.now() + 25_000).toISOString();
        return {
          data: {
            action: 'RECONCILE_AT_GATEWAY',
            attemptId: attempt.id,
            fencingToken: attempt.fencing_token,
            leaseToken: attempt.lease_token,
            receipt: attempt.receipt,
            amountPaise: attempt.amount_paise,
          },
          error: null,
        };
      }

      if (fnName === 'complete_razorpay_order_lease_atomic') {
        const attempt = state.attempts.find((a) => a.id === params.p_attempt_id);
        if (!attempt) return { data: null, error: { message: 'LEASE_NOT_FOUND' } };
        if (attempt.lease_token !== params.p_lease_token) {
          return { data: null, error: { message: 'LEASE_CONFLICT' } };
        }
        attempt.status = params.p_outcome;
        attempt.lease_expires_at = null;
        if (params.p_outcome === 'created') {
          attempt.razorpay_order_id = params.p_razorpay_order_id;
          attempt.is_active = true;
          const ord = state.orders.find((o) => o.id === attempt.order_id);
          if (ord) {
            ord.active_razorpay_order_id = params.p_razorpay_order_id;
            ord.gateway_order_state = 'created';
          }
        }
        return { data: { status: params.p_outcome }, error: null };
      }

      if (fnName === 'finalize_razorpay_payment_atomic') {
        const ord =
          state.orders.find((o) => o.id === params.p_order_id) ||
          state.orders.find((o) => o.active_razorpay_order_id === params.p_razorpay_order_id);
        if (!ord) {
          return { data: { deduplicated: false, outcome: 'UNMATCHED_GATEWAY_ORDER' }, error: null };
        }

        const payId = String(params.p_razorpay_payment_id);
        const gwStatus = String(params.p_gateway_status);

        if (gwStatus === 'authorized') {
          const existing = state.txs.find((t) => t.razorpay_payment_id === payId);
          if (!existing) {
            state.txs.push({
              id: `tx-${state.txs.length + 1}`,
              order_id: ord.id,
              razorpay_order_id: params.p_razorpay_order_id,
              razorpay_payment_id: payId,
              status: 'authorized',
              captured_amount_paise: 0,
              is_primary_settlement: false,
            });
          }
          if (params.p_webhook_event_id) {
            const wh = state.webhooks.find((w) => w.event_id === params.p_webhook_event_id);
            if (wh) wh.processing_status = 'processed';
          }
          return { data: { deduplicated: false, outcome: 'AUTHORIZED_AWAITING_CAPTURE' }, error: null };
        }

        if (gwStatus === 'captured') {
          const primary = state.txs.find(
            (t) => t.order_id === ord.id && t.is_primary_settlement === true
          );
          if (primary && primary.razorpay_payment_id === payId) {
            if (params.p_webhook_event_id) {
              const wh = state.webhooks.find((w) => w.event_id === params.p_webhook_event_id);
              if (wh) wh.processing_status = 'processed';
            }
            return { data: { deduplicated: true, outcome: 'ALREADY_CAPTURED' }, error: null };
          }
          if (primary && primary.razorpay_payment_id !== payId) {
            state.txs.push({
              id: `tx-${state.txs.length + 1}`,
              order_id: ord.id,
              razorpay_order_id: params.p_razorpay_order_id,
              razorpay_payment_id: payId,
              status: 'captured',
              captured_amount_paise: params.p_amount_paise,
              refunded_amount_paise: 0,
              is_primary_settlement: false,
            });
            ord.requires_manual_review = true;
            ord.manual_review_reason = `DUPLICATE_CAPTURED_PAYMENT:${payId}`;
            return { data: { deduplicated: false, outcome: 'DUPLICATE_CAPTURE_ANOMALY' }, error: null };
          }

          if (ord.status === 'Cancelled' && ord.cancellation_source === 'admin') {
            ord.payment_status = 'paid';
            ord.captured_amount_paise = params.p_amount_paise;
            ord.reservation_status = 'capture_conflict_unfulfilled';
            ord.requires_manual_review = true;
            ord.manual_review_reason = 'CAPTURED_AFTER_EXPLICIT_CANCELLATION';
            state.txs.push({
              id: `tx-${state.txs.length + 1}`,
              order_id: ord.id,
              razorpay_order_id: params.p_razorpay_order_id,
              razorpay_payment_id: payId,
              status: 'captured',
              captured_amount_paise: params.p_amount_paise,
              refunded_amount_paise: 0,
              is_primary_settlement: true,
            });
            return {
              data: { deduplicated: false, outcome: 'CAPTURED_AFTER_EXPLICIT_CANCELLATION' },
              error: null,
            };
          }

          if (ord.status === 'Cancelled' && ord.cancellation_source === 'system_expiry') {
            ord.status = 'New';
            ord.cancellation_source = 'none';
          }
          ord.payment_status = 'paid';
          ord.reservation_status = 'consumed';
          ord.captured_amount_paise = params.p_amount_paise;
          state.txs.push({
            id: `tx-${state.txs.length + 1}`,
            order_id: ord.id,
            razorpay_order_id: params.p_razorpay_order_id,
            razorpay_payment_id: payId,
            status: 'captured',
            captured_amount_paise: params.p_amount_paise,
            refunded_amount_paise: 0,
            is_primary_settlement: true,
          });
          if (params.p_webhook_event_id) {
            const wh = state.webhooks.find((w) => w.event_id === params.p_webhook_event_id);
            if (wh) wh.processing_status = 'processed';
          }
          return { data: { deduplicated: false, outcome: 'CAPTURED' }, error: null };
        }
        return { data: { deduplicated: false, outcome: 'FAILED_ATTEMPT_RECORDED' }, error: null };
      }

      if (fnName === 'cancel_unpaid_razorpay_order_atomic') {
        const ord = state.orders.find((o) => o.id === params.p_order_id);
        if (!ord) return { data: null, error: { message: 'ORDER_NOT_FOUND' } };
        if (ord.payment_status !== 'pending' && ord.payment_status !== 'failed') {
          return { data: null, error: { message: 'ORDER_ALREADY_PAID: Paid' } };
        }
        ord.status = 'Cancelled';
        ord.payment_status = 'failed';
        ord.reservation_status = 'released';
        ord.cancellation_source = params.p_is_admin ? 'admin' : 'guest';
        return { data: { cancelled: true, orderId: ord.id }, error: null };
      }

      if (fnName === 'claim_razorpay_refund_atomic') {
        const ref = state.refunds.find((r) => r.idempotency_key === params.p_idempotency_key);
        if (!ref) return { data: null, error: { message: 'REFUND_NOT_FOUND' } };
        if (ref.status === 'processed') {
          return {
            data: {
              action: 'ALREADY_PROCESSED',
              refundId: ref.id,
              razorpayRefundId: ref.razorpay_refund_id,
            },
            error: null,
          };
        }
        ref.fencing_token = Number(ref.fencing_token ?? 1) + 1;
        ref.lease_token = crypto.randomUUID();
        ref.lease_expires_at = new Date(Date.now() + 25_000).toISOString();
        ref.status = 'reconciling';
        return {
          data: {
            action: 'RECONCILE_AT_GATEWAY',
            refundId: ref.id,
            idempotencyKey: ref.idempotency_key,
            fencingToken: ref.fencing_token,
            leaseToken: ref.lease_token,
            razorpayPaymentId: ref.razorpay_payment_id,
            razorpayRefundId: ref.razorpay_refund_id,
            amountPaise: ref.requested_amount_paise,
          },
          error: null,
        };
      }

      if (fnName === 'reconcile_razorpay_refund_atomic') {
        const ref = state.refunds.find(
          (r) => r.id === params.p_refund_id || r.idempotency_key === params.p_idempotency_key
        );
        if (!ref) {
          return {
            data: { deduplicated: false, outcome: 'AMBIGUOUS_REFUND_RECONCILIATION_REQUIRED' },
            error: null,
          };
        }
        ref.status = params.p_outcome;
        ref.lease_expires_at = null;
        if (params.p_razorpay_refund_id) {
          ref.razorpay_refund_id = params.p_razorpay_refund_id;
        }
        if (params.p_webhook_event_id) {
          const wh = state.webhooks.find((w) => w.event_id === params.p_webhook_event_id);
          if (wh) wh.processing_status = 'processed';
        }
        return {
          data: {
            deduplicated: false,
            refundId: ref.id,
            refundStatus: ref.status,
            transactionStatus: ref.status === 'processed' ? 'refunded' : 'captured',
          },
          error: null,
        };
      }

      throw new Error(`Unexpected RPC ${fnName}`);
    },
  } as unknown as SupabaseClient;

  return { client, state };
}

function createMockGateway(overrides: Partial<RazorpayClient> = {}): RazorpayClient & { calls: string[] } {
  const calls: string[] = [];
  return {
    keyId: 'rzp_test_Key1234',
    calls,
    async createOrder(input) {
      calls.push(`POST /orders:${input.receipt}`);
      throw new Error('Worker must NEVER call createOrder');
    },
    async fetchOrderById(id) {
      calls.push(`GET /orders/${id}`);
      return { id, amount: 45000, currency: 'INR', status: 'created' };
    },
    async fetchOrdersByReceipt(receipt) {
      calls.push(`GET /orders?receipt=${receipt}`);
      return [];
    },
    async fetchOrderPayments(id) {
      calls.push(`GET /orders/${id}/payments`);
      return [];
    },
    async fetchPayment(id) {
      calls.push(`GET /payments/${id}`);
      return {
        id,
        amount: 45000,
        currency: 'INR',
        status: 'captured',
        order_id: 'order_Default01',
        method: 'upi',
      };
    },
    async createRefund() {
      calls.push('POST /refund');
      throw new Error('Recovery worker must NEVER issue replacement createRefund');
    },
    async fetchPaymentRefunds(id) {
      calls.push(`GET /payments/${id}/refunds`);
      return [];
    },
    async fetchRefund(id) {
      calls.push(`GET /refunds/${id}`);
      return {
        id,
        amount: 15000,
        currency: 'INR',
        payment_id: 'pay_Default01',
        status: 'processed',
      };
    },
    ...overrides,
  };
}

test('worker authorization enforces 503 for missing/short secrets and 401 constant-time rejection for invalid Bearer headers', () => {
  const missing = verifyWorkerAuthorization(`Bearer ${TEST_SECRET}`, {});
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.status, 503);
    assert.equal(missing.code, 'WORKER_SECRET_MISSING');
  }

  const shortSecret = verifyWorkerAuthorization('Bearer short', {
    PAYMENT_RECONCILIATION_CRON_SECRET: 'too_short_secret',
  });
  assert.equal(shortSecret.ok, false);
  if (!shortSecret.ok) assert.equal(shortSecret.status, 503);

  const missingHeader = verifyWorkerAuthorization(null, {
    CRON_SECRET: TEST_SECRET,
  });
  assert.equal(missingHeader.ok, false);
  if (!missingHeader.ok) assert.equal(missingHeader.status, 401);

  const wrongToken = verifyWorkerAuthorization('Bearer ' + 'a'.repeat(64), {
    CRON_SECRET: TEST_SECRET,
  });
  assert.equal(wrongToken.ok, false);
  if (!wrongToken.ok) assert.equal(wrongToken.status, 401);

  const valid = verifyWorkerAuthorization(`Bearer ${TEST_SECRET}`, {
    CRON_SECRET: TEST_SECRET,
  });
  assert.equal(valid.ok, true);
});

test('missing credentials fail closed (503) when gateway/refund/webhook work exists and never produce simulated gateway success', async () => {
  const { client, state } = createReconciliationHarness();

  state.orders.push({
    id: '10000000-0000-4000-8000-000000000001',
    order_number: 'RWB-AMB-001',
    payment_status: 'pending',
    status: 'New',
    reservation_status: 'active',
    reservation_expires_at: '2026-12-26T00:00:00.000Z',
    gateway_order_state: 'ambiguous',
    amount_paise: 45000,
  });
  state.attempts.push({
    id: 'att-1',
    order_id: '10000000-0000-4000-8000-000000000001',
    receipt: 'RWB-AMB-001',
    razorpay_order_id: null,
    amount_paise: 45000,
    status: 'ambiguous',
  });

  // Pending gateway work + missing Razorpay client -> 503 RAZORPAY_CREDENTIALS_MISSING, and ambiguous order NOT expired blindly
  const failClosed = await handlePaymentReconcileWorkerPost(
    {},
    {
      authorizationHeader: `Bearer ${TEST_SECRET}`,
      getAdminClient: () => client,
      getRazorpayClient: () => null,
      env: { PAYMENT_RECONCILIATION_CRON_SECRET: TEST_SECRET, ONLINE_PAYMENTS_ENABLED: 'false' },
      now: new Date('2026-12-27T00:00:00.000Z'),
    }
  );
  assert.equal(failClosed.status, 503);
  assert.equal(failClosed.body.code, 'RAZORPAY_CREDENTIALS_MISSING');
  assert.equal(failClosed.body.credentialsConfigured, false);
  assert.equal(state.orders[0].reservation_status, 'active');
  assert.deepEqual(failClosed.body.gatewayReconciliation, {
    skipped: true,
    reason: 'RAZORPAY_CREDENTIALS_MISSING',
  });
});

test('worker reconciles captured/authorized/ambiguous orders BEFORE expiry, preserves explicitly cancelled orders, and handles duplicate captures', async () => {
  const { client, state } = createReconciliationHarness();

  const ORD_RACE = '20000000-0000-4000-8000-000000000001'; // expired timer, but paid at gateway!
  const ORD_AMBIG = '20000000-0000-4000-8000-000000000002'; // ambiguous creating lease -> found & settled
  const ORD_AUTH = '20000000-0000-4000-8000-000000000003'; // authorized awaiting capture
  const ORD_EXPLICIT_CANCEL = '20000000-0000-4000-8000-000000000004'; // admin cancelled -> late capture flagged manual review, NEVER reopened
  const ORD_DUP = '20000000-0000-4000-8000-000000000005'; // already paid -> detects second capture anomaly

  state.orders.push(
    {
      id: ORD_RACE,
      order_number: 'RWB-RACE-01',
      payment_status: 'pending',
      status: 'New',
      reservation_status: 'active',
      reservation_expires_at: '2026-12-26T23:55:00.000Z',
      active_razorpay_order_id: 'order_RaceCaptured01',
      gateway_order_state: 'created',
      amount_paise: 50000,
    },
    {
      id: ORD_AMBIG,
      order_number: 'RWB-AMBIG-02',
      payment_status: 'pending',
      status: 'New',
      reservation_status: 'active',
      reservation_expires_at: '2026-12-27T00:30:00.000Z',
      active_razorpay_order_id: null,
      gateway_order_state: 'ambiguous',
      amount_paise: 45000,
    },
    {
      id: ORD_AUTH,
      order_number: 'RWB-AUTH-03',
      payment_status: 'pending',
      status: 'New',
      reservation_status: 'active',
      reservation_expires_at: '2026-12-27T00:30:00.000Z',
      active_razorpay_order_id: 'order_AuthOnly03',
      gateway_order_state: 'created',
      amount_paise: 30000,
    },
    {
      id: ORD_EXPLICIT_CANCEL,
      order_number: 'RWB-CANCEL-04',
      payment_status: 'failed',
      status: 'Cancelled',
      reservation_status: 'released',
      cancellation_source: 'admin',
      active_razorpay_order_id: 'order_ExplicitCancel04',
      gateway_order_state: 'created',
      amount_paise: 40000,
    },
    {
      id: ORD_DUP,
      order_number: 'RWB-DUP-05',
      payment_status: 'paid',
      status: 'Accepted',
      reservation_status: 'consumed',
      active_razorpay_order_id: 'order_DupCap05',
      gateway_order_state: 'created',
      amount_paise: 55000,
      captured_amount_paise: 55000,
    }
  );

  state.attempts.push(
    { id: 'att-race', order_id: ORD_RACE, receipt: 'RWB-RACE-01', razorpay_order_id: 'order_RaceCaptured01', amount_paise: 50000, status: 'created', is_active: true },
    { id: 'att-amb', order_id: ORD_AMBIG, receipt: 'RWB-AMBIG-02', razorpay_order_id: null, amount_paise: 45000, status: 'creating', lease_expires_at: '2026-12-26T23:50:00.000Z', fencing_token: 1 },
    { id: 'att-auth', order_id: ORD_AUTH, receipt: 'RWB-AUTH-03', razorpay_order_id: 'order_AuthOnly03', amount_paise: 30000, status: 'created', is_active: true },
    { id: 'att-can', order_id: ORD_EXPLICIT_CANCEL, receipt: 'RWB-CANCEL-04', razorpay_order_id: 'order_ExplicitCancel04', amount_paise: 40000, status: 'created', is_active: true },
    { id: 'att-dup', order_id: ORD_DUP, receipt: 'RWB-DUP-05', razorpay_order_id: 'order_DupCap05', amount_paise: 55000, status: 'created', is_active: true }
  );

  state.txs.push({
    id: 'tx-dup-primary',
    order_id: ORD_DUP,
    razorpay_order_id: 'order_DupCap05',
    razorpay_payment_id: 'pay_Primary05',
    status: 'captured',
    captured_amount_paise: 55000,
    is_primary_settlement: true,
  });

  const gateway = createMockGateway({
    async fetchOrdersByReceipt(receipt) {
      if (receipt === 'RWB-AMBIG-02') {
        return [{ id: 'order_AmbigFound02', amount: 45000, currency: 'INR', receipt, status: 'paid' }];
      }
      return [];
    },
    async fetchOrderPayments(rzpOrdId): Promise<RazorpayPaymentEntity[]> {
      if (rzpOrdId === 'order_RaceCaptured01') {
        return [{ id: 'pay_RaceCap01', order_id: rzpOrdId, amount: 50000, currency: 'INR', status: 'captured', method: 'upi' }];
      }
      if (rzpOrdId === 'order_AmbigFound02') {
        return [{ id: 'pay_AmbigCap02', order_id: rzpOrdId, amount: 45000, currency: 'INR', status: 'captured', method: 'card' }];
      }
      if (rzpOrdId === 'order_AuthOnly03') {
        return [{ id: 'pay_Auth03', order_id: rzpOrdId, amount: 30000, currency: 'INR', status: 'authorized', method: 'netbanking' }];
      }
      if (rzpOrdId === 'order_ExplicitCancel04') {
        return [{ id: 'pay_LateExplicit04', order_id: rzpOrdId, amount: 40000, currency: 'INR', status: 'captured', method: 'upi' }];
      }
      if (rzpOrdId === 'order_DupCap05') {
        return [
          { id: 'pay_Primary05', order_id: rzpOrdId, amount: 55000, currency: 'INR', status: 'captured', method: 'upi' },
          { id: 'pay_Excess05', order_id: rzpOrdId, amount: 55000, currency: 'INR', status: 'captured', method: 'upi' },
        ];
      }
      return [];
    },
  });

  // Runs EVEN WHEN ONLINE_PAYMENTS_ENABLED=false
  const res = await handlePaymentReconcileWorkerPost(
    { maxExpiredOrders: 20, maxReconcileOrders: 10 },
    {
      authorizationHeader: `Bearer ${TEST_SECRET}`,
      getAdminClient: () => client,
      getRazorpayClient: () => gateway,
      env: {
        PAYMENT_RECONCILIATION_CRON_SECRET: TEST_SECRET,
        ONLINE_PAYMENTS_ENABLED: 'false',
      },
      now: new Date('2026-12-27T00:00:00.000Z'),
    }
  );

  assert.equal(res.status, 200);
  const gwSummary = res.body.gatewayReconciliation as Record<string, unknown>;
  assert.equal(gwSummary.attemptsReconciledCreated, 1);
  assert.equal(gwSummary.capturedPaymentsFinalized, 3); // race + ambig + explicit_cancel late capture
  assert.equal(gwSummary.authorizedPaymentsRecorded, 1);
  assert.equal(gwSummary.duplicateCapturesRecorded, 1);

  // Race order was settled PAID instead of expired!
  assert.equal(state.orders[0].payment_status, 'paid');
  assert.equal(state.orders[0].status, 'New');
  assert.equal(state.orders[0].reservation_status, 'consumed');
  assert.equal((res.body.expiredCleanup as { releasedOrders: number }).releasedOrders, 0);

  // Ambiguous order recovered without createOrder
  assert.equal(state.orders[1].payment_status, 'paid');

  // Explicitly cancelled order stays Cancelled & flagged manual review
  assert.equal(state.orders[3].status, 'Cancelled');
  assert.equal(state.orders[3].reservation_status, 'capture_conflict_unfulfilled');
  assert.equal(state.orders[3].requires_manual_review, true);

  // Duplicate capture flagged cleanly without overwriting primary
  assert.equal(state.orders[4].requires_manual_review, true);
  assert.equal(gateway.calls.some((c) => c.startsWith('POST /orders')), false);
});

test('worker recovers incomplete/ambiguous/pending refunds using exact correlation notes and missed payment webhooks', async () => {
  const { client, state } = createReconciliationHarness();

  const ORD_PAID = '30000000-0000-4000-8000-000000000001';
  const TX_ID = '40000000-0000-4000-8000-000000000001';
  const REF_AMBIG = '50000000-0000-4000-8000-000000000001';
  const REF_PEND = '50000000-0000-4000-8000-000000000002';

  state.orders.push({
    id: ORD_PAID,
    order_number: 'RWB-REF-01',
    payment_status: 'paid',
    status: 'New',
    reservation_status: 'consumed',
    amount_paise: 50000,
    active_razorpay_order_id: 'order_RefPay01',
  });
  state.txs.push({
    id: TX_ID,
    order_id: ORD_PAID,
    razorpay_order_id: 'order_RefPay01',
    razorpay_payment_id: 'pay_RefTarget01',
    status: 'captured',
    captured_amount_paise: 50000,
    is_primary_settlement: true,
  });

  state.refunds.push(
    {
      id: REF_AMBIG,
      order_id: ORD_PAID,
      payment_transaction_id: TX_ID,
      razorpay_payment_id: 'pay_RefTarget01',
      razorpay_refund_id: null,
      idempotency_key: 'adm_ref_timeout_001',
      requested_amount_paise: 15000,
      status: 'ambiguous',
      fencing_token: 1,
      lease_expires_at: null,
    },
    {
      id: REF_PEND,
      order_id: ORD_PAID,
      payment_transaction_id: TX_ID,
      razorpay_payment_id: 'pay_RefTarget01',
      razorpay_refund_id: 'rfnd_PendingBank02',
      idempotency_key: 'adm_ref_pending_002',
      requested_amount_paise: 15000,
      status: 'pending',
      fencing_token: 1,
      lease_expires_at: null,
    }
  );

  // Missed/unmatched webhook parked for replay
  state.webhooks.push({
    event_id: 'evt_parked_pay_1',
    event_type: 'payment.captured',
    razorpay_order_id: 'order_RefPay01',
    razorpay_payment_id: 'pay_RefTarget01',
    razorpay_refund_id: null,
    payload_sha256: 'a'.repeat(64),
    processing_status: 'unmatched_order',
    received_at: '2026-12-26T23:55:00.000Z',
  });

  const gateway = createMockGateway({
    async fetchPaymentRefunds(payId): Promise<RazorpayRefundEntity[]> {
      return [
        // Same amount DIFFERENT key -> MUST be ignored!
        {
          id: 'rfnd_WrongSameAmount',
          amount: 15000,
          currency: 'INR',
          payment_id: payId,
          status: 'processed',
          notes: { idempotency_key: 'adm_ref_other_999' },
        },
        {
          id: 'rfnd_RecoveredAmbig01',
          amount: 15000,
          currency: 'INR',
          payment_id: payId,
          status: 'processed',
          notes: { internal_refund_id: REF_AMBIG, idempotency_key: 'adm_ref_timeout_001' },
        },
      ];
    },
    async fetchRefund(rfndId): Promise<RazorpayRefundEntity> {
      return {
        id: rfndId,
        amount: 15000,
        currency: 'INR',
        payment_id: 'pay_RefTarget01',
        status: 'processed',
        notes: { internal_refund_id: REF_PEND, idempotency_key: 'adm_ref_pending_002' },
      };
    },
    async fetchPayment(payId): Promise<RazorpayPaymentEntity> {
      return {
        id: payId,
        order_id: 'order_RefPay01',
        amount: 50000,
        currency: 'INR',
        status: 'captured',
        method: 'upi',
      };
    },
  });

  const res = await handlePaymentReconcileWorkerPost(
    { maxRefunds: 10, maxWebhookEvents: 10 },
    {
      authorizationHeader: `Bearer ${TEST_SECRET}`,
      getAdminClient: () => client,
      getRazorpayClient: () => gateway,
      env: { PAYMENT_RECONCILIATION_CRON_SECRET: TEST_SECRET },
      now: new Date('2026-12-27T00:00:00.000Z'),
    }
  );

  assert.equal(res.status, 200);
  const refSummary = res.body.refundReconciliation as Record<string, unknown>;
  assert.equal(refSummary.checked, 2);
  assert.equal(refSummary.resolvedProcessed, 2);
  assert.equal(state.refunds[0].razorpay_refund_id, 'rfnd_RecoveredAmbig01');
  assert.equal(state.refunds[0].status, 'processed');
  assert.equal(state.refunds[1].status, 'processed');

  const whSummary = res.body.ambiguousRefundWebhooks as Record<string, unknown>;
  assert.equal(whSummary.reconciled, 1);
  assert.equal(state.webhooks[0].processing_status, 'processed');
  assert.equal(gateway.calls.some((c) => c === 'POST /refund'), false);
});

test('worker enforces bounded execution deadlines, batch caps, concurrent safety, and sanitized logs', async () => {
  const { client, state } = createReconciliationHarness();

  for (let i = 1; i <= 5; i++) {
    state.orders.push({
      id: `60000000-0000-4000-8000-00000000000${i}`,
      order_number: `RWB-BATCH-${i}`,
      payment_status: 'pending',
      status: 'New',
      reservation_status: 'active',
      reservation_expires_at: `2026-12-26T00:0${i}:00.000Z`,
      gateway_order_state: 'unclaimed',
      customer_email: 'secret-customer@example.com',
      customer_phone: '9876543210',
      amount_paise: 30000,
    });
  }

  // Concurrent runs should execute cleanly without double-counting releases across batch
  const [c1, c2] = await Promise.all([
    runExpiredReservationCleanup({ getAdminClient: () => client, maxOrders: 2, now: new Date('2026-12-27T00:00:00.000Z') }),
    runExpiredReservationCleanup({ getAdminClient: () => client, maxOrders: 2, now: new Date('2026-12-27T00:00:00.000Z') }),
  ]);
  assert.equal(c1.releasedOrders + c2.releasedOrders <= 4, true);

  // Add 1 more order and test deadline interruption + sanitized log check
  const logs: string[] = [];
  const origInfo = console.info;
  console.info = (...args: unknown[]) => {
    logs.push(args.map((a) => String(a)).join(' '));
  };

  try {
    let fakeTime = 1_000_000;
    const res = await handlePaymentReconcileWorkerPost(
      { maxExpiredOrders: 5, deadlineMs: 5_000 },
      {
        authorizationHeader: `Bearer ${TEST_SECRET}`,
        getAdminClient: () => client,
        getRazorpayClient: () => createMockGateway(),
        env: { PAYMENT_RECONCILIATION_CRON_SECRET: TEST_SECRET },
        now: new Date('2026-12-27T00:00:00.000Z'),
        nowMsFn: () => {
          fakeTime += 4_000; // exceed deadline on second phase
          return fakeTime;
        },
      }
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.stoppedEarlyByDeadline, true);
  } finally {
    console.info = origInfo;
  }

  const combinedLog = logs.join('\n');
  assert.equal(combinedLog.includes(TEST_SECRET), false);
  assert.equal(combinedLog.includes('secret-customer@example.com'), false);
  assert.equal(combinedLog.includes('9876543210'), false);
  assert.ok(combinedLog.includes('[PaymentReconciliationWorker]'));
  assert.ok(typeof reconcilePendingGatewayAttempts === 'function');
  assert.ok(typeof reconcilePendingRefunds === 'function');
  assert.ok(typeof reconcileAmbiguousRefundWebhooks === 'function');
});

test('all admin and customer unpaid cancellation paths block missing, ambiguous, throwing, or paid gateway states', async () => {
  const { client, state } = createReconciliationHarness();

  const ORD_GW = '70000000-0000-4000-8000-000000000001';
  state.orders.push({
    id: ORD_GW,
    order_number: 'RWB-CAN-GUARD',
    user_id: USER_ID,
    guest_session_hash: null,
    customer_name: 'Buyer',
    customer_email: 'buyer@example.com',
    customer_phone: '9876543210',
    shipping_address: '10 Main Road Chennai',
    shipping_city: 'Chennai',
    shipping_state: 'Tamil Nadu',
    shipping_zip_code: '600001',
    subtotal: 500,
    shipping_cost: 0,
    discount_amount: 0,
    total_amount: 500,
    amount_paise: 50000,
    payment_method: 'razorpay',
    payment_status: 'pending',
    status: 'New',
    reservation_status: 'active',
    active_razorpay_order_id: null,
    gateway_order_state: 'ambiguous',
    created_at: '2026-12-27T00:00:00.000Z',
  });
  state.attempts.push({
    id: 'att-guard-1',
    order_id: ORD_GW,
    receipt: 'RWB-CAN-GUARD',
    razorpay_order_id: null,
    amount_paise: 50000,
    status: 'ambiguous',
  });

  // 1. Missing Razorpay client refuses both Admin cancel-unpaid, Admin PATCH Cancelled, and Shared helper!
  const adminMissingClient = await handleAdminUnpaidCancelPost(
    ORD_GW,
    { reason: 'Admin try' },
    {
      verifyAdmin: async () => ({ status: 'authorized', userId: ADMIN_ID }),
      getAdminClient: () => client,
    }
  );
  assert.equal(adminMissingClient.status, 409);
  assert.equal(adminMissingClient.body.code, 'GATEWAY_VERIFICATION_UNAVAILABLE');

  await assert.rejects(
    () =>
      updateAdminOrderStatus(
        client,
        ORD_GW,
        { status: 'Cancelled' },
        { actorAdminId: ADMIN_ID, razorpayClient: null }
      ),
    (err: unknown) =>
      err instanceof Error && err.message.includes('Razorpay credentials are unavailable')
  );

  // 2. Gateway lookup timeout/error refuses both Admin & Customer cancellation (NEVER assumes unpaid!)
  const throwingGateway = createMockGateway({
    async fetchOrdersByReceipt() {
      throw new RazorpayApiError({ message: 'Gateway timeout', kind: 'timeout' });
    },
  });

  const adminThrowRes = await handleAdminUnpaidCancelPost(
    ORD_GW,
    { reason: 'Admin try during timeout' },
    {
      verifyAdmin: async () => ({ status: 'authorized', userId: ADMIN_ID }),
      getAdminClient: () => client,
      getRazorpayClient: () => throwingGateway,
    }
  );
  assert.equal(adminThrowRes.status, 503);
  assert.equal(adminThrowRes.body.code, 'GATEWAY_VERIFICATION_UNAVAILABLE');

  // 3. Gateway receipt check finds captured payment -> blocks both customer and admin cancellation!
  const paidGateway = createMockGateway({
    async fetchOrdersByReceipt(receipt) {
      return [{ id: 'order_HiddenPaid01', amount: 50000, currency: 'INR', receipt, status: 'paid' }];
    },
    async fetchOrderPayments(id) {
      return [{ id: 'pay_HiddenPaid01', order_id: id, amount: 50000, currency: 'INR', status: 'captured', method: 'upi' }];
    },
  });

  const adminPaidBlock = await handleAdminUnpaidCancelPost(
    ORD_GW,
    { reason: 'Admin try' },
    {
      verifyAdmin: async () => ({ status: 'authorized', userId: ADMIN_ID }),
      getAdminClient: () => client,
      getRazorpayClient: () => paidGateway,
    }
  );
  assert.equal(adminPaidBlock.status, 409);
  assert.equal(adminPaidBlock.body.code, 'PAYMENT_ALREADY_EXISTS_AT_GATEWAY');

  await assert.rejects(
    () =>
      updateAdminOrderStatus(
        client,
        ORD_GW,
        { status: 'Cancelled' },
        { actorAdminId: ADMIN_ID, razorpayClient: paidGateway }
      ),
    /captured or authorized payment/
  );

  // Guest customer path also shares verifyOrderSafeToCancelAtGateway
  const guestCookie = createSignedGuestCookieValue(TEST_CHECKOUT_SECRET);
  const guestSession = guestCookie.guestSessionId;
  const guestReqId = '70000000-0000-4000-8000-000000000088';
  const guestDerivedOrderId = deriveOrderUuidFromHmac(
    TEST_CHECKOUT_SECRET,
    `guest:${guestSession}:${guestReqId}`
  );
  state.orders.push({
    ...state.orders[0],
    id: guestDerivedOrderId,
    order_number: 'RWB-GUEST-GUARD',
    user_id: null,
    guest_session_hash: crypto.createHash('sha256').update(guestSession).digest('hex'),
  });
  state.attempts.push({
    id: 'att-guest-guard',
    order_id: guestDerivedOrderId,
    receipt: 'RWB-GUEST-GUARD',
    razorpay_order_id: null,
    amount_paise: 50000,
    status: 'ambiguous',
  });
  const customerPaidBlock = await handleRazorpayUnpaidCancelPost(
    { requestId: guestReqId },
    {
      getAdminClient: () => client,
      getAuthenticatedUserId: async () => null,
      getRazorpayClient: () => paidGateway,
      rawGuestCookie: guestCookie.cookieValue,
      secretOverride: TEST_CHECKOUT_SECRET,
    }
  );
  assert.equal(customerPaidBlock.status, 409);
  assert.equal(customerPaidBlock.body.code, 'PAYMENT_ALREADY_EXISTS_AT_GATEWAY');

  const sharedSafeCheck = await verifyOrderSafeToCancelAtGateway({
    adminClient: client,
    orderId: ORD_GW,
    orderNumber: 'RWB-CAN-GUARD',
    paymentStatus: 'pending',
    gatewayOrderState: 'ambiguous',
    razorpayClient: paidGateway,
  });
  assert.equal(sharedSafeCheck.ok, false);
});

test('dashboard payment accounting preserves historical gross primary captures and separates duplicate captures & refunds', () => {
  const breakdown = computeDashboardPaymentBreakdown(
    [
      // Partial refund -> gross ₹600 retained, net ₹450
      { payment_status: 'partially_refunded', status: 'Accepted', captured_amount_paise: 60000, refunded_amount_paise: 15000, requires_manual_review: false },
      // Full refund & cancelled -> gross ₹400 retained, refund ₹400 subtracted once -> net ₹0
      { payment_status: 'refunded', status: 'Cancelled', captured_amount_paise: 40000, refunded_amount_paise: 40000, requires_manual_review: false },
      // Paid order -> gross ₹500, refund ₹0 -> net ₹500
      { payment_status: 'paid', status: 'Delivered', captured_amount_paise: 50000, refunded_amount_paise: 0, requires_manual_review: false },
    ],
    [
      // Duplicate excess capture ₹500 of which ₹200 already refunded -> gross dup ₹500, refunded dup ₹200, remaining ₹300
      { captured_amount_paise: 50000, refunded_amount_paise: 20000, status: 'partially_refunded', is_primary_settlement: false },
    ]
  );

  assert.equal(breakdown.grossCapturedPayments, 1500);
  assert.equal(breakdown.processedRefundsTotal, 550);
  assert.equal(breakdown.netCapturedRevenue, 950);
  assert.equal(breakdown.duplicateCaptureCount, 1);
  assert.equal(breakdown.duplicateCaptureGrossAmount, 500);
  assert.equal(breakdown.duplicateCaptureRefundedAmount, 200);
  assert.equal(breakdown.duplicateCaptureAmount, 300);
});

test('live production environment strictly rejects Test-mode Razorpay credentials across gates, client factory, and checkout init', async () => {
  // Environment classification checks
  assert.equal(isLiveProductionEnvironment({ VERCEL_ENV: 'production' }), true);
  assert.equal(
    isLiveProductionEnvironment({ VERCEL_ENV: 'production', PAYMENT_ENVIRONMENT: 'staging' }),
    true
  );
  assert.equal(isLiveProductionEnvironment({ VERCEL_ENV: 'preview', NODE_ENV: 'production' }), false);
  assert.equal(
    isLiveProductionEnvironment({
      NODE_ENV: 'production',
      NEXT_PUBLIC_SITE_URL: 'https://rainbowenterprises.example.com',
    }),
    true
  );
  assert.equal(
    isLiveProductionEnvironment({
      NODE_ENV: 'production',
      PAYMENT_ENVIRONMENT: 'staging',
      NEXT_PUBLIC_SITE_URL: 'https://staging.example.com',
    }),
    false
  );

  // Test-mode keys MUST pass on preview/staging, and MUST fail closed on Vercel Production
  const stagingEnv = {
    VERCEL_ENV: 'preview',
    RAZORPAY_KEY_ID: 'rzp_test_StagingKey01',
    RAZORPAY_KEY_SECRET: 'rzp_secret_StagingKey01',
  };
  assert.equal(hasRazorpayCredentialsConfigured(stagingEnv), true);
  assert.equal(getRazorpayCredentials(stagingEnv).keyId, 'rzp_test_StagingKey01');

  const prodWithTestKeyEnv = {
    VERCEL_ENV: 'production',
    ONLINE_PAYMENTS_ENABLED: 'true',
    RAZORPAY_KEY_ID: 'rzp_test_LeakKey01',
    RAZORPAY_KEY_SECRET: 'rzp_secret_LeakKey01',
  };
  assert.equal(hasRazorpayCredentialsConfigured(prodWithTestKeyEnv), false);
  assert.throws(
    () => getRazorpayCredentials(prodWithTestKeyEnv),
    /RAZORPAY_TEST_CREDENTIALS_BLOCKED_IN_PRODUCTION/
  );
  assert.throws(
    () =>
      createRazorpayClient({
        keyId: 'rzp_test_LeakKey01',
        keySecret: 'rzp_secret_LeakKey01',
        env: prodWithTestKeyEnv,
      }),
    /RAZORPAY_TEST_CREDENTIALS_BLOCKED_IN_PRODUCTION/
  );

  // Live keys MUST pass on Vercel Production
  const prodWithLiveKeyEnv = {
    VERCEL_ENV: 'production',
    RAZORPAY_KEY_ID: 'rzp_live_ProdKey0001',
    RAZORPAY_KEY_SECRET: 'rzp_secret_LiveProdKey01',
  };
  assert.equal(hasRazorpayCredentialsConfigured(prodWithLiveKeyEnv), true);
  assert.equal(getRazorpayCredentials(prodWithLiveKeyEnv).keyId, 'rzp_live_ProdKey0001');

  // Checkout init fails closed (503) BEFORE touching DB if Test-mode key exists in production
  const initRes = await handleRazorpayOrderInitPost(
    {
      requestId: '88888888-8888-4888-8888-888888888881',
      paymentMethod: 'razorpay',
      fullName: 'Prod Buyer',
      email: 'prod@example.com',
      phone: '9876543210',
      address: '10 Anna Salai Chennai',
      city: 'Chennai',
      state: 'Tamil Nadu',
      zipCode: '600002',
      items: [{ productId: 'd0000000-0000-0000-0000-000000000014', quantity: 1 }],
    },
    {
      getAdminClient: () => {
        throw new Error('DB must not be touched when Test keys are blocked in production');
      },
      getAuthenticatedUserId: async () => USER_ID,
      getRazorpayClient: () =>
        createRazorpayClient({
          keyId: 'rzp_test_LeakKey01',
          keySecret: 'rzp_secret_LeakKey01',
          env: prodWithTestKeyEnv,
        }),
      env: prodWithTestKeyEnv,
      secretOverride: TEST_CHECKOUT_SECRET,
    }
  );
  assert.equal(initRes.status, 503);
  assert.equal(initRes.body.code, 'RAZORPAY_TEST_CREDENTIALS_BLOCKED_IN_PRODUCTION');
});

test('bounded reconciliation batches never release gateway-linked reservations omitted by batch cap, timeout, or deadline', async () => {
  const { client, state } = createReconciliationHarness();

  const ORD_UNCLAIMED = '90000000-0000-4000-8000-000000000001';
  const ORD_GW_VERIFIED_UNPAID = '90000000-0000-4000-8000-000000000002';
  const ORD_GW_TIMEOUT = '90000000-0000-4000-8000-000000000003';
  const ORD_GW_BEYOND_CAP = '90000000-0000-4000-8000-000000000004';

  state.orders.push(
    {
      id: ORD_UNCLAIMED,
      order_number: 'RWB-EXP-UNC-1',
      payment_status: 'pending',
      status: 'New',
      reservation_status: 'active',
      reservation_expires_at: '2026-12-26T00:00:00.000Z',
      active_razorpay_order_id: null,
      gateway_order_state: 'unclaimed',
      amount_paise: 30000,
    },
    {
      id: ORD_GW_VERIFIED_UNPAID,
      order_number: 'RWB-EXP-GW-2',
      payment_status: 'pending',
      status: 'New',
      reservation_status: 'active',
      reservation_expires_at: '2026-12-26T00:01:00.000Z',
      active_razorpay_order_id: 'order_VerifiedUnpaid02',
      gateway_order_state: 'created',
      amount_paise: 35000,
    },
    {
      id: ORD_GW_TIMEOUT,
      order_number: 'RWB-EXP-GW-3',
      payment_status: 'pending',
      status: 'New',
      reservation_status: 'active',
      reservation_expires_at: '2026-12-26T00:02:00.000Z',
      active_razorpay_order_id: 'order_TimeoutLookup03',
      gateway_order_state: 'created',
      amount_paise: 40000,
    },
    {
      id: ORD_GW_BEYOND_CAP,
      order_number: 'RWB-EXP-GW-4',
      payment_status: 'pending',
      status: 'New',
      reservation_status: 'active',
      reservation_expires_at: '2026-12-26T00:03:00.000Z',
      active_razorpay_order_id: 'order_BeyondCap04',
      gateway_order_state: 'created',
      amount_paise: 45000,
    }
  );

  state.attempts.push(
    { id: 'att-g2', order_id: ORD_GW_VERIFIED_UNPAID, receipt: 'RWB-EXP-GW-2', razorpay_order_id: 'order_VerifiedUnpaid02', amount_paise: 35000, status: 'created', is_active: true },
    { id: 'att-g3', order_id: ORD_GW_TIMEOUT, receipt: 'RWB-EXP-GW-3', razorpay_order_id: 'order_TimeoutLookup03', amount_paise: 40000, status: 'created', is_active: true },
    { id: 'att-g4', order_id: ORD_GW_BEYOND_CAP, receipt: 'RWB-EXP-GW-4', razorpay_order_id: 'order_BeyondCap04', amount_paise: 45000, status: 'created', is_active: true }
  );

  const gateway = createMockGateway({
    async fetchOrderPayments(rzpOrdId) {
      if (rzpOrdId === 'order_VerifiedUnpaid02') {
        return []; // Checked cleanly: confirmed zero payments
      }
      if (rzpOrdId === 'order_TimeoutLookup03') {
        throw new RazorpayApiError({ message: 'Gateway read timeout', kind: 'timeout' });
      }
      throw new Error(`Unexpected check on beyond-cap order ${rzpOrdId}`);
    },
  });

  // maxReconcileOrders: 2 checks ORD_GW_VERIFIED_UNPAID (ok/unpaid) & ORD_GW_TIMEOUT (timeout),
  // leaving ORD_GW_BEYOND_CAP untouched by reconciliation!
  const workerRes = await handlePaymentReconcileWorkerPost(
    { maxReconcileOrders: 2, maxExpiredOrders: 10 },
    {
      authorizationHeader: `Bearer ${TEST_SECRET}`,
      getAdminClient: () => client,
      getRazorpayClient: () => gateway,
      env: { PAYMENT_RECONCILIATION_CRON_SECRET: TEST_SECRET },
      now: new Date('2026-12-27T00:00:00.000Z'),
    }
  );
  assert.equal(workerRes.status, 200);

  const cleanup = workerRes.body.expiredCleanup as {
    releasedOrders: number;
    skippedUnverifiedGatewayOrders: number;
  };
  // Only ORD_UNCLAIMED and ORD_GW_VERIFIED_UNPAID were released; timeout + beyond-cap skipped cleanly!
  assert.equal(cleanup.releasedOrders, 2);
  assert.equal(cleanup.skippedUnverifiedGatewayOrders, 2);
  assert.equal(state.orders[0].reservation_status, 'expired');
  assert.equal(state.orders[1].reservation_status, 'expired');
  assert.equal(state.orders[2].reservation_status, 'active'); // timeout order protected!
  assert.equal(state.orders[3].reservation_status, 'active'); // beyond-cap order protected!

  // Direct call to runExpiredReservationCleanup without verified list ALSO refuses gateway-linked orders,
  // and deadline interruption stops cleanly before releasing unverified items.
  let tick = 100_000;
  const deadlineCleanup = await runExpiredReservationCleanup({
    getAdminClient: () => client,
    maxOrders: 10,
    now: new Date('2026-12-27T00:00:00.000Z'),
    deadlineAtMs: 105_000,
    nowMsFn: () => {
      tick += 6_000;
      return tick;
    },
  });
  assert.equal(deadlineCleanup.stoppedEarlyByDeadline, true);
  assert.equal(deadlineCleanup.releasedOrders, 0);
  assert.equal(state.orders[2].reservation_status, 'active');
  assert.equal(state.orders[3].reservation_status, 'active');
});
