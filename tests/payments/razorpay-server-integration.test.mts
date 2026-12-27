import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  COD_ORDERS_ENABLED,
  createSignedGuestCookieValue,
  deriveOrderUuidFromHmac,
  verifyOrderConfirmationToken,
} from '@/lib/checkout/orders';
import {
  RAZORPAY_CHECKOUT_SCRIPT_URL,
  loadRazorpayCheckoutScript,
} from '@/lib/payments/razorpay-browser';
import {
  RazorpayApiError,
  createRazorpayClient,
  getRazorpayCredentials,
  getRazorpayWebhookSecret,
  hasRazorpayCredentialsConfigured,
  hasRazorpayWebhookSecretConfigured,
  isOnlinePaymentsEnabled,
  verifyRazorpayCheckoutSignature,
  verifyRazorpayWebhookSignature,
  type RazorpayClient,
  type RazorpayOrderEntity,
  type RazorpayPaymentEntity,
  type RazorpayRefundEntity,
} from '@/lib/payments/razorpay-client';
import {
  deriveGuestSessionBindingHash,
  handleRazorpayOrderInitPost,
  handleRazorpayPaymentStatusPost,
  handleRazorpayUnpaidCancelPost,
  handleRazorpayVerifyPaymentPost,
  validateRazorpayCreateOrderPayload,
  validateRazorpayVerifyPayload,
} from '@/lib/payments/razorpay-service';
import { handleRazorpayWebhookPost } from '@/lib/payments/razorpay-webhooks';
import {
  executeRazorpayRefund,
  handlePaymentReconcileWorkerPost,
  reconcileAmbiguousRefundWebhooks,
  reconcilePendingGatewayAttempts,
  runExpiredReservationCleanup,
  verifyWorkerAuthorization,
} from '@/lib/payments/reconciliation';

const TEST_CHECKOUT_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_RZP_KEY_ID = 'rzp_test_RainbowKey1234';
const TEST_RZP_KEY_SECRET = 'rzp_secret_RainbowTestSecret567890';
const TEST_RZP_WEBHOOK_SECRET = 'whsec_RainbowTestWebhookSecret123456';
const TEST_WORKER_SECRET = 'worker_secret_abcdef0123456789abcdef0123456789';

const USER_A = '55555555-5555-4555-8555-555555555555';
const USER_B = '66666666-6666-4666-8666-666666666666';
const ADMIN_ID = '99999999-9999-4999-8999-999999999999';
const SKU_GINGELLY = 'd0000000-0000-0000-0000-000000000014';

function signCheckoutCallback(orderId: string, paymentId: string, secret = TEST_RZP_KEY_SECRET): string {
  return crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');
}

function signWebhookBody(rawBody: string, secret = TEST_RZP_WEBHOOK_SECRET): string {
  return crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

function validCheckoutPayload(overrides: Record<string, unknown> = {}) {
  return {
    requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    paymentMethod: 'razorpay',
    fullName: 'Aarav Kumar',
    email: 'aarav@example.com',
    phone: '9876543210',
    address: '12 Organic Farm Road',
    city: 'Chennai',
    state: 'Tamil Nadu',
    zipCode: '600033',
    couponCode: 'RAINBOW10',
    items: [{ productId: SKU_GINGELLY, quantity: 2 }],
    ...overrides,
  };
}

interface MockOrderRow {
  id: string;
  order_number: string;
  user_id: string | null;
  guest_session_hash: string | null;
  amount_paise: number;
  currency: string;
  subtotal: number;
  shipping_cost: number;
  discount_amount: number;
  coupon_code: string | null;
  total_amount: number;
  payment_method: string;
  payment_status: string;
  status: string;
  reservation_status: string;
  reservation_expires_at: string;
  active_razorpay_order_id: string | null;
  gateway_order_state: string;
  created_at: string;
}

interface MockAttemptRow {
  id: string;
  order_id: string;
  attempt_number: number;
  receipt: string;
  razorpay_order_id: string | null;
  amount_paise: number;
  currency: string;
  status: string;
  is_active: boolean;
  fencing_token: number;
  lease_token: string;
  lease_expires_at: string | null;
  last_reconciled_at: string | null;
  created_at: string;
}

function createMockSupabaseHarness() {
  const orders: MockOrderRow[] = [];
  const orderItems: Array<Record<string, unknown>> = [];
  const attempts: MockAttemptRow[] = [];
  const webhooks: Array<Record<string, unknown>> = [];
  const refunds: Array<Record<string, unknown>> = [];
  const rpcLog: Array<{ fn: string; params: Record<string, unknown> }> = [];
  const releaseFailures = new Set<string>();
  let seq = 1;

  const client = {
    from(table: string) {
      const filters: Array<[string, unknown]> = [];
      let inFilter: { col: string; vals: unknown[] } | null = null;
      let notNullCol: string | null = null;
      let lteFilter: { col: string; val: unknown } | null = null;
      let rowLimit: number | null = null;

      const query: Record<string, unknown> = {
        select() {
          return query;
        },
        eq(col: string, val: unknown) {
          filters.push([col, val]);
          return query;
        },
        in(col: string, vals: unknown[]) {
          inFilter = { col, vals };
          return query;
        },
        not(col: string, op: string, val: unknown) {
          if (op === 'is' && val === null) {
            notNullCol = col;
          }
          return query;
        },
        lte(col: string, val: unknown) {
          lteFilter = { col, val };
          return query;
        },
        order() {
          return query;
        },
        limit(n: number) {
          rowLimit = n;
          return query;
        },
        async maybeSingle() {
          const rows = getFilteredRows();
          return { data: rows[0] ?? null, error: null };
        },
        then(onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
          return Promise.resolve({ data: getFilteredRows(), error: null }).then(onFulfilled, onRejected);
        },
      };

      function getFilteredRows(): Array<Record<string, unknown>> {
        const src: Array<Record<string, unknown>> =
          table === 'orders'
            ? (orders as unknown as Array<Record<string, unknown>>)
            : table === 'order_items'
              ? orderItems
              : table === 'razorpay_order_attempts'
                ? (attempts as unknown as Array<Record<string, unknown>>)
                : table === 'payment_webhook_events'
                  ? webhooks
                  : table === 'payment_refunds'
                    ? refunds
                    : [];

        let result = src.filter((row) =>
          filters.every(([c, v]) => row[c] === v)
        );
        if (inFilter) {
          result = result.filter((row) => inFilter!.vals.includes(row[inFilter!.col]));
        }
        if (notNullCol) {
          result = result.filter((row) => row[notNullCol!] !== null && row[notNullCol!] !== undefined);
        }
        if (lteFilter) {
          result = result.filter((row) => String(row[lteFilter!.col] ?? '') <= String(lteFilter!.val));
        }
        if (rowLimit !== null) {
          result = result.slice(0, rowLimit);
        }
        return result;
      }

      return query;
    },

    async rpc(fnName: string, params: Record<string, unknown>) {
      rpcLog.push({ fn: fnName, params });

      if (fnName === 'create_pending_razorpay_order_atomic') {
        const orderId = String(params.p_order_id);
        const existing = orders.find((o) => o.id === orderId);
        if (existing) {
          const items = orderItems.filter((i) => i.order_id === orderId);
          return {
            data: {
              deduplicated: true,
              alreadyPaid: existing.payment_status === 'paid',
              order: existing,
              items,
            },
            error: null,
          };
        }

        const newOrder: MockOrderRow = {
          id: orderId,
          order_number: String(params.p_order_number),
          user_id: (params.p_user_id as string | null) ?? null,
          guest_session_hash: (params.p_guest_session_hash as string | null) ?? null,
          amount_paise: 45000, // Server-authoritative 2 x 250 = 500 - 10% = 450 INR
          currency: 'INR',
          subtotal: 500,
          shipping_cost: 0,
          discount_amount: 50,
          coupon_code: params.p_coupon_code ? String(params.p_coupon_code) : null,
          total_amount: 450,
          payment_method: 'razorpay',
          payment_status: 'pending',
          status: 'New',
          reservation_status: 'active',
          reservation_expires_at: new Date(Date.now() + 900_000).toISOString(),
          active_razorpay_order_id: null,
          gateway_order_state: 'unclaimed',
          created_at: new Date().toISOString(),
        };
        orders.push(newOrder);
        const itemRow = {
          id: `item-${seq++}`,
          order_id: orderId,
          product_id: SKU_GINGELLY,
          product_name: 'Gingelly Oil',
          product_price: 250,
          quantity: 2,
          weight: '250ml',
        };
        orderItems.push(itemRow);

        return {
          data: {
            deduplicated: false,
            alreadyPaid: false,
            order: newOrder,
            items: [itemRow],
          },
          error: null,
        };
      }

      if (fnName === 'claim_razorpay_order_lease_atomic') {
        const orderId = String(params.p_order_id);
        const order = orders.find((o) => o.id === orderId);
        if (!order) return { data: null, error: { message: 'ORDER_NOT_FOUND: Missing order.' } };
        if (order.payment_status === 'paid') {
          return { data: { action: 'ALREADY_PAID', orderId }, error: null };
        }

        const activeCreated = attempts.find(
          (a) => a.order_id === orderId && a.status === 'created' && a.is_active && a.razorpay_order_id
        );
        if (activeCreated) {
          return {
            data: {
              action: 'REUSE_CREATED',
              attemptId: activeCreated.id,
              razorpayOrderId: activeCreated.razorpay_order_id,
              receipt: activeCreated.receipt,
              amountPaise: activeCreated.amount_paise,
              currency: 'INR',
              reservationExpiresAt: order.reservation_expires_at,
            },
            error: null,
          };
        }

        const inflight = attempts.find(
          (a) => a.order_id === orderId && (a.status === 'creating' || a.status === 'reconciling')
        );
        if (inflight) {
          if (inflight.lease_expires_at && inflight.lease_expires_at > new Date().toISOString()) {
            return { data: { action: 'IN_FLIGHT', retryAfterSeconds: 5 }, error: null };
          }
          inflight.status = 'reconciling';
          inflight.fencing_token += 1;
          inflight.lease_token = crypto.randomUUID();
          inflight.lease_expires_at = new Date(Date.now() + 25_000).toISOString();
          return {
            data: {
              action: 'RECONCILE_AT_GATEWAY',
              attemptId: inflight.id,
              fencingToken: inflight.fencing_token,
              leaseToken: inflight.lease_token,
              receipt: inflight.receipt,
              amountPaise: inflight.amount_paise,
              currency: 'INR',
            },
            error: null,
          };
        }

        const ambig = attempts.find(
          (a) => a.order_id === orderId && (a.status === 'ambiguous' || a.status === 'reconciled_absent')
        );
        if (ambig) {
          if (ambig.status === 'reconciled_absent' && ambig.last_reconciled_at) {
            return {
              data: { action: 'RECONCILE_COOLDOWN', attemptId: ambig.id, retryAfterSeconds: 15 },
              error: null,
            };
          }
          ambig.status = 'reconciling';
          ambig.fencing_token += 1;
          ambig.lease_token = crypto.randomUUID();
          ambig.lease_expires_at = new Date(Date.now() + 25_000).toISOString();
          ambig.last_reconciled_at = new Date().toISOString();
          return {
            data: {
              action: 'RECONCILE_AT_GATEWAY',
              attemptId: ambig.id,
              fencingToken: ambig.fencing_token,
              leaseToken: ambig.lease_token,
              receipt: ambig.receipt,
              amountPaise: ambig.amount_paise,
              currency: 'INR',
            },
            error: null,
          };
        }

        const attempt: MockAttemptRow = {
          id: `att-${seq++}`,
          order_id: orderId,
          attempt_number: 1,
          receipt: order.order_number,
          razorpay_order_id: null,
          amount_paise: order.amount_paise,
          currency: 'INR',
          status: 'creating',
          is_active: true,
          fencing_token: 1,
          lease_token: crypto.randomUUID(),
          lease_expires_at: new Date(Date.now() + 25_000).toISOString(),
          last_reconciled_at: null,
          created_at: new Date().toISOString(),
        };
        attempts.push(attempt);
        order.gateway_order_state = 'creating';
        return {
          data: {
            action: 'CREATE_AT_GATEWAY',
            attemptId: attempt.id,
            fencingToken: attempt.fencing_token,
            leaseToken: attempt.lease_token,
            receipt: attempt.receipt,
            amountPaise: attempt.amount_paise,
            currency: 'INR',
          },
          error: null,
        };
      }

      if (fnName === 'complete_razorpay_order_lease_atomic') {
        const attempt = attempts.find((a) => a.id === params.p_attempt_id);
        const order = orders.find((o) => o.id === params.p_order_id);
        if (!attempt || !order) return { data: null, error: { message: 'LEASE_NOT_FOUND: Missing' } };
        if (attempt.fencing_token !== params.p_fencing_token || attempt.lease_token !== params.p_lease_token) {
          return { data: null, error: { message: 'LEASE_CONFLICT: Stale fencing token.' } };
        }
        attempt.status = String(params.p_outcome);
        attempt.lease_expires_at = null;
        if (params.p_outcome === 'created') {
          attempt.razorpay_order_id = String(params.p_razorpay_order_id);
          order.active_razorpay_order_id = attempt.razorpay_order_id;
          order.gateway_order_state = 'created';
        } else if (params.p_outcome === 'reconciled_absent') {
          attempt.last_reconciled_at = new Date().toISOString();
          order.gateway_order_state = 'ambiguous';
        } else if (params.p_outcome === 'ambiguous') {
          order.gateway_order_state = 'ambiguous';
        }
        return { data: { status: attempt.status, receipt: attempt.receipt }, error: null };
      }

      if (fnName === 'finalize_razorpay_payment_atomic') {
        const whId = params.p_webhook_event_id ? String(params.p_webhook_event_id) : null;
        const sha = params.p_payload_sha256 ? String(params.p_payload_sha256) : null;
        if (whId) {
          const prev = webhooks.find((w) => w.event_id === whId);
          if (prev) {
            if (prev.payload_sha256 !== sha) {
              return { data: null, error: { message: 'WEBHOOK_PAYLOAD_CONFLICT: Mismatch hash.' } };
            }
            if (prev.processing_status === 'processed') {
              return { data: { deduplicated: true, outcome: 'WEBHOOK_EVENT_ALREADY_PROCESSED' }, error: null };
            }
          } else {
            webhooks.push({
              event_id: whId,
              event_type: params.p_webhook_event_type,
              payload_sha256: sha,
              processing_status: 'processed',
            });
          }
        }

        const rzpOrdId = String(params.p_razorpay_order_id);
        const order = orders.find((o) => o.active_razorpay_order_id === rzpOrdId || o.id === params.p_order_id);
        if (!order) {
          return { data: { deduplicated: false, outcome: 'UNMATCHED_GATEWAY_ORDER' }, error: null };
        }
        if (params.p_amount_paise !== order.amount_paise && params.p_gateway_status === 'captured') {
          return { data: null, error: { message: 'PAYMENT_AMOUNT_MISMATCH: Mismatch.' } };
        }
        if (params.p_gateway_status === 'captured') {
          if (order.payment_status === 'paid') {
            return { data: { deduplicated: true, outcome: 'ALREADY_CAPTURED' }, error: null };
          }
          order.payment_status = 'paid';
          order.reservation_status = 'consumed';
          return { data: { deduplicated: false, outcome: 'CAPTURED', orderId: order.id }, error: null };
        }
        if (params.p_gateway_status === 'authorized') {
          return { data: { deduplicated: false, outcome: 'AUTHORIZED_AWAITING_CAPTURE' }, error: null };
        }
        return { data: { deduplicated: false, outcome: 'FAILED_ATTEMPT_RECORDED' }, error: null };
      }

      if (fnName === 'release_expired_razorpay_reservations_atomic') {
        const ordId = params.p_order_id ? String(params.p_order_id) : '';
        if (releaseFailures.has(ordId)) {
          return { data: null, error: { message: 'LOCK_CONTENTION_SIMULATED' } };
        }
        const order = orders.find((o) => o.id === ordId && o.reservation_status === 'active');
        if (!order) {
          return { data: { releasedCount: 0 }, error: null };
        }
        order.reservation_status = 'expired';
        order.status = 'Cancelled';
        order.payment_status = 'failed';
        return { data: { releasedCount: 1 }, error: null };
      }

      if (fnName === 'cancel_unpaid_razorpay_order_atomic') {
        const ordId = String(params.p_order_id);
        const order = orders.find((o) => o.id === ordId);
        if (!order) {
          return { data: null, error: { message: 'ORDER_NOT_FOUND: Missing' } };
        }
        if (order.payment_status !== 'pending') {
          return { data: null, error: { message: 'ORDER_ALREADY_PAID: Paid' } };
        }
        order.status = 'Cancelled';
        order.payment_status = 'failed';
        order.reservation_status = 'released';
        return { data: { cancelled: true, orderId: order.id }, error: null };
      }

      if (fnName === 'claim_razorpay_refund_atomic') {
        const existing = refunds.find((r) => r.idempotency_key === params.p_idempotency_key);
        if (existing) {
          if (existing.status === 'processed') {
            return { data: { action: 'ALREADY_PROCESSED', refundId: existing.id, razorpayRefundId: existing.razorpay_refund_id }, error: null };
          }
          existing.fencing_token = Number(existing.fencing_token) + 1;
          existing.lease_token = crypto.randomUUID();
          existing.status = 'reconciling';
          return {
            data: {
              action: 'RECONCILE_AT_GATEWAY',
              refundId: existing.id,
              fencingToken: existing.fencing_token,
              leaseToken: existing.lease_token,
              razorpayPaymentId: existing.razorpay_payment_id,
              razorpayRefundId: existing.razorpay_refund_id,
              amountPaise: existing.requested_amount_paise,
            },
            error: null,
          };
        }
        const refRow = {
          id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
          order_id: params.p_order_id,
          idempotency_key: params.p_idempotency_key,
          razorpay_payment_id: 'pay_MOCKCAPTURE1',
          razorpay_refund_id: null,
          requested_amount_paise: params.p_refund_amount_paise,
          fencing_token: 1,
          lease_token: crypto.randomUUID(),
          status: 'submitting',
        };
        refunds.push(refRow);
        return {
          data: {
            action: 'CALL_GATEWAY_REFUND',
            refundId: refRow.id,
            fencingToken: refRow.fencing_token,
            leaseToken: refRow.lease_token,
            razorpayPaymentId: refRow.razorpay_payment_id,
            amountPaise: refRow.requested_amount_paise,
          },
          error: null,
        };
      }

      if (fnName === 'reconcile_razorpay_refund_atomic') {
        const refRow = refunds.find(
          (r) => r.id === params.p_refund_id || r.idempotency_key === params.p_idempotency_key
        );
        if (!refRow) {
          if (params.p_webhook_event_id) {
            webhooks.push({
              event_id: params.p_webhook_event_id,
              event_type: params.p_webhook_event_type,
              razorpay_refund_id: params.p_razorpay_refund_id,
              payload_sha256: params.p_payload_sha256,
              processing_status: 'ambiguous_reconciliation',
            });
            return { data: { deduplicated: false, outcome: 'AMBIGUOUS_REFUND_RECONCILIATION_REQUIRED' }, error: null };
          }
          return { data: null, error: { message: 'REFUND_NOT_FOUND' } };
        }
        refRow.status = params.p_outcome;
        if (params.p_razorpay_refund_id) {
          refRow.razorpay_refund_id = params.p_razorpay_refund_id;
        }
        return {
          data: {
            deduplicated: false,
            refundId: refRow.id,
            refundStatus: refRow.status,
            transactionStatus: refRow.status === 'processed' ? 'refunded' : 'captured',
          },
          error: null,
        };
      }

      throw new Error(`Unexpected RPC call: ${fnName}`);
    },
  } as unknown as SupabaseClient;

  return { client, orders, attempts, webhooks, refunds, rpcLog, releaseFailures };
}

function createFakeGateway(overrides: Partial<RazorpayClient> = {}): RazorpayClient & { calls: string[] } {
  const calls: string[] = [];
  return {
    keyId: TEST_RZP_KEY_ID,
    calls,
    async createOrder(input) {
      calls.push(`POST /orders:${input.receipt}:${input.amountPaise}`);
      return {
        id: 'order_TestOrder001',
        amount: input.amountPaise,
        currency: 'INR',
        receipt: input.receipt,
        status: 'created',
      };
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
        order_id: 'order_TestOrder001',
        method: 'upi',
      };
    },
    async createRefund(id, input) {
      calls.push(`POST /payments/${id}/refund:${input.amountPaise}`);
      return {
        id: 'rfnd_TestRefund01',
        amount: input.amountPaise,
        currency: 'INR',
        payment_id: id,
        status: 'processed',
        notes: input.notes ?? {},
      };
    },
    async fetchPaymentRefunds(id) {
      calls.push(`GET /payments/${id}/refunds`);
      return [];
    },
    async fetchRefund(id) {
      calls.push(`GET /refunds/${id}`);
      return {
        id,
        amount: 45000,
        currency: 'INR',
        payment_id: 'pay_TestPay00001',
        status: 'processed',
      };
    },
    ...overrides,
  };
}

test('fail-closed credential gates, environment flags, and timing-safe HMAC helpers', () => {
  assert.equal(COD_ORDERS_ENABLED, false);
  assert.equal(isOnlinePaymentsEnabled({}), false);
  assert.equal(isOnlinePaymentsEnabled({ ONLINE_PAYMENTS_ENABLED: 'false' }), false);
  assert.equal(isOnlinePaymentsEnabled({ ONLINE_PAYMENTS_ENABLED: 'true' }), true);

  assert.equal(hasRazorpayCredentialsConfigured({}), false);
  assert.equal(
    hasRazorpayCredentialsConfigured({ RAZORPAY_KEY_ID: 'your_key_id', RAZORPAY_KEY_SECRET: 'your_secret_123456' }),
    false
  );
  assert.throws(() => getRazorpayCredentials({}), /RAZORPAY_CREDENTIALS_MISSING/);
  assert.equal(hasRazorpayWebhookSecretConfigured({}), false);
  assert.throws(() => getRazorpayWebhookSecret({}), /RAZORPAY_WEBHOOK_SECRET_MISSING/);

  const validSig = signCheckoutCallback('order_Abc12345', 'pay_Xyz98765');
  assert.equal(
    verifyRazorpayCheckoutSignature({
      razorpayOrderId: 'order_Abc12345',
      razorpayPaymentId: 'pay_Xyz98765',
      razorpaySignature: validSig,
      keySecret: TEST_RZP_KEY_SECRET,
    }),
    true
  );
  assert.equal(
    verifyRazorpayCheckoutSignature({
      razorpayOrderId: 'order_Abc12345',
      razorpayPaymentId: 'pay_Xyz98765',
      razorpaySignature: '0'.repeat(64),
      keySecret: TEST_RZP_KEY_SECRET,
    }),
    false
  );

  const rawBody = '{"event":"payment.captured","payload":{"payment":{"entity":{"id":"pay_123456"}}}}';
  const whSig = signWebhookBody(rawBody);
  assert.equal(verifyRazorpayWebhookSignature({ rawBody, signatureHeader: whSig, webhookSecret: TEST_RZP_WEBHOOK_SECRET }), true);
  // Subtle formatting mutation invalidates raw-body signature
  const reformattedBody = JSON.stringify(JSON.parse(rawBody), null, 2);
  assert.equal(
    verifyRazorpayWebhookSignature({ rawBody: reformattedBody, signatureHeader: whSig, webhookSecret: TEST_RZP_WEBHOOK_SECRET }),
    false
  );
});

test('Razorpay HTTP client maps Basic Auth, timeouts, and 4xx/5xx error kinds accurately', async () => {
  let capturedAuth = '';
  const client = createRazorpayClient({
    keyId: TEST_RZP_KEY_ID,
    keySecret: TEST_RZP_KEY_SECRET,
    timeoutMs: 25,
    fetchImpl: async (url, init) => {
      capturedAuth = String((init?.headers as Record<string, string>)?.Authorization || '');
      if (String(url).includes('/orders?receipt=')) {
        return new Response(JSON.stringify({ items: [{ id: 'order_RecFound1', amount: 45000, currency: 'INR', receipt: 'RWB-1', status: 'created' }] }), { status: 200 });
      }
      if (String(url).includes('/orders') && init?.method === 'POST') {
        return new Response(JSON.stringify({ error: { code: 'BAD_REQUEST_ERROR', description: 'Invalid receipt' } }), { status: 400 });
      }
      // Simulate abort timeout for /payments/
      return new Promise((_, reject) => {
        const err = new Error('The operation was aborted');
        err.name = 'AbortError';
        setTimeout(() => reject(err), 5);
      });
    },
  });

  const rec = await client.fetchOrdersByReceipt('RWB-1');
  assert.equal(rec.length, 1);
  assert.ok(capturedAuth.startsWith('Basic '));

  await assert.rejects(
    () => client.createOrder({ amountPaise: 45000, receipt: 'RWB-1' }),
    (err: unknown) =>
      err instanceof RazorpayApiError &&
      err.kind === 'gateway_client_rejected' &&
      err.isDefinitiveRejection === true
  );

  await assert.rejects(
    () => client.fetchPayment('pay_Timeout001'),
    (err: unknown) =>
      err instanceof RazorpayApiError &&
      err.kind === 'timeout' &&
      err.isDefinitiveRejection === false
  );
});

test('payment order init rejects disabled payments, COD, missing credentials, and missing guest cookies BEFORE DB mutation', async () => {
  const db = createMockSupabaseHarness();
  const gateway = createFakeGateway();

  // 1. ONLINE_PAYMENTS_ENABLED=false blocks before DB or Razorpay access
  const resDisabled = await handleRazorpayOrderInitPost(validCheckoutPayload(), {
    getAdminClient: () => {
      throw new Error('DB must not be touched when disabled');
    },
    getAuthenticatedUserId: async () => USER_A,
    getRazorpayClient: () => gateway,
    env: { ONLINE_PAYMENTS_ENABLED: 'false' },
    secretOverride: TEST_CHECKOUT_SECRET,
  });
  assert.equal(resDisabled.status, 503);
  assert.equal(resDisabled.body.code, 'ONLINE_PAYMENT_UNAVAILABLE');
  assert.equal(gateway.calls.length, 0);

  // 2. COD rejected even when online payments are enabled
  const resCod = await handleRazorpayOrderInitPost(validCheckoutPayload({ paymentMethod: 'cod' }), {
    getAdminClient: () => db.client,
    getAuthenticatedUserId: async () => USER_A,
    getRazorpayClient: () => gateway,
    env: { ONLINE_PAYMENTS_ENABLED: 'true' },
    secretOverride: TEST_CHECKOUT_SECRET,
  });
  assert.equal(resCod.status, 503);
  assert.equal(resCod.body.code, 'COD_DISABLED_ONLINE_ONLY');
  assert.equal(db.orders.length, 0);

  // 3. Missing Razorpay credentials fail closed before DB writes
  const resNoCreds = await handleRazorpayOrderInitPost(validCheckoutPayload(), {
    getAdminClient: () => db.client,
    getAuthenticatedUserId: async () => USER_A,
    getRazorpayClient: () => {
      throw new Error('RAZORPAY_CREDENTIALS_MISSING');
    },
    env: { ONLINE_PAYMENTS_ENABLED: 'true' },
    secretOverride: TEST_CHECKOUT_SECRET,
  });
  assert.equal(resNoCreds.status, 503);
  assert.equal(resNoCreds.body.code, 'RAZORPAY_CREDENTIALS_MISSING');
  assert.equal(db.orders.length, 0);

  // 4. Guest missing signed cookie fails 401 cleanly before order RPC
  const resNoGuest = await handleRazorpayOrderInitPost(validCheckoutPayload(), {
    getAdminClient: () => db.client,
    getAuthenticatedUserId: async () => null,
    getRazorpayClient: () => gateway,
    rawGuestCookie: null,
    env: { ONLINE_PAYMENTS_ENABLED: 'true' },
    secretOverride: TEST_CHECKOUT_SECRET,
  });
  assert.equal(resNoGuest.status, 401);
  assert.equal(db.orders.length, 0);
  assert.equal(validateRazorpayCreateOrderPayload(validCheckoutPayload({ paymentMethod: 'cod' })).ok, false);
  assert.equal(validateRazorpayVerifyPayload({ razorpay_order_id: 'bad', razorpay_payment_id: 'pay_123456', razorpay_signature: 'a'.repeat(64) }).ok, false);
});

test('payment order init reuses created orders, reconciles network failures via receipt lookup without duplicate POST, and blocks secret leakage', async () => {
  const db = createMockSupabaseHarness();
  let failFirstCreate = true;
  const gateway = createFakeGateway({
    async createOrder(input) {
      gateway.calls.push(`POST /orders:${input.receipt}`);
      if (failFirstCreate) {
        failFirstCreate = false;
        throw new RazorpayApiError({ message: 'Gateway timeout', kind: 'timeout' });
      }
      return {
        id: 'order_Recovered99',
        amount: input.amountPaise,
        currency: 'INR',
        receipt: input.receipt,
        status: 'created',
      };
    },
    async fetchOrdersByReceipt(receipt) {
      gateway.calls.push(`GET /orders?receipt=${receipt}`);
      return [
        {
          id: 'order_Recovered99',
          amount: 45000,
          currency: 'INR',
          receipt,
          status: 'created',
        },
      ];
    },
  });

  const guest = createSignedGuestCookieValue(TEST_CHECKOUT_SECRET);
  const payloadWithTamperedPrice = validCheckoutPayload({
    totalAmount: 1,
    price: 1,
    discountAmount: 499,
  });

  // First call: POST /v1/orders times out -> ambiguous (503)
  const firstAttempt = await handleRazorpayOrderInitPost(payloadWithTamperedPrice, {
    getAdminClient: () => db.client,
    getAuthenticatedUserId: async () => null,
    getRazorpayClient: () => gateway,
    rawGuestCookie: guest.cookieValue,
    env: { ONLINE_PAYMENTS_ENABLED: 'true' },
    secretOverride: TEST_CHECKOUT_SECRET,
    generateOrderNumber: () => 'RWB-20261227-GUEST001',
  });
  assert.equal(firstAttempt.status, 503);
  assert.equal(firstAttempt.body.code, 'GATEWAY_ORDER_AMBIGUOUS');
  assert.equal(db.attempts[0].status, 'ambiguous');

  // Second call: claims RECONCILE_AT_GATEWAY -> GET /v1/orders?receipt=... (NO second POST!)
  const secondAttempt = await handleRazorpayOrderInitPost(payloadWithTamperedPrice, {
    getAdminClient: () => db.client,
    getAuthenticatedUserId: async () => null,
    getRazorpayClient: () => gateway,
    rawGuestCookie: guest.cookieValue,
    env: { ONLINE_PAYMENTS_ENABLED: 'true' },
    secretOverride: TEST_CHECKOUT_SECRET,
    generateOrderNumber: () => 'RWB-20261227-GUEST001',
  });
  assert.equal(secondAttempt.status, 200);
  const rzp = secondAttempt.body.razorpay as Record<string, unknown>;
  assert.equal(rzp.orderId, 'order_Recovered99');
  assert.equal(rzp.amountPaise, 45000);
  assert.equal(rzp.keyId, TEST_RZP_KEY_ID);
  assert.equal('keySecret' in rzp, false);
  assert.equal(gateway.calls.filter((c) => c.startsWith('POST /orders')).length, 1);

  // Third call: REUSE_CREATED -> zero additional gateway HTTP calls
  const callCountBeforeReuse = gateway.calls.length;
  const thirdAttempt = await handleRazorpayOrderInitPost(payloadWithTamperedPrice, {
    getAdminClient: () => db.client,
    getAuthenticatedUserId: async () => null,
    getRazorpayClient: () => gateway,
    rawGuestCookie: guest.cookieValue,
    env: { ONLINE_PAYMENTS_ENABLED: 'true' },
    secretOverride: TEST_CHECKOUT_SECRET,
  });
  assert.equal(thirdAttempt.status, 200);
  assert.equal(gateway.calls.length, callCountBeforeReuse);

  // Verify guest order bound to sha256(guestSessionId)
  assert.equal(db.orders[0].guest_session_hash, deriveGuestSessionBindingHash(guest.guestSessionId));
});

test('payment verification enforces ownership, signature, gateway refetch, amount parity, idempotency, and offline availability separation', async () => {
  const db = createMockSupabaseHarness();
  const gateway = createFakeGateway();

  // Seed existing pending order owned by USER_A
  await handleRazorpayOrderInitPost(validCheckoutPayload(), {
    getAdminClient: () => db.client,
    getAuthenticatedUserId: async () => USER_A,
    getRazorpayClient: () => gateway,
    env: { ONLINE_PAYMENTS_ENABLED: 'true' },
    secretOverride: TEST_CHECKOUT_SECRET,
    generateOrderNumber: () => 'RWB-20261227-AUTHA001',
  });

  const payId = 'pay_AuthVerify01';
  const rzpOrdId = 'order_TestOrder001';
  const goodSig = signCheckoutCallback(rzpOrdId, payId);

  // 1. Invalid signature rejected BEFORE calling fetchPayment
  const callsPreBadSig = gateway.calls.length;
  const badSigRes = await handleRazorpayVerifyPaymentPost(
    { razorpay_order_id: rzpOrdId, razorpay_payment_id: payId, razorpay_signature: 'f'.repeat(64) },
    {
      getAdminClient: () => db.client,
      getAuthenticatedUserId: async () => USER_A,
      getRazorpayClient: () => gateway,
      getRazorpayKeySecret: () => TEST_RZP_KEY_SECRET,
      secretOverride: TEST_CHECKOUT_SECRET,
    }
  );
  assert.equal(badSigRes.status, 400);
  assert.equal(badSigRes.body.code, 'INVALID_PAYMENT_SIGNATURE');
  assert.equal(gateway.calls.length, callsPreBadSig);

  // 2. Cross-user ownership rejected with uniform 404
  const crossUserRes = await handleRazorpayVerifyPaymentPost(
    { razorpay_order_id: rzpOrdId, razorpay_payment_id: payId, razorpay_signature: goodSig },
    {
      getAdminClient: () => db.client,
      getAuthenticatedUserId: async () => USER_B,
      getRazorpayClient: () => gateway,
      getRazorpayKeySecret: () => TEST_RZP_KEY_SECRET,
      secretOverride: TEST_CHECKOUT_SECRET,
    }
  );
  assert.equal(crossUserRes.status, 404);

  // 3. Amount tampering at gateway (returns 100 paise instead of 45000) rejected without finalizing
  const tamperedGateway = createFakeGateway({
    async fetchPayment(id): Promise<RazorpayPaymentEntity> {
      return { id, amount: 100, currency: 'INR', status: 'captured', order_id: rzpOrdId, method: 'upi' };
    },
  });
  const tamperedRes = await handleRazorpayVerifyPaymentPost(
    { razorpay_order_id: rzpOrdId, razorpay_payment_id: payId, razorpay_signature: goodSig },
    {
      getAdminClient: () => db.client,
      getAuthenticatedUserId: async () => USER_A,
      getRazorpayClient: () => tamperedGateway,
      getRazorpayKeySecret: () => TEST_RZP_KEY_SECRET,
      secretOverride: TEST_CHECKOUT_SECRET,
    }
  );
  assert.equal(tamperedRes.status, 409);
  assert.equal(tamperedRes.body.code, 'PAYMENT_VERIFICATION_MISMATCH');
  assert.equal(db.orders[0].payment_status, 'pending');

  // 4. Valid capture succeeds EVEN WHEN ONLINE_PAYMENTS_ENABLED=false (separation of reconciliation vs new checkout)
  const okRes = await handleRazorpayVerifyPaymentPost(
    { razorpay_order_id: rzpOrdId, razorpay_payment_id: payId, razorpay_signature: goodSig },
    {
      getAdminClient: () => db.client,
      getAuthenticatedUserId: async () => USER_A,
      getRazorpayClient: () => gateway,
      getRazorpayKeySecret: () => TEST_RZP_KEY_SECRET,
      env: { ONLINE_PAYMENTS_ENABLED: 'false' },
      secretOverride: TEST_CHECKOUT_SECRET,
    }
  );
  assert.equal(okRes.status, 200);
  assert.equal(okRes.body.verified, true);
  assert.equal(db.orders[0].payment_status, 'paid');

  // 5. Duplicate callback is idempotent
  const dupRes = await handleRazorpayVerifyPaymentPost(
    { razorpay_order_id: rzpOrdId, razorpay_payment_id: payId, razorpay_signature: goodSig },
    {
      getAdminClient: () => db.client,
      getAuthenticatedUserId: async () => USER_A,
      getRazorpayClient: () => gateway,
      getRazorpayKeySecret: () => TEST_RZP_KEY_SECRET,
      secretOverride: TEST_CHECKOUT_SECRET,
    }
  );
  assert.equal(dupRes.status, 200);
  assert.equal(dupRes.body.deduplicated, true);

  // Guest order verify issues HttpOnly confirmation cookie bound to guest session
  const guest = createSignedGuestCookieValue(TEST_CHECKOUT_SECRET);
  const guestReqId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
  const guestGateway = createFakeGateway({
    async createOrder(input): Promise<RazorpayOrderEntity> {
      return { id: 'order_GuestPay001', amount: input.amountPaise, currency: 'INR', receipt: input.receipt, status: 'created' };
    },
    async fetchPayment(id): Promise<RazorpayPaymentEntity> {
      return { id, amount: 45000, currency: 'INR', status: 'captured', order_id: 'order_GuestPay001', method: 'card' };
    },
  });
  await handleRazorpayOrderInitPost(validCheckoutPayload({ requestId: guestReqId }), {
    getAdminClient: () => db.client,
    getAuthenticatedUserId: async () => null,
    getRazorpayClient: () => guestGateway,
    rawGuestCookie: guest.cookieValue,
    env: { ONLINE_PAYMENTS_ENABLED: 'true' },
    secretOverride: TEST_CHECKOUT_SECRET,
    generateOrderNumber: () => 'RWB-20261227-GVERIFY1',
  });
  const guestVerify = await handleRazorpayVerifyPaymentPost(
    {
      razorpay_order_id: 'order_GuestPay001',
      razorpay_payment_id: 'pay_GuestVer01',
      razorpay_signature: signCheckoutCallback('order_GuestPay001', 'pay_GuestVer01'),
    },
    {
      getAdminClient: () => db.client,
      getAuthenticatedUserId: async () => null,
      getRazorpayClient: () => guestGateway,
      getRazorpayKeySecret: () => TEST_RZP_KEY_SECRET,
      rawGuestCookie: guest.cookieValue,
      secretOverride: TEST_CHECKOUT_SECRET,
    }
  );
  assert.equal(guestVerify.status, 200);
  assert.ok(guestVerify.setConfirmationCookieValue);
  const parsedCookie = verifyOrderConfirmationToken(guestVerify.setConfirmationCookieValue, TEST_CHECKOUT_SECRET);
  assert.equal(parsedCookie?.orderId, deriveOrderUuidFromHmac(TEST_CHECKOUT_SECRET, `guest:${guest.guestSessionId}:${guestReqId}`));
});

test('webhook handles raw signature checks, replay deduplication, refetch failures, refund correlation, and unsupported financial events', async () => {
  const db = createMockSupabaseHarness();
  const gateway = createFakeGateway();

  await handleRazorpayOrderInitPost(validCheckoutPayload(), {
    getAdminClient: () => db.client,
    getAuthenticatedUserId: async () => USER_A,
    getRazorpayClient: () => gateway,
    env: { ONLINE_PAYMENTS_ENABLED: 'true' },
    secretOverride: TEST_CHECKOUT_SECRET,
    generateOrderNumber: () => 'RWB-20261227-WH00001',
  });

  const whPayloadObj = {
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: 'pay_WebhookPay01',
          order_id: 'order_TestOrder001',
          amount: 45000,
          currency: 'INR',
          status: 'captured',
        },
      },
    },
  };
  const rawBody = JSON.stringify(whPayloadObj);
  const sig = signWebhookBody(rawBody);

  // 1. Missing webhook secret fails closed
  const missingSecretRes = await handleRazorpayWebhookPost(
    { rawBody, signatureHeader: sig, eventIdHeader: 'evt_wh_001' },
    { getAdminClient: () => db.client, getRazorpayClient: () => gateway, env: {} }
  );
  assert.equal(missingSecretRes.status, 503);

  // 2. Invalid signature rejected 401
  const badSigRes = await handleRazorpayWebhookPost(
    { rawBody, signatureHeader: 'a'.repeat(64), eventIdHeader: 'evt_wh_001' },
    { getAdminClient: () => db.client, getRazorpayClient: () => gateway, getWebhookSecret: () => TEST_RZP_WEBHOOK_SECRET }
  );
  assert.equal(badSigRes.status, 401);

  // 3. Authoritative refetch runs and settles EVEN WHEN ONLINE_PAYMENTS_ENABLED=false
  const okWhRes = await handleRazorpayWebhookPost(
    { rawBody, signatureHeader: sig, eventIdHeader: 'evt_wh_001' },
    {
      getAdminClient: () => db.client,
      getRazorpayClient: () => gateway,
      getWebhookSecret: () => TEST_RZP_WEBHOOK_SECRET,
      env: { ONLINE_PAYMENTS_ENABLED: 'false' },
    }
  );
  assert.equal(okWhRes.status, 200);
  assert.equal(db.orders[0].payment_status, 'paid');

  // 4. Exact event replay is deduplicated cleanly
  const replayRes = await handleRazorpayWebhookPost(
    { rawBody, signatureHeader: sig, eventIdHeader: 'evt_wh_001' },
    {
      getAdminClient: () => db.client,
      getRazorpayClient: () => gateway,
      getWebhookSecret: () => TEST_RZP_WEBHOOK_SECRET,
    }
  );
  assert.equal(replayRes.status, 200);
  assert.equal((replayRes.body.result as Record<string, unknown>).deduplicated, true);

  // 5. Same eventId with mutated payload returns 409 conflict
  const mutatedRaw = JSON.stringify({ ...whPayloadObj, extra: true });
  const conflictRes = await handleRazorpayWebhookPost(
    { rawBody: mutatedRaw, signatureHeader: signWebhookBody(mutatedRaw), eventIdHeader: 'evt_wh_001' },
    {
      getAdminClient: () => db.client,
      getRazorpayClient: () => gateway,
      getWebhookSecret: () => TEST_RZP_WEBHOOK_SECRET,
    }
  );
  assert.equal(conflictRes.status, 409);

  // 6. Gateway refetch failure returns 503 so Razorpay retries instead of marking paid blindly
  const flakyGateway = createFakeGateway({
    async fetchPayment() {
      throw new RazorpayApiError({ message: 'Razorpay 502', kind: 'gateway_server', httpStatus: 502 });
    },
  });
  const retryableRes = await handleRazorpayWebhookPost(
    { rawBody, signatureHeader: sig, eventIdHeader: 'evt_wh_retry' },
    {
      getAdminClient: () => db.client,
      getRazorpayClient: () => flakyGateway,
      getWebhookSecret: () => TEST_RZP_WEBHOOK_SECRET,
    }
  );
  assert.equal(retryableRes.status, 503);

  // 7. Unsupported authenticated webhook events acknowledge cleanly (202) to stop retry loops
  // while invoking durable reconciliation hooks & persisting linked payment entities
  const recordedUnsupported: Array<{ eventId: string; eventType: string; paymentId: string | null }> = [];
  const disputeBody = JSON.stringify({
    event: 'payment.dispute.created',
    payload: { dispute: { entity: { id: 'disp_123', payment_id: 'pay_WebhookPay01' } } },
  });
  const disputeRes = await handleRazorpayWebhookPost(
    { rawBody: disputeBody, signatureHeader: signWebhookBody(disputeBody), eventIdHeader: 'evt_disp_1' },
    {
      getAdminClient: () => db.client,
      getRazorpayClient: () => gateway,
      getWebhookSecret: () => TEST_RZP_WEBHOOK_SECRET,
      onUnsupportedFinancialEvent: (details) => {
        recordedUnsupported.push({
          eventId: details.eventId,
          eventType: details.eventType,
          paymentId: details.paymentId,
        });
      },
    }
  );
  assert.equal(disputeRes.status, 202);
  assert.equal(disputeRes.body.acknowledgedUnsupportedEvent, true);
  assert.equal(disputeRes.body.code, 'WEBHOOK_EVENT_ACKNOWLEDGED_UNSUPPORTED');
  assert.equal(disputeRes.body.durableReconciliationPersisted, true);
  assert.equal(recordedUnsupported.length, 1);
  assert.equal(recordedUnsupported[0].paymentId, 'pay_WebhookPay01');
});

test('reservation expiry worker processes one order per transaction with strict auth, and refund reconciliation correlates exact IDs', async () => {
  const db = createMockSupabaseHarness();
  db.orders.push(
    {
      id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
      order_number: 'RWB-EXP-1',
      user_id: USER_A,
      guest_session_hash: null,
      amount_paise: 30000,
      currency: 'INR',
      subtotal: 250,
      shipping_cost: 50,
      discount_amount: 0,
      coupon_code: null,
      total_amount: 300,
      payment_method: 'razorpay',
      payment_status: 'pending',
      status: 'New',
      reservation_status: 'active',
      reservation_expires_at: '2026-12-26T00:00:00.000Z',
      active_razorpay_order_id: null,
      gateway_order_state: 'unclaimed',
      created_at: '2026-12-25T23:45:00.000Z',
    },
    {
      id: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2',
      order_number: 'RWB-EXP-2',
      user_id: USER_A,
      guest_session_hash: null,
      amount_paise: 30000,
      currency: 'INR',
      subtotal: 250,
      shipping_cost: 50,
      discount_amount: 0,
      coupon_code: null,
      total_amount: 300,
      payment_method: 'razorpay',
      payment_status: 'pending',
      status: 'New',
      reservation_status: 'active',
      reservation_expires_at: '2026-12-26T00:01:00.000Z',
      active_razorpay_order_id: null,
      gateway_order_state: 'unclaimed',
      created_at: '2026-12-25T23:46:00.000Z',
    }
  );
  // First order simulates transient failure/lock; second order must STILL release in its own transaction
  db.releaseFailures.add('cccccccc-cccc-4ccc-8ccc-ccccccccccc1');

  const authMissing = verifyWorkerAuthorization(null, {});
  assert.equal(authMissing.ok, false);
  if (!authMissing.ok) assert.equal(authMissing.status, 503);

  const authWrong = verifyWorkerAuthorization('Bearer wrong-token', {
    PAYMENT_RECONCILIATION_CRON_SECRET: TEST_WORKER_SECRET,
  });
  assert.equal(authWrong.ok, false);
  if (!authWrong.ok) assert.equal(authWrong.status, 401);

  const workerRes = await handlePaymentReconcileWorkerPost(
    { maxExpiredOrders: 10 },
    {
      authorizationHeader: `Bearer ${TEST_WORKER_SECRET}`,
      getAdminClient: () => db.client,
      env: { PAYMENT_RECONCILIATION_CRON_SECRET: TEST_WORKER_SECRET },
      now: new Date('2026-12-27T00:00:00.000Z'),
    }
  );
  assert.equal(workerRes.status, 200);
  const cleanup = workerRes.body.expiredCleanup as { attemptedOrders: number; releasedOrders: number; failedOrders: Array<{ orderId: string }> };
  assert.equal(cleanup.attemptedOrders, 2);
  assert.equal(cleanup.releasedOrders, 1);
  assert.equal(cleanup.failedOrders.length, 1);
  assert.equal(db.orders[1].reservation_status, 'expired');

  // Verify each order had its own p_batch_size=1 RPC call
  const releaseCalls = db.rpcLog.filter((c) => c.fn === 'release_expired_razorpay_reservations_atomic');
  assert.equal(releaseCalls.length, 2);
  assert.ok(releaseCalls.every((c) => c.params.p_batch_size === 1 && typeof c.params.p_order_id === 'string'));

  // Test refund helper with exact notes correlation on gateway timeout -> reconcile
  let firstRefundTimeout = true;
  const refundGateway = createFakeGateway({
    async createRefund() {
      if (firstRefundTimeout) {
        firstRefundTimeout = false;
        throw new RazorpayApiError({ message: 'Network drop during refund', kind: 'network' });
      }
      return { id: 'rfnd_Unexpected', amount: 15000, currency: 'INR', payment_id: 'pay_MOCKCAPTURE1', status: 'processed' };
    },
    async fetchPaymentRefunds(payId): Promise<RazorpayRefundEntity[]> {
      return [
        // Matching amount WRONG key -> must NEVER match!
        { id: 'rfnd_WrongMatch', amount: 15000, currency: 'INR', payment_id: payId, status: 'processed', notes: { idempotency_key: 'other_refund_key_999' } },
        // Exact idempotency_key match -> MUST match!
        { id: 'rfnd_ExactMatch1', amount: 15000, currency: 'INR', payment_id: payId, status: 'processed', notes: { idempotency_key: 'ref_worker_idem_key_01' } },
      ];
    },
  });

  const ordPaidId = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
  const refAmbig = await executeRazorpayRefund(
    {
      orderId: ordPaidId,
      amountPaise: 15000,
      idempotencyKey: 'ref_worker_idem_key_01',
      actorAdminId: ADMIN_ID,
      reason: 'Customer partial cancellation',
    },
    { getAdminClient: () => db.client, razorpayClient: refundGateway }
  );
  assert.equal(refAmbig.refundStatus, 'ambiguous');

  const refResolved = await executeRazorpayRefund(
    {
      orderId: ordPaidId,
      amountPaise: 15000,
      idempotencyKey: 'ref_worker_idem_key_01',
      actorAdminId: ADMIN_ID,
    },
    { getAdminClient: () => db.client, razorpayClient: refundGateway }
  );
  assert.equal(refResolved.refundStatus, 'processed');
  assert.equal(refResolved.razorpayRefundId, 'rfnd_ExactMatch1');

  // Direct exports callable cleanly
  assert.ok(typeof runExpiredReservationCleanup === 'function');
  assert.ok(typeof reconcilePendingGatewayAttempts === 'function');
  assert.ok(typeof reconcileAmbiguousRefundWebhooks === 'function');

  // Test refund.processed webhook with exact notes correlation & uncorrelated ambiguity preservation
  const refWhGateway = createFakeGateway({
    async fetchRefund(rfndId): Promise<RazorpayRefundEntity> {
      if (rfndId === 'rfnd_ExactWh01') {
        return {
          id: rfndId,
          amount: 15000,
          currency: 'INR',
          payment_id: 'pay_MOCKCAPTURE1',
          status: 'processed',
          notes: { idempotency_key: 'ref_worker_idem_key_01' },
        };
      }
      return {
        id: rfndId,
        amount: 15000,
        currency: 'INR',
        payment_id: 'pay_MOCKCAPTURE1',
        status: 'processed',
        notes: {},
      };
    },
  });

  const ambigWhBody = JSON.stringify({
    event: 'refund.processed',
    payload: { refund: { entity: { id: 'rfnd_Uncorrelated1', payment_id: 'pay_MOCKCAPTURE1', amount: 15000, currency: 'INR', status: 'processed' } } },
  });
  const ambigWhRes = await handleRazorpayWebhookPost(
    { rawBody: ambigWhBody, signatureHeader: signWebhookBody(ambigWhBody), eventIdHeader: 'evt_ref_ambig_1' },
    { getAdminClient: () => db.client, getRazorpayClient: () => refWhGateway, getWebhookSecret: () => TEST_RZP_WEBHOOK_SECRET }
  );
  assert.equal(ambigWhRes.status, 200);
  assert.equal((ambigWhRes.body.result as Record<string, unknown>).outcome, 'AMBIGUOUS_REFUND_RECONCILIATION_REQUIRED');
  assert.equal(db.webhooks[0].processing_status, 'ambiguous_reconciliation');

  const corrWhBody = JSON.stringify({
    event: 'refund.processed',
    payload: { refund: { entity: { id: 'rfnd_ExactWh01', payment_id: 'pay_MOCKCAPTURE1', amount: 15000, currency: 'INR', status: 'processed' } } },
  });
  const corrWhRes = await handleRazorpayWebhookPost(
    { rawBody: corrWhBody, signatureHeader: signWebhookBody(corrWhBody), eventIdHeader: 'evt_ref_exact_1' },
    { getAdminClient: () => db.client, getRazorpayClient: () => refWhGateway, getWebhookSecret: () => TEST_RZP_WEBHOOK_SECRET }
  );
  assert.equal(corrWhRes.status, 200);
  assert.equal((corrWhRes.body.result as Record<string, unknown>).refundStatus, 'processed');
});

test('concurrent init requests issue strictly one gateway POST /v1/orders while duplicate callers get IN_FLIGHT or REUSE_CREATED', async () => {
  const db = createMockSupabaseHarness();
  let createOrderCount = 0;
  const gateway = createFakeGateway({
    async createOrder(input) {
      createOrderCount += 1;
      await new Promise((r) => setTimeout(r, 20));
      return {
        id: 'order_Concurrent1',
        amount: input.amountPaise,
        currency: 'INR',
        receipt: input.receipt,
        status: 'created',
      };
    },
  });

  const payload = validCheckoutPayload({ requestId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1' });
  const [r1, r2, r3] = await Promise.all([
    handleRazorpayOrderInitPost(payload, {
      getAdminClient: () => db.client,
      getAuthenticatedUserId: async () => USER_A,
      getRazorpayClient: () => gateway,
      env: { ONLINE_PAYMENTS_ENABLED: 'true' },
      secretOverride: TEST_CHECKOUT_SECRET,
      generateOrderNumber: () => 'RWB-CONC-0001',
    }),
    handleRazorpayOrderInitPost(payload, {
      getAdminClient: () => db.client,
      getAuthenticatedUserId: async () => USER_A,
      getRazorpayClient: () => gateway,
      env: { ONLINE_PAYMENTS_ENABLED: 'true' },
      secretOverride: TEST_CHECKOUT_SECRET,
      generateOrderNumber: () => 'RWB-CONC-0002',
    }),
    handleRazorpayOrderInitPost(payload, {
      getAdminClient: () => db.client,
      getAuthenticatedUserId: async () => USER_A,
      getRazorpayClient: () => gateway,
      env: { ONLINE_PAYMENTS_ENABLED: 'true' },
      secretOverride: TEST_CHECKOUT_SECRET,
      generateOrderNumber: () => 'RWB-CONC-0003',
    }),
  ]);

  assert.equal(createOrderCount, 1);
  const statuses = [r1.status, r2.status, r3.status];
  assert.equal(statuses.filter((s) => s === 201 || s === 200).length, 1);
  assert.equal(statuses.filter((s) => s === 409).length, 2);
});

test('customer status recovery & unpaid cancellation protect ownership, recover captured payments, and prevent premature cancellation', async () => {
  const db = createMockSupabaseHarness();
  let gatewayPayments: RazorpayPaymentEntity[] = [];
  const gateway = createFakeGateway({
    async fetchOrderPayments() {
      return gatewayPayments;
    },
  });

  const guest = createSignedGuestCookieValue(TEST_CHECKOUT_SECRET);
  const reqId = 'ffffffff-ffff-4fff-8fff-fffffffffff1';

  // Not yet created
  const notCreated = await handleRazorpayPaymentStatusPost(
    { requestId: reqId },
    {
      getAdminClient: () => db.client,
      getAuthenticatedUserId: async () => null,
      getRazorpayClient: () => gateway,
      rawGuestCookie: guest.cookieValue,
      secretOverride: TEST_CHECKOUT_SECRET,
    }
  );
  assert.equal(notCreated.status, 200);
  assert.equal(notCreated.body.state, 'NOT_CREATED');

  // Create pending order for guest
  await handleRazorpayOrderInitPost(validCheckoutPayload({ requestId: reqId }), {
    getAdminClient: () => db.client,
    getAuthenticatedUserId: async () => null,
    getRazorpayClient: () => gateway,
    rawGuestCookie: guest.cookieValue,
    env: { ONLINE_PAYMENTS_ENABLED: 'true' },
    secretOverride: TEST_CHECKOUT_SECRET,
    generateOrderNumber: () => 'RWB-20261227-STAT0001',
  });

  // Unauthenticated / another user cannot read status or cancel
  const otherUserStatus = await handleRazorpayPaymentStatusPost(
    { requestId: reqId },
    {
      getAdminClient: () => db.client,
      getAuthenticatedUserId: async () => USER_B,
      getRazorpayClient: () => gateway,
      secretOverride: TEST_CHECKOUT_SECRET,
    }
  );
  assert.equal(otherUserStatus.status, 200);
  assert.equal(otherUserStatus.body.state, 'NOT_CREATED'); // Derived order ID differs for USER_B

  const missingAuthCancel = await handleRazorpayUnpaidCancelPost(
    { requestId: reqId },
    {
      getAdminClient: () => db.client,
      getAuthenticatedUserId: async () => null,
      rawGuestCookie: null,
      secretOverride: TEST_CHECKOUT_SECRET,
    }
  );
  assert.equal(missingAuthCancel.status, 401);

  // Pending status returns active Razorpay payload for modal reopen without exposing keySecret
  const pendingStatus = await handleRazorpayPaymentStatusPost(
    { requestId: reqId },
    {
      getAdminClient: () => db.client,
      getAuthenticatedUserId: async () => null,
      getRazorpayClient: () => gateway,
      rawGuestCookie: guest.cookieValue,
      secretOverride: TEST_CHECKOUT_SECRET,
    }
  );
  assert.equal(pendingStatus.status, 200);
  assert.equal(pendingStatus.body.state, 'PENDING_PAYMENT');
  const pendingRzp = pendingStatus.body.razorpay as Record<string, unknown>;
  assert.equal(pendingRzp.orderId, 'order_TestOrder001');
  assert.equal(pendingRzp.amountPaise, 45000);
  assert.equal('keySecret' in pendingRzp, false);

  // If gateway already has a captured payment, cancel refuses & status auto-recovers PAID
  gatewayPayments = [
    {
      id: 'pay_RecoveredViaStatus1',
      order_id: 'order_TestOrder001',
      amount: 45000,
      currency: 'INR',
      status: 'captured',
      method: 'upi',
    },
  ];
  const refusedCancel = await handleRazorpayUnpaidCancelPost(
    { requestId: reqId },
    {
      getAdminClient: () => db.client,
      getAuthenticatedUserId: async () => null,
      getRazorpayClient: () => gateway,
      rawGuestCookie: guest.cookieValue,
      secretOverride: TEST_CHECKOUT_SECRET,
    }
  );
  assert.equal(refusedCancel.status, 409);
  assert.equal(refusedCancel.body.code, 'PAYMENT_ALREADY_EXISTS_AT_GATEWAY');

  const recoveredPaid = await handleRazorpayPaymentStatusPost(
    { requestId: reqId },
    {
      getAdminClient: () => db.client,
      getAuthenticatedUserId: async () => null,
      getRazorpayClient: () => gateway,
      rawGuestCookie: guest.cookieValue,
      secretOverride: TEST_CHECKOUT_SECRET,
    }
  );
  assert.equal(recoveredPaid.status, 200);
  assert.equal(recoveredPaid.body.state, 'PAID');
  assert.ok(recoveredPaid.setConfirmationCookieValue);

  // Separate unpaid order for USER_A with 0 gateway payments cancels cleanly
  const reqCancelId = 'ffffffff-ffff-4fff-8fff-fffffffffff2';
  gatewayPayments = [];
  await handleRazorpayOrderInitPost(validCheckoutPayload({ requestId: reqCancelId }), {
    getAdminClient: () => db.client,
    getAuthenticatedUserId: async () => USER_A,
    getRazorpayClient: () => gateway,
    env: { ONLINE_PAYMENTS_ENABLED: 'true' },
    secretOverride: TEST_CHECKOUT_SECRET,
    generateOrderNumber: () => 'RWB-20261227-CANCEL01',
  });
  const okCancel = await handleRazorpayUnpaidCancelPost(
    { requestId: reqCancelId },
    {
      getAdminClient: () => db.client,
      getAuthenticatedUserId: async () => USER_A,
      getRazorpayClient: () => gateway,
      secretOverride: TEST_CHECKOUT_SECRET,
    }
  );
  assert.equal(okCancel.status, 200);
  assert.equal(okCancel.body.cancelled, true);

  const afterCancelStatus = await handleRazorpayPaymentStatusPost(
    { requestId: reqCancelId },
    {
      getAdminClient: () => db.client,
      getAuthenticatedUserId: async () => USER_A,
      getRazorpayClient: () => gateway,
      secretOverride: TEST_CHECKOUT_SECRET,
    }
  );
  assert.equal(afterCancelStatus.status, 200);
  assert.equal(afterCancelStatus.body.state, 'CANCELLED');
});

test('browser SDK loader fails closed outside browser and checkout UI derives availability cleanly without COD or fake demos', async () => {
  assert.equal(RAZORPAY_CHECKOUT_SCRIPT_URL, 'https://checkout.razorpay.com/v1/checkout.js');
  await assert.rejects(() => loadRazorpayCheckoutScript(), /browser environment/);

  const validateRouteSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/app/api/checkout/validate/route.ts'),
    'utf8'
  );
  const checkoutUiSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/app/checkout/page.tsx'),
    'utf8'
  );

  // Server validate endpoint derives availability from runtime config + credentials
  assert.equal(validateRouteSrc.includes('isOnlinePaymentsEnabled()'), true);
  assert.equal(validateRouteSrc.includes('hasRazorpayCredentialsConfigured()'), true);
  assert.equal(validateRouteSrc.includes('onlinePaymentsAvailable'), true);

  // Checkout UI derives availability from server, never hardcodes demo success, never auto-cancels on dismiss
  assert.equal(checkoutUiSrc.includes('serverValidation?.onlinePaymentsAvailable === true'), true);
  assert.equal(checkoutUiSrc.includes('ONLINE_PAYMENTS_AVAILABLE = false'), false);
  assert.equal(checkoutUiSrc.includes('/api/checkout/razorpay/create-order'), true);
  assert.equal(checkoutUiSrc.includes('/api/checkout/razorpay/verify'), true);
  assert.equal(checkoutUiSrc.includes('/api/checkout/razorpay/status'), true);
  assert.equal(checkoutUiSrc.includes('/api/checkout/razorpay/cancel'), true);
  assert.equal(checkoutUiSrc.includes('onModalDismiss'), true);
  assert.equal(checkoutUiSrc.includes('RAZORPAY_KEY_SECRET'), false);
});
