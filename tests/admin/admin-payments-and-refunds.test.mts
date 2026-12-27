import test from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  computeDashboardPaymentBreakdown,
  computeDashboardRevenue,
  isOrderRevenueEligible,
} from '@/lib/admin/dashboard';
import {
  computeFulfillmentBlockReason,
  updateAdminOrderStatus,
} from '@/lib/admin/orders';
import {
  fetchAdminPaymentDetail,
  fetchAdminPayments,
  handleAdminPaymentDetailGet,
  handleAdminPaymentReconcilePost,
  handleAdminPaymentsGet,
  handleAdminRefundCreatePost,
  handleAdminUnpaidCancelPost,
} from '@/lib/admin/payments';
import { COD_ORDERS_ENABLED, ONLINE_PAYMENTS_ENABLED } from '@/lib/checkout/orders';
import {
  RazorpayApiError,
  createRazorpayClient,
  type RazorpayClient,
  type RazorpayPaymentEntity,
  type RazorpayRefundEntity,
} from '@/lib/payments/razorpay-client';

const ADMIN_ID = '99999999-9999-4999-8999-999999999999';
const ORD_PAID_ID = '11111111-1111-4111-8111-111111111111';
const ORD_UNPAID_ID = '22222222-2222-4222-8222-222222222222';
const ORD_REVIEW_ID = '33333333-3333-4333-8333-333333333333';
const ORD_AMBIG_ID = '44444444-4444-4444-8444-444444444444';

const TX_PAID_ID = 'aaaa1111-1111-4111-8111-111111111111';
const TX_DUP_ID = 'aaaa3333-3333-4333-8333-333333333333';

function createAdminPaymentsHarness() {
  const orders: Array<Record<string, unknown>> = [
    {
      id: ORD_PAID_ID,
      order_number: 'RWB-20261227-PAID01',
      customer_name: 'Aarav Kumar',
      customer_email: 'aarav@example.com',
      customer_phone: '9876543210',
      shipping_address: '12 Organic Lane',
      shipping_city: 'Chennai',
      shipping_state: 'Tamil Nadu',
      shipping_zip_code: '600033',
      payment_method: 'razorpay',
      payment_status: 'paid',
      status: 'New',
      subtotal: 600,
      shipping_cost: 0,
      discount_amount: 0,
      coupon_code: null,
      total_amount: 600,
      amount_paise: 60000,
      captured_amount_paise: 60000,
      refunded_amount_paise: 0,
      reservation_status: 'consumed',
      gateway_order_state: 'created',
      active_razorpay_order_id: 'order_PaidOrder01',
      requires_manual_review: false,
      manual_review_reason: null,
      cancellation_source: 'none',
      cancellation_reason: null,
      paid_at: '2026-12-27T05:00:00.000Z',
      cancelled_at: null,
      notes: null,
      created_at: '2026-12-27T04:55:00.000Z',
      updated_at: '2026-12-27T05:00:00.000Z',
    },
    {
      id: ORD_UNPAID_ID,
      order_number: 'RWB-20261227-UNPD02',
      customer_name: 'Divya Nair',
      customer_email: 'divya@example.com',
      customer_phone: '9876543211',
      shipping_address: '18 Palm Avenue',
      shipping_city: 'Coimbatore',
      shipping_state: 'Tamil Nadu',
      shipping_zip_code: '641001',
      payment_method: 'razorpay',
      payment_status: 'pending',
      status: 'New',
      subtotal: 250,
      shipping_cost: 50,
      discount_amount: 0,
      coupon_code: null,
      total_amount: 300,
      amount_paise: 30000,
      captured_amount_paise: 0,
      refunded_amount_paise: 0,
      reservation_status: 'active',
      gateway_order_state: 'created',
      active_razorpay_order_id: 'order_Unpaid02',
      requires_manual_review: false,
      manual_review_reason: null,
      cancellation_source: 'none',
      cancellation_reason: null,
      paid_at: null,
      cancelled_at: null,
      notes: null,
      created_at: '2026-12-27T05:10:00.000Z',
      updated_at: '2026-12-27T05:10:00.000Z',
    },
    {
      id: ORD_REVIEW_ID,
      order_number: 'RWB-20261227-REV003',
      customer_name: 'Karthik Raj',
      customer_email: 'karthik@example.com',
      customer_phone: '9876543212',
      shipping_address: '99 Temple Street',
      shipping_city: 'Madurai',
      shipping_state: 'Tamil Nadu',
      shipping_zip_code: '625001',
      payment_method: 'razorpay',
      payment_status: 'paid',
      status: 'Accepted',
      subtotal: 500,
      shipping_cost: 0,
      discount_amount: 0,
      coupon_code: null,
      total_amount: 500,
      amount_paise: 50000,
      captured_amount_paise: 50000,
      refunded_amount_paise: 0,
      reservation_status: 'consumed',
      gateway_order_state: 'created',
      active_razorpay_order_id: 'order_Review03',
      requires_manual_review: true,
      manual_review_reason: 'DUPLICATE_CAPTURED_PAYMENT:pay_Excess03B',
      cancellation_source: 'none',
      cancellation_reason: null,
      paid_at: '2026-12-27T05:20:00.000Z',
      cancelled_at: null,
      notes: null,
      created_at: '2026-12-27T05:15:00.000Z',
      updated_at: '2026-12-27T05:20:00.000Z',
    },
    {
      id: ORD_AMBIG_ID,
      order_number: 'RWB-20261227-AMB004',
      customer_name: 'Lakshmi Devi',
      customer_email: 'lakshmi@example.com',
      customer_phone: '9876543213',
      shipping_address: '5 River Road',
      shipping_city: 'Trichy',
      shipping_state: 'Tamil Nadu',
      shipping_zip_code: '620001',
      payment_method: 'razorpay',
      payment_status: 'paid',
      status: 'New',
      subtotal: 400,
      shipping_cost: 50,
      discount_amount: 0,
      coupon_code: null,
      total_amount: 450,
      amount_paise: 45000,
      captured_amount_paise: 45000,
      refunded_amount_paise: 0,
      reservation_status: 'consumed',
      gateway_order_state: 'ambiguous',
      active_razorpay_order_id: 'order_Ambig04',
      requires_manual_review: false,
      manual_review_reason: null,
      cancellation_source: 'none',
      cancellation_reason: null,
      paid_at: '2026-12-27T05:25:00.000Z',
      cancelled_at: null,
      notes: null,
      created_at: '2026-12-27T05:24:00.000Z',
      updated_at: '2026-12-27T05:25:00.000Z',
    },
  ];

  const txs: Array<Record<string, unknown>> = [
    {
      id: TX_PAID_ID,
      order_id: ORD_PAID_ID,
      order_number: 'RWB-20261227-PAID01',
      gateway: 'razorpay',
      razorpay_order_id: 'order_PaidOrder01',
      razorpay_payment_id: 'pay_PaidPay0001',
      razorpay_signature: 'TOP_SECRET_SIGNATURE_MUST_NEVER_APPEAR',
      gateway_response: { secret: 'RAW_GATEWAY_PAYLOAD' },
      amount: 600,
      amount_paise: 60000,
      captured_amount_paise: 60000,
      refunded_amount_paise: 0,
      currency: 'INR',
      status: 'captured',
      payment_method: 'upi',
      attempt_number: 1,
      verification_source: 'checkout_verify',
      signature_verified: true,
      is_primary_settlement: true,
      error_code: null,
      error_description: null,
      authorized_at: '2026-12-27T04:59:00.000Z',
      captured_at: '2026-12-27T05:00:00.000Z',
      failed_at: null,
      created_at: '2026-12-27T04:58:00.000Z',
    },
    {
      id: TX_DUP_ID,
      order_id: ORD_REVIEW_ID,
      order_number: 'RWB-20261227-REV003',
      gateway: 'razorpay',
      razorpay_order_id: 'order_Review03',
      razorpay_payment_id: 'pay_Excess03B',
      razorpay_signature: 'TOP_SECRET_SIGNATURE_2',
      gateway_response: { raw: 'hidden' },
      amount: 500,
      amount_paise: 50000,
      captured_amount_paise: 50000,
      refunded_amount_paise: 0,
      currency: 'INR',
      status: 'captured',
      payment_method: 'card',
      attempt_number: 2,
      verification_source: 'webhook',
      signature_verified: true,
      is_primary_settlement: false,
      error_code: null,
      error_description: null,
      authorized_at: null,
      captured_at: '2026-12-27T05:21:00.000Z',
      failed_at: null,
      created_at: '2026-12-27T05:21:00.000Z',
    },
  ];

  const refunds: Array<Record<string, unknown>> = [];
  const attempts: Array<Record<string, unknown>> = [];
  const auditLogs: Array<Record<string, unknown>> = [];
  const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
  let seq = 1;

  function project(row: Record<string, unknown>, cols: string): Record<string, unknown> {
    if (!cols || cols === '*') return { ...row };
    const out: Record<string, unknown> = {};
    for (const col of cols.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (col in row) out[col] = row[col];
    }
    return out;
  }

  const client = {
    from(table: string) {
      let selectCols = '';
      const eqFilters: Array<[string, unknown]> = [];
      let inFilter: { col: string; vals: unknown[] } | null = null;
      let orClause: string | null = null;
      let rangeBounds: [number, number] | null = null;
      let pendingUpdate: Record<string, unknown> | null = null;

      const src = (): Array<Record<string, unknown>> => {
        if (table === 'orders') return orders;
        if (table === 'payment_transactions') return txs;
        if (table === 'payment_refunds') return refunds;
        if (table === 'razorpay_order_attempts') return attempts;
        if (table === 'order_lifecycle_audit_logs') return auditLogs;
        return [];
      };

      const filterRows = () => {
        let res = [...src()];
        for (const [c, v] of eqFilters) {
          res = res.filter((r) => r[c] === v);
        }
        if (inFilter) {
          res = res.filter((r) => inFilter!.vals.includes(r[inFilter!.col]));
        }
        if (orClause) {
          const parts = orClause.split(',');
          res = res.filter((row) =>
            parts.some((p) => {
              const mEq = p.match(/^([a-z_]+)\.eq\.(.+)$/i);
              if (mEq) return String(row[mEq[1]]) === mEq[2];
              const mLike = p.match(/^([a-z_]+)\.ilike\.%(.+)%$/i);
              if (mLike) return String(row[mLike[1]] || '').toLowerCase().includes(mLike[2].toLowerCase());
              return false;
            })
          );
        }
        return res;
      };

      const b: Record<string, unknown> = {
        select(cols: string) {
          selectCols = cols;
          return b;
        },
        update(patch: Record<string, unknown>) {
          pendingUpdate = patch;
          return b;
        },
        eq(col: string, val: unknown) {
          eqFilters.push([col, val]);
          return b;
        },
        in(col: string, vals: unknown[]) {
          inFilter = { col, vals };
          return b;
        },
        gte() { return b; },
        lte() { return b; },
        or(expr: string) {
          orClause = expr;
          return b;
        },
        order() { return b; },
        limit() { return b; },
        range(from: number, to: number) {
          rangeBounds = [from, to];
          return b;
        },
        async maybeSingle() {
          const rows = filterRows();
          return { data: rows[0] ? project(rows[0], selectCols) : null, error: null };
        },
        then(onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
          if (pendingUpdate) {
            const matches = filterRows();
            for (const row of matches) Object.assign(row, pendingUpdate);
            return Promise.resolve({ data: matches, error: null }).then(onFulfilled, onRejected);
          }
          const matches = filterRows();
          const sliced = rangeBounds ? matches.slice(rangeBounds[0], rangeBounds[1] + 1) : matches;
          return Promise.resolve({
            data: sliced.map((r) => project(r, selectCols)),
            count: matches.length,
            error: null,
          }).then(onFulfilled, onRejected);
        },
      };
      return b;
    },

    async rpc(fnName: string, params: Record<string, unknown>) {
      rpcCalls.push({ fn: fnName, params });

      if (fnName === 'claim_razorpay_refund_atomic') {
        const order = orders.find((o) => o.id === params.p_order_id);
        const tx = txs.find(
          (t) => t.id === (params.p_payment_transaction_id ?? TX_PAID_ID) && t.order_id === params.p_order_id
        );
        if (!order || !tx) return { data: null, error: { message: 'REFUND_INVALID_STATE: Not found' } };

        const existing = refunds.find((r) => r.idempotency_key === params.p_idempotency_key);
        if (existing) {
          if (existing.order_id !== order.id || existing.requested_amount_paise !== params.p_refund_amount_paise) {
            return { data: null, error: { message: 'REFUND_CONFLICT: Reused key with different params.' } };
          }
          if (existing.status === 'processed') {
            return {
              data: { action: 'ALREADY_PROCESSED', refundId: existing.id, razorpayRefundId: existing.razorpay_refund_id },
              error: null,
            };
          }
          if (existing.status === 'submitting') {
            return { data: { action: 'IN_FLIGHT', refundId: existing.id }, error: null };
          }
          existing.fencing_token = Number(existing.fencing_token) + 1;
          existing.lease_token = `lease-${seq++}`;
          existing.status = 'reconciling';
          return {
            data: {
              action: 'RECONCILE_AT_GATEWAY',
              refundId: existing.id,
              fencingToken: existing.fencing_token,
              leaseToken: existing.lease_token,
              razorpayPaymentId: tx.razorpay_payment_id,
              razorpayRefundId: existing.razorpay_refund_id,
              amountPaise: existing.requested_amount_paise,
            },
            error: null,
          };
        }

        const committed = refunds
          .filter((r) => r.payment_transaction_id === tx.id && ['requested', 'submitting', 'reconciling', 'pending', 'ambiguous', 'processed'].includes(String(r.status)))
          .reduce((sum, r) => sum + Number(r.requested_amount_paise), 0);
        const reqAmt = Number(params.p_refund_amount_paise);
        if (committed + reqAmt > Number(tx.captured_amount_paise)) {
          return {
            data: null,
            error: { message: `REFUND_EXCEEDS_CAPTURED: Refund of ${reqAmt} paise exceeds remaining.` },
          };
        }

        const refRow: Record<string, unknown> = {
          id: `bbbbbbbb-0000-4000-8000-${String(seq++).padStart(12, '0')}`,
          order_id: order.id,
          payment_transaction_id: tx.id,
          razorpay_payment_id: tx.razorpay_payment_id,
          razorpay_refund_id: null,
          idempotency_key: params.p_idempotency_key,
          requested_amount_paise: reqAmt,
          currency: 'INR',
          status: 'submitting',
          fencing_token: 1,
          lease_token: `lease-${seq++}`,
          reason: params.p_reason,
          requested_by: params.p_actor_admin_id,
          gateway_error_code: null,
          gateway_error_description: null,
          processed_at: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        refunds.push(refRow);
        return {
          data: {
            action: 'CALL_GATEWAY_REFUND',
            refundId: refRow.id,
            fencingToken: 1,
            leaseToken: refRow.lease_token,
            razorpayPaymentId: tx.razorpay_payment_id,
            paymentTransactionId: tx.id,
            isPrimarySettlement: tx.is_primary_settlement,
            amountPaise: reqAmt,
          },
          error: null,
        };
      }

      if (fnName === 'reconcile_razorpay_refund_atomic') {
        const refRow = refunds.find(
          (r) => r.id === params.p_refund_id || (params.p_idempotency_key && r.idempotency_key === params.p_idempotency_key)
        );
        if (!refRow) {
          return { data: null, error: { message: 'REFUND_NOT_FOUND' } };
        }
        if (params.p_webhook_event_id == null) {
          if (refRow.fencing_token !== params.p_fencing_token || refRow.lease_token !== params.p_lease_token) {
            return { data: null, error: { message: 'REFUND_FENCING_CONFLICT: Stale token.' } };
          }
        }
        refRow.status = params.p_outcome;
        if (params.p_razorpay_refund_id) {
          refRow.razorpay_refund_id = params.p_razorpay_refund_id;
        }
        if (params.p_outcome === 'processed') {
          refRow.processed_at = new Date().toISOString();
        }

        const tx = txs.find((t) => t.id === refRow.payment_transaction_id)!;
        const processedSum = refunds
          .filter((r) => r.payment_transaction_id === tx.id && r.status === 'processed')
          .reduce((sum, r) => sum + Number(r.requested_amount_paise), 0);
        tx.refunded_amount_paise = processedSum;
        tx.status =
          processedSum === 0
            ? 'captured'
            : processedSum < Number(tx.captured_amount_paise)
              ? 'partially_refunded'
              : 'refunded';

        if (tx.is_primary_settlement) {
          const ord = orders.find((o) => o.id === tx.order_id)!;
          ord.refunded_amount_paise = processedSum;
          ord.payment_status =
            processedSum === 0
              ? 'paid'
              : processedSum < Number(tx.captured_amount_paise)
                ? 'partially_refunded'
                : 'refunded';
          if (ord.payment_status === 'refunded' && ['New', 'Accepted', 'Packed'].includes(String(ord.status))) {
            ord.status = 'Cancelled';
          }
        }
        return {
          data: {
            deduplicated: false,
            refundId: refRow.id,
            refundStatus: refRow.status,
            transactionStatus: tx.status,
          },
          error: null,
        };
      }

      if (fnName === 'cancel_unpaid_razorpay_order_atomic') {
        const order = orders.find((o) => o.id === params.p_order_id);
        if (!order) return { data: null, error: { message: 'ORDER_NOT_FOUND' } };
        if (order.payment_status === 'paid') return { data: null, error: { message: 'ORDER_ALREADY_PAID' } };
        order.status = 'Cancelled';
        order.payment_status = 'failed';
        order.reservation_status = 'released';
        return { data: { cancelled: true, orderId: order.id }, error: null };
      }

      return { data: null, error: { message: `Unhandled RPC: ${fnName}` } };
    },
  } as unknown as SupabaseClient;

  return { client, orders, txs, refunds, rpcCalls };
}

function createMockGateway(overrides: Partial<RazorpayClient> = {}): RazorpayClient {
  return {
    keyId: 'rzp_test_Admin1234',
    async createOrder(input) {
      return { id: 'order_1', amount: input.amountPaise, currency: 'INR', receipt: input.receipt, status: 'created' };
    },
    async fetchOrderById(id) {
      return { id, amount: 60000, currency: 'INR', status: 'created' };
    },
    async fetchOrdersByReceipt() {
      return [];
    },
    async fetchOrderPayments() {
      return [];
    },
    async fetchPayment(id): Promise<RazorpayPaymentEntity> {
      return { id, amount: 60000, currency: 'INR', status: 'captured', order_id: 'order_PaidOrder01', method: 'upi' };
    },
    async createRefund(id, input): Promise<RazorpayRefundEntity> {
      return {
        id: 'rfnd_Success001',
        amount: input.amountPaise,
        currency: 'INR',
        payment_id: id,
        status: 'processed',
        notes: input.notes ?? {},
      };
    },
    async fetchPaymentRefunds() {
      return [];
    },
    async fetchRefund(id): Promise<RazorpayRefundEntity> {
      return { id, amount: 15000, currency: 'INR', payment_id: 'pay_PaidPay0001', status: 'processed' };
    },
    ...overrides,
  };
}

test('admin authorization (401/403), CSRF origin checks, and safe allowlists on payment endpoints', async () => {
  const { client } = createAdminPaymentsHarness();
  let dbCalls = 0;
  const getAdminClient = () => {
    dbCalls += 1;
    return client;
  };

  // Unauthenticated -> 401 before DB client instantiation
  const r401List = await handleAdminPaymentsGet(new URLSearchParams(), {
    verifyAdmin: async () => ({ status: 'unauthenticated' }),
    getAdminClient,
  });
  const r401Ref = await handleAdminRefundCreatePost(
    TX_PAID_ID,
    { amountPaise: 10000, reason: 'Cancel request', confirmed: true },
    { verifyAdmin: async () => ({ status: 'unauthenticated' }), getAdminClient }
  );
  assert.equal(r401List.status, 401);
  assert.equal(r401Ref.status, 401);

  // Authenticated non-admin -> 403 before DB client instantiation
  const r403Detail = await handleAdminPaymentDetailGet(TX_PAID_ID, {
    verifyAdmin: async () => ({ status: 'forbidden', userId: 'cust-1' }),
    getAdminClient,
  });
  const r403Cancel = await handleAdminUnpaidCancelPost(ORD_UNPAID_ID, {}, {
    verifyAdmin: async () => ({ status: 'forbidden', userId: 'cust-1' }),
    getAdminClient,
  });
  assert.equal(r403Detail.status, 403);
  assert.equal(r403Cancel.status, 403);
  assert.equal(dbCalls, 0);

  // Cross-site CSRF blocked on mutation endpoints
  const r403Csrf = await handleAdminRefundCreatePost(
    TX_PAID_ID,
    { amountPaise: 10000, reason: 'Cancel request', confirmed: true },
    {
      verifyAdmin: async () => ({ status: 'authorized', userId: ADMIN_ID }),
      getAdminClient,
      originHeader: 'https://evil.example',
      hostHeader: 'localhost:3000',
      secFetchSiteHeader: 'cross-site',
    }
  );
  assert.equal(r403Csrf.status, 403);

  // Payment list & detail never leak razorpay_signature or gateway_response
  const list200 = await fetchAdminPayments(client, { anomaliesOnly: false });
  assert.equal(list200.payments.length, 2);
  const rawListEntry = list200.payments[0] as unknown as Record<string, unknown>;
  assert.equal('razorpay_signature' in rawListEntry, false);
  assert.equal('gateway_response' in rawListEntry, false);

  const detail200 = await fetchAdminPaymentDetail(client, TX_PAID_ID, {});
  const rawDetailTx = detail200.payment as unknown as Record<string, unknown>;
  assert.equal('razorpay_signature' in rawDetailTx, false);
  assert.equal('gateway_response' in rawDetailTx, false);
  assert.equal(detail200.refundEligibility.eligible, false);
  assert.equal(detail200.refundEligibility.credentialsConfigured, false);
});

test('missing Razorpay credentials fail closed (503) BEFORE refund claims while online/COD remain disabled', async () => {
  assert.equal(COD_ORDERS_ENABLED, false);
  assert.equal(ONLINE_PAYMENTS_ENABLED, false);

  const { client, refunds, rpcCalls } = createAdminPaymentsHarness();
  const resNoCredsRefund = await handleAdminRefundCreatePost(
    TX_PAID_ID,
    { amountPaise: 15000, reason: 'Customer return', confirmed: true },
    {
      verifyAdmin: async () => ({ status: 'authorized', userId: ADMIN_ID }),
      getAdminClient: () => client,
      getRazorpayClient: () => {
        throw new Error('RAZORPAY_CREDENTIALS_MISSING');
      },
      env: {},
    }
  );
  assert.equal(resNoCredsRefund.status, 503);
  assert.equal(resNoCredsRefund.body.code, 'RAZORPAY_CREDENTIALS_MISSING');
  assert.equal(refunds.length, 0);
  assert.equal(rpcCalls.length, 0);

  const resNoCredsRec = await handleAdminPaymentReconcilePost(TX_PAID_ID, {
    verifyAdmin: async () => ({ status: 'authorized', userId: ADMIN_ID }),
    getAdminClient: () => client,
    getRazorpayClient: () => {
      throw new Error('RAZORPAY_CREDENTIALS_MISSING');
    },
  });
  assert.equal(resNoCredsRec.status, 503);
});

test('full & partial refunds enforce paise integrity, X-Refund-Idempotency, quota, confirmation, and timeout reconciliation', async () => {
  const { client, orders, txs, refunds } = createAdminPaymentsHarness();
  let sendIdemHeader = '';
  const clientWithFetch = createRazorpayClient({
    keyId: 'rzp_test_Key1234',
    keySecret: 'rzp_secret_Key567890',
    fetchImpl: async (_url, init) => {
      const headers = init?.headers as Record<string, string>;
      sendIdemHeader = headers['X-Refund-Idempotency'] || '';
      return new Response(
        JSON.stringify({
          id: 'rfnd_DirectHeader01',
          amount: 15000,
          currency: 'INR',
          payment_id: 'pay_PaidPay0001',
          status: 'processed',
        }),
        { status: 200 }
      );
    },
  });

  // 1. Missing confirmation or bad amounts rejected before refund claim
  const missingConfirm = await handleAdminRefundCreatePost(
    TX_PAID_ID,
    { amountPaise: 15000, reason: 'Customer request', confirmed: false },
    {
      verifyAdmin: async () => ({ status: 'authorized', userId: ADMIN_ID }),
      getAdminClient: () => client,
      getRazorpayClient: () => clientWithFetch,
      env: { RAZORPAY_KEY_ID: 'rzp_test_Key1234', RAZORPAY_KEY_SECRET: 'rzp_secret_Key567890' },
    }
  );
  assert.equal(missingConfirm.status, 400);
  assert.equal(missingConfirm.body.code, 'REFUND_CONFIRMATION_REQUIRED');

  const excessAmt = await handleAdminRefundCreatePost(
    TX_PAID_ID,
    { amountPaise: 99000, reason: 'Over refund', confirmed: true },
    {
      verifyAdmin: async () => ({ status: 'authorized', userId: ADMIN_ID }),
      getAdminClient: () => client,
      getRazorpayClient: () => clientWithFetch,
      env: { RAZORPAY_KEY_ID: 'rzp_test_Key1234', RAZORPAY_KEY_SECRET: 'rzp_secret_Key567890' },
    }
  );
  assert.equal(excessAmt.status, 409);
  assert.equal(excessAmt.body.code, 'REFUND_EXCEEDS_REMAINING');

  // 2. Partial refund succeeds cleanly and sends X-Refund-Idempotency header
  const partialRes = await handleAdminRefundCreatePost(
    TX_PAID_ID,
    {
      amountPaise: 15000,
      reason: 'Missing bottle in shipment',
      idempotencyKey: 'adm_ref_partial_0001',
      confirmed: true,
    },
    {
      verifyAdmin: async () => ({ status: 'authorized', userId: ADMIN_ID }),
      getAdminClient: () => client,
      getRazorpayClient: () => clientWithFetch,
      env: { RAZORPAY_KEY_ID: 'rzp_test_Key1234', RAZORPAY_KEY_SECRET: 'rzp_secret_Key567890' },
    }
  );
  assert.equal(partialRes.status, 200);
  assert.equal(sendIdemHeader, 'adm_ref_partial_0001');
  assert.equal(txs[0].status, 'partially_refunded');
  assert.equal(orders[0].payment_status, 'partially_refunded');
  assert.equal(orders[0].refunded_amount_paise, 15000);
  assert.equal(orders[0].status, 'New'); // Partial refund does NOT cancel unshipped order

  // 3. Gateway timeout leaves refund ambiguous (202, NEVER marks processed) -> retry recovers cleanly
  let timeoutOnce = true;
  const flakyGateway = createMockGateway({
    async createRefund(id, input) {
      if (timeoutOnce) {
        timeoutOnce = false;
        throw new RazorpayApiError({ message: 'Gateway read timeout', kind: 'timeout' });
      }
      return {
        id: 'rfnd_ShouldNotDoubleCall',
        amount: input.amountPaise,
        currency: 'INR',
        payment_id: id,
        status: 'processed',
      };
    },
    async fetchPaymentRefunds(payId) {
      return [
        {
          id: 'rfnd_RecoveredRem02',
          amount: 45000,
          currency: 'INR',
          payment_id: payId,
          status: 'processed',
          notes: { idempotency_key: 'adm_ref_remaining_02' },
        },
      ];
    },
  });

  const remAmbig = await handleAdminRefundCreatePost(
    TX_PAID_ID,
    {
      amountPaise: 45000,
      reason: 'Remaining cancellation refund',
      idempotencyKey: 'adm_ref_remaining_02',
      confirmed: true,
    },
    {
      verifyAdmin: async () => ({ status: 'authorized', userId: ADMIN_ID }),
      getAdminClient: () => client,
      getRazorpayClient: () => flakyGateway,
      env: { RAZORPAY_KEY_ID: 'rzp_test_Key1234', RAZORPAY_KEY_SECRET: 'rzp_secret_Key567890' },
    }
  );
  assert.equal(remAmbig.status, 202);
  assert.equal(remAmbig.body.code, 'REFUND_PENDING_RECONCILIATION');
  assert.equal(orders[0].payment_status, 'partially_refunded');

  // While ambiguous refund holds 45000 quota, another refund request fails quota cleanly
  const concurBlocked = await handleAdminRefundCreatePost(
    TX_PAID_ID,
    {
      amountPaise: 10000,
      reason: 'Concurrent second refund attempt',
      idempotencyKey: 'adm_ref_concurrent_99',
      confirmed: true,
    },
    {
      verifyAdmin: async () => ({ status: 'authorized', userId: ADMIN_ID }),
      getAdminClient: () => client,
      getRazorpayClient: () => flakyGateway,
      env: { RAZORPAY_KEY_ID: 'rzp_test_Key1234', RAZORPAY_KEY_SECRET: 'rzp_secret_Key567890' },
    }
  );
  assert.equal(concurBlocked.status, 409);

  // Reconcile resolves remaining refund cleanly and cancels unshipped order
  const reconciled = await handleAdminPaymentReconcilePost(TX_PAID_ID, {
    verifyAdmin: async () => ({ status: 'authorized', userId: ADMIN_ID }),
    getAdminClient: () => client,
    getRazorpayClient: () => flakyGateway,
    env: { RAZORPAY_KEY_ID: 'rzp_test_Key1234', RAZORPAY_KEY_SECRET: 'rzp_secret_Key567890' },
  });
  assert.equal(reconciled.status, 200);
  assert.equal(refunds.filter((r) => r.status === 'processed').length, 2);
  assert.equal(orders[0].payment_status, 'refunded');
  assert.equal(orders[0].status, 'Cancelled');
});

test('fulfillment protections block unpaid, manual-review, ambiguous-gateway, and unresolved-refund orders', async () => {
  const { client, orders, refunds } = createAdminPaymentsHarness();

  // Unpaid order -> blocked from Accepted; direct cancel refuses blindly without gateway verification, then succeeds with verified gateway check
  await assert.rejects(
    () => updateAdminOrderStatus(client, ORD_UNPAID_ID, { status: 'Accepted' }, { actorAdminId: ADMIN_ID }),
    /Awaiting verified Razorpay payment capture/
  );
  await assert.rejects(
    () => updateAdminOrderStatus(client, ORD_UNPAID_ID, { status: 'Cancelled' }, { actorAdminId: ADMIN_ID }),
    /Razorpay credentials are unavailable/
  );
  const cancelledUnpaid = await updateAdminOrderStatus(
    client,
    ORD_UNPAID_ID,
    { status: 'Cancelled' },
    { actorAdminId: ADMIN_ID, razorpayClient: createMockGateway() }
  );
  assert.equal(cancelledUnpaid.status, 'Cancelled');

  // Manual review duplicate capture -> blocked from advancing Accepted -> Packed
  await assert.rejects(
    () => updateAdminOrderStatus(client, ORD_REVIEW_ID, { status: 'Packed' }, { actorAdminId: ADMIN_ID }),
    /Manual payment review required/
  );

  // Ambiguous gateway attempt -> blocked from advancing New -> Accepted
  await assert.rejects(
    () => updateAdminOrderStatus(client, ORD_AMBIG_ID, { status: 'Accepted' }, { actorAdminId: ADMIN_ID }),
    /Payment gateway attempt status is ambiguous/
  );

  // Unresolved refund in flight on PAID order -> blocked from advancing
  refunds.push({
    id: 'bbbbbbbb-0000-4000-8000-999999999991',
    order_id: ORD_PAID_ID,
    payment_transaction_id: TX_PAID_ID,
    razorpay_payment_id: 'pay_PaidPay0001',
    razorpay_refund_id: null,
    idempotency_key: 'adm_ref_inflight_01',
    requested_amount_paise: 10000,
    currency: 'INR',
    status: 'pending',
    reason: 'Partial',
    created_at: new Date().toISOString(),
  });
  await assert.rejects(
    () => updateAdminOrderStatus(client, ORD_PAID_ID, { status: 'Accepted' }, { actorAdminId: ADMIN_ID }),
    /unresolved refund request is in progress/
  );

  // Direct cancel of paid order refused (must refund instead)
  await assert.rejects(
    () => updateAdminOrderStatus(client, ORD_PAID_ID, { status: 'Cancelled' }, { actorAdminId: ADMIN_ID }),
    /cannot be cancelled directly without refunding/
  );

  // Block reason utility check
  assert.ok(
    computeFulfillmentBlockReason({
      orderStatus: 'New',
      paymentStatus: 'refunded',
    })?.includes('fully refunded')
  );
  assert.equal(orders.find((o) => o.id === ORD_PAID_ID)?.status, 'New');
});

test('dashboard payment metrics accurately separate gross captured, processed refunds, net revenue, and duplicate captures', () => {
  const orderRows = [
    { payment_status: 'paid', status: 'Delivered', captured_amount_paise: 60000, refunded_amount_paise: 0, requires_manual_review: false },
    { payment_status: 'partially_refunded', status: 'Accepted', captured_amount_paise: 50000, refunded_amount_paise: 15000, requires_manual_review: false },
    { payment_status: 'refunded', status: 'Cancelled', captured_amount_paise: 30000, refunded_amount_paise: 30000, requires_manual_review: false },
    { payment_status: 'pending', status: 'New', captured_amount_paise: 0, refunded_amount_paise: 0, requires_manual_review: false },
    { payment_status: 'failed', status: 'Cancelled', captured_amount_paise: 0, refunded_amount_paise: 0, requires_manual_review: true },
  ];
  const duplicateTxRows = [
    { is_primary_settlement: false, status: 'captured', captured_amount_paise: 60000, refunded_amount_paise: 0 },
  ];

  const metrics = computeDashboardPaymentBreakdown(orderRows, duplicateTxRows);
  assert.equal(metrics.grossCapturedPayments, 1400); // 600 + 500 + 300 (excludes pending/failed and duplicate 600!)
  assert.equal(metrics.processedRefundsTotal, 450); // 150 + 300
  assert.equal(metrics.netCapturedRevenue, 950); // 1400 - 450
  assert.equal(metrics.paidOrders, 1);
  assert.equal(metrics.partiallyRefundedOrders, 1);
  assert.equal(metrics.refundedOrders, 1);
  assert.equal(metrics.pendingPaymentOrders, 1);
  assert.equal(metrics.failedPayments, 1);
  assert.equal(metrics.manualReviewOrders, 1);
  assert.equal(metrics.duplicateCaptureCount, 1);
  assert.equal(metrics.duplicateCaptureAmount, 600);

  assert.equal(isOrderRevenueEligible({ status: 'Accepted', payment_status: 'partially_refunded' }), true);
  assert.equal(computeDashboardRevenue(orderRows), 950);
});
