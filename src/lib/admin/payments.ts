import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AdminOrderStatus, AdminPaymentStatus } from '@/lib/admin/dashboard';
import {
  UNRESOLVED_REFUND_STATUSES,
  computeFulfillmentBlockReason,
  isValidOrderUuid,
} from '@/lib/admin/orders';
import type { AdminRouteAuthResult, AdminRouteResponsePayload } from '@/lib/admin/products';
import { validateCheckoutOrigin } from '@/lib/checkout/orders';
import {
  RazorpayApiError,
  hasRazorpayCredentialsConfigured,
  isValidRazorpayOrderId,
  isValidRazorpayPaymentId,
  isValidRazorpayRefundId,
  normalizeRazorpayNotes,
  type RazorpayClient,
  type RazorpayRefundEntity,
} from '@/lib/payments/razorpay-client';
import { verifyOrderSafeToCancelAtGateway } from '@/lib/payments/razorpay-service';
import { executeRazorpayRefund } from '@/lib/payments/reconciliation';

export type AdminTransactionStatusFilter =
  | 'all'
  | 'created'
  | 'authorized'
  | 'captured'
  | 'failed'
  | 'partially_refunded'
  | 'refunded';

export const TRANSACTION_STATUS_VALUES: Exclude<AdminTransactionStatusFilter, 'all'>[] = [
  'created',
  'authorized',
  'captured',
  'failed',
  'partially_refunded',
  'refunded',
];

const ACTIVE_COMMITTED_REFUND_STATUSES = new Set([
  'requested',
  'submitting',
  'reconciling',
  'pending',
  'ambiguous',
  'processed',
]);

export interface AdminPaymentsQueryParams {
  page?: number;
  pageSize?: number;
  search?: string;
  status?: AdminTransactionStatusFilter;
  dateFrom?: string;
  dateTo?: string;
  anomaliesOnly?: boolean;
}

export interface AdminPaymentListItem {
  id: string;
  order_id: string;
  order_number: string;
  customer_name: string;
  payment_method: string | null;
  order_total_amount: number;
  amount: number;
  amount_paise: number;
  captured_amount_paise: number;
  refunded_amount_paise: number;
  pending_refund_paise: number;
  available_refundable_paise: number;
  currency: string;
  tx_status: Exclude<AdminTransactionStatusFilter, 'all'>;
  order_payment_status: AdminPaymentStatus;
  order_status: AdminOrderStatus;
  razorpay_order_id: string | null;
  razorpay_payment_id: string | null;
  is_primary_settlement: boolean;
  reconciliation_status: string;
  requires_manual_review: boolean;
  manual_review_reason: string | null;
  verification_source: string | null;
  signature_verified: boolean;
  payment_date: string;
  created_at: string;
  updated_at: string;
}

export interface AdminPaymentsListResult {
  payments: AdminPaymentListItem[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  credentialsConfigured: boolean;
}

export interface AdminRefundRecord {
  id: string;
  order_id: string;
  payment_transaction_id: string;
  razorpay_payment_id: string;
  razorpay_refund_id: string | null;
  idempotency_key: string;
  requested_amount_paise: number;
  currency: string;
  status: string;
  reason: string | null;
  requested_by: string | null;
  gateway_error_code: string | null;
  gateway_error_description: string | null;
  processed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface AdminGatewayAttemptSummary {
  id: string;
  attempt_number: number;
  receipt: string;
  razorpay_order_id: string | null;
  amount_paise: number;
  currency: string;
  status: string;
  is_active: boolean;
  reconcile_count: number;
  last_reconciled_at: string | null;
  error_code: string | null;
  error_description: string | null;
  created_at: string;
}

export interface AdminAuditLogSummary {
  id: string;
  event_type: string;
  actor_type: string;
  details: Record<string, unknown>;
  created_at: string;
}

export interface AdminPaymentDetailResult {
  payment: AdminPaymentListItem & {
    error_code: string | null;
    error_description: string | null;
    authorized_at: string | null;
    captured_at: string | null;
    failed_at: string | null;
  };
  order: {
    id: string;
    order_number: string;
    customer_name: string;
    status: AdminOrderStatus;
    payment_status: AdminPaymentStatus;
    reservation_status: string;
    gateway_order_state: string;
    active_razorpay_order_id: string | null;
    total_amount: number;
    amount_paise: number;
    captured_amount_paise: number;
    refunded_amount_paise: number;
    requires_manual_review: boolean;
    manual_review_reason: string | null;
    cancellation_source: string | null;
    cancellation_reason: string | null;
    fulfillment_block_reason: string | null;
    paid_at: string | null;
    cancelled_at: string | null;
    created_at: string;
    updated_at: string;
  };
  refunds: AdminRefundRecord[];
  gatewayAttempts: AdminGatewayAttemptSummary[];
  auditLogs: AdminAuditLogSummary[];
  refundEligibility: {
    eligible: boolean;
    originalCapturedPaise: number;
    processedRefundsPaise: number;
    pendingRefundsPaise: number;
    remainingRefundablePaise: number;
    credentialsConfigured: boolean;
    unavailableReason: string | null;
  };
}

export class AdminPaymentError extends Error {
  public statusCode: number;
  public code?: string;

  constructor(message: string, statusCode = 400, code?: string) {
    super(message);
    this.name = 'AdminPaymentError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

const TX_SAFE_SELECT =
  'id, order_id, order_number, gateway, razorpay_order_id, razorpay_payment_id, amount, amount_paise, captured_amount_paise, refunded_amount_paise, currency, status, payment_method, attempt_number, verification_source, signature_verified, is_primary_settlement, error_code, error_description, authorized_at, captured_at, failed_at, created_at';

const ORDER_JOIN_SAFE_SELECT =
  'id, order_number, customer_name, status, payment_status, reservation_status, gateway_order_state, active_razorpay_order_id, total_amount, amount_paise, captured_amount_paise, refunded_amount_paise, requires_manual_review, manual_review_reason, cancellation_source, cancellation_reason, paid_at, cancelled_at, created_at, updated_at';

const REFUND_SAFE_SELECT =
  'id, order_id, payment_transaction_id, razorpay_payment_id, razorpay_refund_id, idempotency_key, requested_amount_paise, currency, status, reason, requested_by, gateway_error_code, gateway_error_description, processed_at, created_at, updated_at';

const ATTEMPT_SAFE_SELECT =
  'id, attempt_number, receipt, razorpay_order_id, amount_paise, currency, status, is_active, reconcile_count, last_reconciled_at, error_code, error_description, created_at';

const AUDIT_SAFE_SELECT = 'id, event_type, actor_type, details, created_at';

export function deriveReconciliationStatus(params: {
  txStatus: string;
  isPrimarySettlement: boolean;
  requiresManualReview: boolean;
  hasPendingRefund: boolean;
  gatewayOrderState: string;
}): string {
  if (!params.isPrimarySettlement && ['captured', 'partially_refunded', 'refunded'].includes(params.txStatus)) {
    return params.txStatus === 'refunded' ? 'Excess Refunded' : 'Duplicate Capture';
  }
  if (params.requiresManualReview) {
    return 'Manual Review';
  }
  if (params.hasPendingRefund) {
    return 'Refund Pending';
  }
  if (params.gatewayOrderState === 'ambiguous' || params.gatewayOrderState === 'creating') {
    return 'Ambiguous Attempt';
  }
  if (params.txStatus === 'captured') return 'Settled';
  if (params.txStatus === 'authorized') return 'Authorized Only';
  if (params.txStatus === 'partially_refunded') return 'Partially Refunded';
  if (params.txStatus === 'refunded') return 'Refunded';
  if (params.txStatus === 'failed') return 'Failed';
  return 'Pending Payment';
}

function normalizeDateBoundary(raw: string | undefined, endOfDay: boolean): string | null {
  const clean = (raw || '').trim();
  if (!clean || !/^\d{4}-\d{2}-\d{2}$/.test(clean)) return null;
  const iso = `${clean}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`;
  return Number.isFinite(Date.parse(iso)) ? iso : null;
}

export async function fetchAdminPayments(
  adminClient: SupabaseClient,
  params: AdminPaymentsQueryParams = {},
  env: Record<string, string | undefined> = process.env
): Promise<AdminPaymentsListResult> {
  const pageSize = Math.min(Math.max(1, Math.floor(params.pageSize ?? 20)), 100);
  const requestedPage = Math.max(1, Math.floor(params.page ?? 1));
  const search = (params.search || '').trim();
  const status =
    params.status && params.status !== 'all' && TRANSACTION_STATUS_VALUES.includes(params.status)
      ? params.status
      : 'all';
  const dateFromIso = normalizeDateBoundary(params.dateFrom, false);
  const dateToIso = normalizeDateBoundary(params.dateTo, true);
  const anomaliesOnly = Boolean(params.anomaliesOnly);

  let matchedOrderIds: string[] | null = null;
  if (search) {
    const safeTerm = search.replace(/[%_,()]/g, '').trim();
    if (safeTerm) {
      const { data: ordHits } = await adminClient
        .from('orders')
        .select('id')
        .or(`order_number.ilike.%${safeTerm}%,customer_name.ilike.%${safeTerm}%`)
        .limit(100);
      matchedOrderIds = (ordHits || []).map((r) => String(r.id));
    }
  }

  let anomalyOrderIds: string[] | null = null;
  if (anomaliesOnly) {
    const { data: reviewOrders } = await adminClient
      .from('orders')
      .select('id')
      .eq('requires_manual_review', true)
      .limit(200);
    anomalyOrderIds = (reviewOrders || []).map((r) => String(r.id));
  }

  const buildQuery = (from: number, to: number) => {
    let q = adminClient.from('payment_transactions').select(TX_SAFE_SELECT, { count: 'exact' });

    if (status !== 'all') {
      q = q.eq('status', status);
    }
    if (dateFromIso) {
      q = q.gte('created_at', dateFromIso);
    }
    if (dateToIso) {
      q = q.lte('created_at', dateToIso);
    }
    if (anomaliesOnly) {
      if (anomalyOrderIds && anomalyOrderIds.length > 0) {
        q = q.or(`is_primary_settlement.eq.false,order_id.in.(${anomalyOrderIds.join(',')})`);
      } else {
        q = q.eq('is_primary_settlement', false);
      }
    }
    if (search) {
      const safeTerm = search.replace(/[%_,()]/g, '').trim();
      if (safeTerm) {
        const clauses = [
          `order_number.ilike.%${safeTerm}%`,
          `razorpay_order_id.ilike.%${safeTerm}%`,
          `razorpay_payment_id.ilike.%${safeTerm}%`,
        ];
        if (isValidOrderUuid(safeTerm)) {
          clauses.push(`id.eq.${safeTerm}`, `order_id.eq.${safeTerm}`);
        }
        if (matchedOrderIds && matchedOrderIds.length > 0) {
          clauses.push(`order_id.in.(${matchedOrderIds.join(',')})`);
        }
        q = q.or(clauses.join(','));
      }
    }

    return q.order('created_at', { ascending: false }).range(from, to);
  };

  const from = (requestedPage - 1) * pageSize;
  const to = from + pageSize - 1;
  const txRes = await buildQuery(from, to);
  if (txRes.error) {
    throw new AdminPaymentError(`Failed to load payments: ${txRes.error.message}`, 500);
  }

  const totalCount = txRes.count ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const clampedPage = Math.min(requestedPage, totalPages);

  let rows = txRes.data || [];
  if (requestedPage > totalPages && totalCount > 0) {
    const cFrom = (clampedPage - 1) * pageSize;
    const clampedRes = await buildQuery(cFrom, cFrom + pageSize - 1);
    if (clampedRes.error) {
      throw new AdminPaymentError(`Failed to load payments: ${clampedRes.error.message}`, 500);
    }
    rows = clampedRes.data || [];
  }

  const orderIds = Array.from(new Set(rows.map((r) => String(r.order_id))));
  const txIds = rows.map((r) => String(r.id));

  const [ordersRes, refundsRes] =
    orderIds.length > 0
      ? await Promise.all([
          adminClient.from('orders').select(ORDER_JOIN_SAFE_SELECT).in('id', orderIds),
          adminClient
            .from('payment_refunds')
            .select('payment_transaction_id, requested_amount_paise, status')
            .in('payment_transaction_id', txIds),
        ])
      : [{ data: [], error: null }, { data: [], error: null }];

  if (ordersRes.error) {
    throw new AdminPaymentError(`Failed to load linked orders: ${ordersRes.error.message}`, 500);
  }

  const orderMap = new Map<string, Record<string, unknown>>(
    (ordersRes.data || []).map((o) => [String(o.id), o as unknown as Record<string, unknown>])
  );

  const pendingByTx = new Map<string, number>();
  const committedByTx = new Map<string, number>();
  for (const ref of refundsRes.data || []) {
    const txId = String(ref.payment_transaction_id);
    const st = String(ref.status || '');
    const amt = Math.max(0, Number(ref.requested_amount_paise ?? 0));
    if (ACTIVE_COMMITTED_REFUND_STATUSES.has(st)) {
      committedByTx.set(txId, (committedByTx.get(txId) ?? 0) + amt);
    }
    if (UNRESOLVED_REFUND_STATUSES.has(st)) {
      pendingByTx.set(txId, (pendingByTx.get(txId) ?? 0) + amt);
    }
  }

  const payments: AdminPaymentListItem[] = rows.map((rawTx) => {
    const tx = rawTx as unknown as Record<string, unknown>;
    const txId = String(tx.id);
    const order = orderMap.get(String(tx.order_id)) || {};
    const capturedPaise = Math.max(0, Number(tx.captured_amount_paise ?? 0));
    const refundedPaise = Math.max(0, Number(tx.refunded_amount_paise ?? 0));
    const pendingPaise = pendingByTx.get(txId) ?? 0;
    const committedPaise = Math.max(refundedPaise + pendingPaise, committedByTx.get(txId) ?? 0);
    const availableRefundablePaise =
      capturedPaise > 0 ? Math.max(0, capturedPaise - committedPaise) : 0;
    const requiresManualReview = Boolean(order.requires_manual_review);
    const isPrimary = Boolean(tx.is_primary_settlement);
    const txStatus = String(tx.status || 'created') as AdminPaymentListItem['tx_status'];

    return {
      id: txId,
      order_id: String(tx.order_id),
      order_number: String(order.order_number || tx.order_number || ''),
      customer_name: String(order.customer_name || 'Customer'),
      payment_method: tx.payment_method != null ? String(tx.payment_method) : null,
      order_total_amount: Number(order.total_amount ?? tx.amount ?? 0),
      amount: Number(tx.amount ?? 0),
      amount_paise: Number(tx.amount_paise ?? Math.round(Number(tx.amount ?? 0) * 100)),
      captured_amount_paise: capturedPaise,
      refunded_amount_paise: refundedPaise,
      pending_refund_paise: pendingPaise,
      available_refundable_paise: availableRefundablePaise,
      currency: String(tx.currency || 'INR'),
      tx_status: txStatus,
      order_payment_status: String(order.payment_status || 'pending') as AdminPaymentStatus,
      order_status: String(order.status || 'New') as AdminOrderStatus,
      razorpay_order_id: tx.razorpay_order_id != null ? String(tx.razorpay_order_id) : null,
      razorpay_payment_id: tx.razorpay_payment_id != null ? String(tx.razorpay_payment_id) : null,
      is_primary_settlement: isPrimary,
      reconciliation_status: deriveReconciliationStatus({
        txStatus,
        isPrimarySettlement: isPrimary,
        requiresManualReview,
        hasPendingRefund: pendingPaise > 0,
        gatewayOrderState: String(order.gateway_order_state || 'none'),
      }),
      requires_manual_review: requiresManualReview,
      manual_review_reason:
        order.manual_review_reason != null ? String(order.manual_review_reason) : null,
      verification_source:
        tx.verification_source != null ? String(tx.verification_source) : null,
      signature_verified: Boolean(tx.signature_verified),
      payment_date: String(tx.captured_at || tx.authorized_at || tx.created_at),
      created_at: String(tx.created_at),
      updated_at: String(order.updated_at || tx.created_at),
    };
  });

  return {
    payments,
    totalCount,
    page: clampedPage,
    pageSize,
    totalPages,
    credentialsConfigured: hasRazorpayCredentialsConfigured(env),
  };
}

export async function fetchAdminPaymentDetail(
  adminClient: SupabaseClient,
  paymentTxId: string,
  env: Record<string, string | undefined> = process.env
): Promise<AdminPaymentDetailResult> {
  if (!isValidOrderUuid(paymentTxId)) {
    throw new AdminPaymentError('Invalid payment transaction ID.', 400);
  }

  const { data: rawTx, error: txErr } = await adminClient
    .from('payment_transactions')
    .select(TX_SAFE_SELECT)
    .eq('id', paymentTxId)
    .maybeSingle();

  if (txErr) {
    throw new AdminPaymentError(`Failed to load payment detail: ${txErr.message}`, 500);
  }
  if (!rawTx) {
    throw new AdminPaymentError('Payment transaction not found.', 404);
  }

  const tx = rawTx as unknown as Record<string, unknown>;
  const orderId = String(tx.order_id);

  const [orderRes, refundsRes, attemptsRes, auditRes] = await Promise.all([
    adminClient.from('orders').select(ORDER_JOIN_SAFE_SELECT).eq('id', orderId).maybeSingle(),
    adminClient
      .from('payment_refunds')
      .select(REFUND_SAFE_SELECT)
      .eq('payment_transaction_id', paymentTxId)
      .order('created_at', { ascending: false }),
    adminClient
      .from('razorpay_order_attempts')
      .select(ATTEMPT_SAFE_SELECT)
      .eq('order_id', orderId)
      .order('attempt_number', { ascending: false }),
    adminClient
      .from('order_lifecycle_audit_logs')
      .select(AUDIT_SAFE_SELECT)
      .eq('order_id', orderId)
      .order('created_at', { ascending: false })
      .limit(30),
  ]);

  if (orderRes.error || !orderRes.data) {
    throw new AdminPaymentError('Linked order record could not be loaded.', 404);
  }
  if (refundsRes.error) {
    throw new AdminPaymentError(`Failed to load refund history: ${refundsRes.error.message}`, 500);
  }

  const order = orderRes.data as unknown as Record<string, unknown>;
  const refunds: AdminRefundRecord[] = (refundsRes.data || []).map((r) => ({
    id: String(r.id),
    order_id: String(r.order_id),
    payment_transaction_id: String(r.payment_transaction_id),
    razorpay_payment_id: String(r.razorpay_payment_id),
    razorpay_refund_id: r.razorpay_refund_id != null ? String(r.razorpay_refund_id) : null,
    idempotency_key: String(r.idempotency_key),
    requested_amount_paise: Number(r.requested_amount_paise ?? 0),
    currency: String(r.currency || 'INR'),
    status: String(r.status || 'requested'),
    reason: r.reason != null ? String(r.reason) : null,
    requested_by: r.requested_by != null ? String(r.requested_by) : null,
    gateway_error_code: r.gateway_error_code != null ? String(r.gateway_error_code) : null,
    gateway_error_description:
      r.gateway_error_description != null ? String(r.gateway_error_description) : null,
    processed_at: r.processed_at != null ? String(r.processed_at) : null,
    created_at: String(r.created_at),
    updated_at: String(r.updated_at || r.created_at),
  }));

  const pendingRefundsPaise = refunds
    .filter((r) => UNRESOLVED_REFUND_STATUSES.has(r.status))
    .reduce((sum, r) => sum + r.requested_amount_paise, 0);

  const processedRefundsPaise = refunds
    .filter((r) => r.status === 'processed')
    .reduce((sum, r) => sum + r.requested_amount_paise, 0);

  const capturedPaise = Math.max(0, Number(tx.captured_amount_paise ?? 0));
  const effectiveProcessedPaise = Math.max(
    processedRefundsPaise,
    Number(tx.refunded_amount_paise ?? 0)
  );
  const remainingRefundablePaise =
    capturedPaise > 0
      ? Math.max(0, capturedPaise - effectiveProcessedPaise - pendingRefundsPaise)
      : 0;

  const credentialsConfigured = hasRazorpayCredentialsConfigured(env);
  const hasRazorpayPayId = isValidRazorpayPaymentId(tx.razorpay_payment_id);
  const txStatus = String(tx.status || 'created') as AdminPaymentListItem['tx_status'];
  const isCapturedEligible =
    hasRazorpayPayId &&
    capturedPaise > 0 &&
    (txStatus === 'captured' || txStatus === 'partially_refunded');

  let unavailableReason: string | null = null;
  if (!credentialsConfigured) {
    unavailableReason =
      'Razorpay API credentials are not configured yet. Refund initiation is disabled until merchant keys are set.';
  } else if (!isCapturedEligible || remainingRefundablePaise <= 0) {
    unavailableReason =
      capturedPaise <= 0 || !hasRazorpayPayId
        ? 'Only verified captured Razorpay payments can be refunded.'
        : 'No remaining refundable balance is available (all captured funds are refunded or pending refund).';
  }

  const fulfillmentBlockReason = computeFulfillmentBlockReason({
    orderStatus: String(order.status || 'New') as AdminOrderStatus,
    paymentStatus: String(order.payment_status || 'pending') as AdminPaymentStatus,
    reservationStatus: String(order.reservation_status || 'none'),
    gatewayOrderState: String(order.gateway_order_state || 'none'),
    requiresManualReview: Boolean(order.requires_manual_review),
    manualReviewReason:
      order.manual_review_reason != null ? String(order.manual_review_reason) : null,
    hasUnresolvedRefund: pendingRefundsPaise > 0,
  });

  const isPrimary = Boolean(tx.is_primary_settlement);
  const requiresManualReview = Boolean(order.requires_manual_review);

  return {
    payment: {
      id: String(tx.id),
      order_id: orderId,
      order_number: String(order.order_number || tx.order_number || ''),
      customer_name: String(order.customer_name || 'Customer'),
      payment_method: tx.payment_method != null ? String(tx.payment_method) : null,
      order_total_amount: Number(order.total_amount ?? tx.amount ?? 0),
      amount: Number(tx.amount ?? 0),
      amount_paise: Number(tx.amount_paise ?? Math.round(Number(tx.amount ?? 0) * 100)),
      captured_amount_paise: capturedPaise,
      refunded_amount_paise: effectiveProcessedPaise,
      pending_refund_paise: pendingRefundsPaise,
      available_refundable_paise: remainingRefundablePaise,
      currency: String(tx.currency || 'INR'),
      tx_status: txStatus,
      order_payment_status: String(order.payment_status || 'pending') as AdminPaymentStatus,
      order_status: String(order.status || 'New') as AdminOrderStatus,
      razorpay_order_id: tx.razorpay_order_id != null ? String(tx.razorpay_order_id) : null,
      razorpay_payment_id: tx.razorpay_payment_id != null ? String(tx.razorpay_payment_id) : null,
      is_primary_settlement: isPrimary,
      reconciliation_status: deriveReconciliationStatus({
        txStatus,
        isPrimarySettlement: isPrimary,
        requiresManualReview,
        hasPendingRefund: pendingRefundsPaise > 0,
        gatewayOrderState: String(order.gateway_order_state || 'none'),
      }),
      requires_manual_review: requiresManualReview,
      manual_review_reason:
        order.manual_review_reason != null ? String(order.manual_review_reason) : null,
      verification_source:
        tx.verification_source != null ? String(tx.verification_source) : null,
      signature_verified: Boolean(tx.signature_verified),
      payment_date: String(tx.captured_at || tx.authorized_at || tx.created_at),
      created_at: String(tx.created_at),
      updated_at: String(order.updated_at || tx.created_at),
      error_code: tx.error_code != null ? String(tx.error_code) : null,
      error_description: tx.error_description != null ? String(tx.error_description) : null,
      authorized_at: tx.authorized_at != null ? String(tx.authorized_at) : null,
      captured_at: tx.captured_at != null ? String(tx.captured_at) : null,
      failed_at: tx.failed_at != null ? String(tx.failed_at) : null,
    },
    order: {
      id: String(order.id),
      order_number: String(order.order_number),
      customer_name: String(order.customer_name || ''),
      status: String(order.status || 'New') as AdminOrderStatus,
      payment_status: String(order.payment_status || 'pending') as AdminPaymentStatus,
      reservation_status: String(order.reservation_status || 'none'),
      gateway_order_state: String(order.gateway_order_state || 'none'),
      active_razorpay_order_id:
        order.active_razorpay_order_id != null ? String(order.active_razorpay_order_id) : null,
      total_amount: Number(order.total_amount ?? 0),
      amount_paise: Number(order.amount_paise ?? 0),
      captured_amount_paise: Number(order.captured_amount_paise ?? 0),
      refunded_amount_paise: Number(order.refunded_amount_paise ?? 0),
      requires_manual_review: requiresManualReview,
      manual_review_reason:
        order.manual_review_reason != null ? String(order.manual_review_reason) : null,
      cancellation_source:
        order.cancellation_source != null ? String(order.cancellation_source) : null,
      cancellation_reason:
        order.cancellation_reason != null ? String(order.cancellation_reason) : null,
      fulfillment_block_reason: fulfillmentBlockReason,
      paid_at: order.paid_at != null ? String(order.paid_at) : null,
      cancelled_at: order.cancelled_at != null ? String(order.cancelled_at) : null,
      created_at: String(order.created_at),
      updated_at: String(order.updated_at || order.created_at),
    },
    refunds,
    gatewayAttempts:
      !attemptsRes.error && Array.isArray(attemptsRes.data)
        ? attemptsRes.data.map((a) => ({
            id: String(a.id),
            attempt_number: Number(a.attempt_number),
            receipt: String(a.receipt),
            razorpay_order_id: a.razorpay_order_id != null ? String(a.razorpay_order_id) : null,
            amount_paise: Number(a.amount_paise ?? 0),
            currency: String(a.currency || 'INR'),
            status: String(a.status),
            is_active: Boolean(a.is_active),
            reconcile_count: Number(a.reconcile_count ?? 0),
            last_reconciled_at: a.last_reconciled_at != null ? String(a.last_reconciled_at) : null,
            error_code: a.error_code != null ? String(a.error_code) : null,
            error_description: a.error_description != null ? String(a.error_description) : null,
            created_at: String(a.created_at),
          }))
        : [],
    auditLogs:
      !auditRes.error && Array.isArray(auditRes.data)
        ? auditRes.data.map((l) => ({
            id: String(l.id),
            event_type: String(l.event_type),
            actor_type: String(l.actor_type),
            details:
              l.details && typeof l.details === 'object' && !Array.isArray(l.details)
                ? (l.details as Record<string, unknown>)
                : {},
            created_at: String(l.created_at),
          }))
        : [],
    refundEligibility: {
      eligible: credentialsConfigured && isCapturedEligible && remainingRefundablePaise > 0,
      originalCapturedPaise: capturedPaise,
      processedRefundsPaise: effectiveProcessedPaise,
      pendingRefundsPaise,
      remainingRefundablePaise,
      credentialsConfigured,
      unavailableReason,
    },
  };
}

export interface AdminPaymentsRouteDeps {
  verifyAdmin: () => Promise<AdminRouteAuthResult>;
  getAdminClient: () => SupabaseClient;
  getRazorpayClient?: () => RazorpayClient;
  originHeader?: string | null;
  hostHeader?: string | null;
  secFetchSiteHeader?: string | null;
  siteUrlEnv?: string;
  isProduction?: boolean;
  env?: Record<string, string | undefined>;
}

export async function handleAdminPaymentsGet(
  searchParams: URLSearchParams,
  deps: AdminPaymentsRouteDeps
): Promise<AdminRouteResponsePayload> {
  try {
    const auth = await deps.verifyAdmin();
    if (auth.status === 'unauthenticated') {
      return { status: 401, body: { error: 'Authentication required' } };
    }
    if (auth.status === 'forbidden') {
      return { status: 403, body: { error: 'Administrative access required' } };
    }

    const page = Number(searchParams.get('page') || '1');
    const pageSize = Number(searchParams.get('pageSize') || '20');
    const search = searchParams.get('search') || '';
    const rawStatus = searchParams.get('status') || 'all';
    const dateFrom = searchParams.get('dateFrom') || undefined;
    const dateTo = searchParams.get('dateTo') || undefined;
    const anomaliesOnly = searchParams.get('anomaliesOnly') === 'true';

    const status: AdminTransactionStatusFilter =
      rawStatus !== 'all' &&
      TRANSACTION_STATUS_VALUES.includes(rawStatus as Exclude<AdminTransactionStatusFilter, 'all'>)
        ? (rawStatus as Exclude<AdminTransactionStatusFilter, 'all'>)
        : 'all';

    const adminClient = deps.getAdminClient();
    const data = await fetchAdminPayments(
      adminClient,
      { page, pageSize, search, status, dateFrom, dateTo, anomaliesOnly },
      deps.env
    );
    return { status: 200, body: data as unknown as Record<string, unknown> };
  } catch (err) {
    const status = err instanceof AdminPaymentError ? err.statusCode : 500;
    const message = err instanceof Error ? err.message : 'Failed to load payments.';
    console.error('[GET /api/admin/payments error]:', message);
    return { status, body: { error: message } };
  }
}

export async function handleAdminPaymentDetailGet(
  paymentTxId: string,
  deps: AdminPaymentsRouteDeps
): Promise<AdminRouteResponsePayload> {
  try {
    const auth = await deps.verifyAdmin();
    if (auth.status === 'unauthenticated') {
      return { status: 401, body: { error: 'Authentication required' } };
    }
    if (auth.status === 'forbidden') {
      return { status: 403, body: { error: 'Administrative access required' } };
    }

    const adminClient = deps.getAdminClient();
    const detail = await fetchAdminPaymentDetail(adminClient, paymentTxId, deps.env);
    return { status: 200, body: detail as unknown as Record<string, unknown> };
  } catch (err) {
    const status = err instanceof AdminPaymentError ? err.statusCode : 500;
    const message = err instanceof Error ? err.message : 'Failed to load payment details.';
    console.error('[GET /api/admin/payments/[id] error]:', message);
    return { status, body: { error: message } };
  }
}

/**
 * Initiates or reconciles a full or partial Razorpay refund using atomic SQL RPCs.
 * Fails closed BEFORE creating any refund claim if credentials are unavailable.
 */
export async function handleAdminRefundCreatePost(
  paymentTxId: string,
  rawBody: unknown,
  deps: AdminPaymentsRouteDeps
): Promise<AdminRouteResponsePayload> {
  try {
    const auth = await deps.verifyAdmin();
    if (auth.status === 'unauthenticated') {
      return { status: 401, body: { error: 'Authentication required' } };
    }
    if (auth.status === 'forbidden') {
      return { status: 403, body: { error: 'Administrative access required' } };
    }

    const originCheck = validateCheckoutOrigin({
      originHeader: deps.originHeader ?? null,
      hostHeader: deps.hostHeader ?? null,
      secFetchSiteHeader: deps.secFetchSiteHeader ?? null,
      siteUrlEnv: deps.siteUrlEnv,
      isProduction: deps.isProduction,
    });
    if (!originCheck.ok) {
      return { status: 403, body: { error: originCheck.error } };
    }

    if (!isValidOrderUuid(paymentTxId)) {
      return { status: 400, body: { error: 'Invalid payment transaction ID.' } };
    }

    let razorpayClient: RazorpayClient;
    try {
      if (!deps.getRazorpayClient) {
        throw new Error('RAZORPAY_CREDENTIALS_MISSING');
      }
      razorpayClient = deps.getRazorpayClient();
    } catch {
      return {
        status: 503,
        body: {
          code: 'RAZORPAY_CREDENTIALS_MISSING',
          error:
            'Razorpay merchant credentials are not configured yet. Refund initiation is disabled until live or test Razorpay keys are set.',
        },
      };
    }

    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return { status: 400, body: { error: 'Invalid refund request body.' } };
    }

    const input = rawBody as Record<string, unknown>;
    if (input.confirmed !== true) {
      return {
        status: 400,
        body: {
          code: 'REFUND_CONFIRMATION_REQUIRED',
          error: 'Explicit refund confirmation is required before submitting.',
        },
      };
    }

    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (reason.length < 5 || reason.length > 300) {
      return {
        status: 400,
        body: { error: 'A clear refund reason between 5 and 300 characters is required.' },
      };
    }

    const amountPaise = Number(input.amountPaise);
    if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0 || amountPaise > 1_000_000_000) {
      return {
        status: 400,
        body: { error: 'Refund amount must be a positive integer in paise.' },
      };
    }

    const rawIdem = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
    const idempotencyKey = rawIdem || `adm_ref_${crypto.randomUUID().replace(/-/g, '')}`;
    if (!/^[A-Za-z0-9_-]{10,128}$/.test(idempotencyKey)) {
      return {
        status: 400,
        body: {
          error:
            'Refund idempotency key must be 10-128 characters using letters, numbers, hyphens, or underscores.',
        },
      };
    }

    const actorAdminId = auth.user?.id ?? auth.userId ?? null;
    if (!actorAdminId) {
      return { status: 403, body: { error: 'Verified admin user ID is required.' } };
    }

    const adminClient = deps.getAdminClient();
    const detail = await fetchAdminPaymentDetail(adminClient, paymentTxId, deps.env);

    if (detail.payment.currency !== 'INR') {
      return {
        status: 409,
        body: { code: 'REFUND_CURRENCY_MISMATCH', error: 'Only INR refunds are supported.' },
      };
    }

    if (
      !detail.payment.razorpay_payment_id ||
      detail.payment.captured_amount_paise <= 0 ||
      (detail.payment.tx_status !== 'captured' &&
        detail.payment.tx_status !== 'partially_refunded')
    ) {
      return {
        status: 409,
        body: {
          code: 'REFUND_NOT_ELIGIBLE',
          error: 'Only verified captured Razorpay payments are eligible for refunds.',
        },
      };
    }

    if (amountPaise > detail.refundEligibility.remainingRefundablePaise) {
      return {
        status: 409,
        body: {
          code: 'REFUND_EXCEEDS_REMAINING',
          error: `Requested refund (${amountPaise} paise) exceeds remaining refundable balance (${detail.refundEligibility.remainingRefundablePaise} paise).`,
        },
      };
    }

    const result = await executeRazorpayRefund(
      {
        orderId: detail.order.id,
        paymentTransactionId: detail.payment.id,
        amountPaise,
        idempotencyKey,
        reason,
        actorAdminId,
        allowSystemRefund: false,
        leaseTtlSeconds: 25,
      },
      { getAdminClient: () => adminClient, razorpayClient }
    );

    const updatedDetail = await fetchAdminPaymentDetail(adminClient, paymentTxId, deps.env);

    if (result.outcome === 'IN_FLIGHT') {
      return {
        status: 409,
        body: {
          code: 'REFUND_IN_FLIGHT',
          error: 'Refund request is currently in progress. Wait briefly and refresh.',
          refundResult: result,
          detail: updatedDetail,
        },
      };
    }

    if (result.refundStatus === 'failed') {
      return {
        status: 502,
        body: {
          code: 'REFUND_GATEWAY_REJECTED',
          error: 'Razorpay rejected the refund request. No funds were marked refunded.',
          refundResult: result,
          detail: updatedDetail,
        },
      };
    }

    if (
      result.refundStatus === 'pending' ||
      result.refundStatus === 'ambiguous' ||
      result.outcome === 'AMBIGUOUS' ||
      result.outcome === 'AMBIGUOUS_NOT_FOUND'
    ) {
      return {
        status: 202,
        body: {
          code: 'REFUND_PENDING_RECONCILIATION',
          message:
            'Refund request submitted and awaiting final Razorpay settlement confirmation. Refresh/reconcile status before attempting another refund.',
          refundResult: result,
          detail: updatedDetail,
        },
      };
    }

    return {
      status: 200,
      body: {
        code: 'REFUND_PROCESSED',
        message: 'Refund confirmed as processed by Razorpay.',
        refundResult: result,
        detail: updatedDetail,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to process refund request.';
    if (err instanceof AdminPaymentError) {
      return { status: err.statusCode, body: { code: err.code, error: msg } };
    }
    if (msg.startsWith('REFUND_EXCEEDS_CAPTURED:')) {
      return { status: 409, body: { code: 'REFUND_EXCEEDS_CAPTURED', error: msg } };
    }
    if (msg.startsWith('REFUND_CONFLICT:') || msg.startsWith('REFUND_LEASE_CONFLICT:') || msg.startsWith('REFUND_FENCING_CONFLICT:')) {
      return { status: 409, body: { code: 'REFUND_CONFLICT', error: msg } };
    }
    if (msg.startsWith('REFUND_VALIDATION:')) {
      return { status: 400, body: { code: 'REFUND_VALIDATION', error: msg } };
    }
    if (msg.startsWith('REFUND_FORBIDDEN:')) {
      return { status: 403, body: { code: 'REFUND_FORBIDDEN', error: msg } };
    }
    console.error('[POST /api/admin/payments/[id]/refund error]:', msg);
    return { status: 500, body: { error: 'Unable to initiate refund right now.' } };
  }
}

/**
 * Reconciles an existing payment transaction, pending/ambiguous refunds, and gateway attempts
 * against Razorpay independently of ONLINE_PAYMENTS_ENABLED.
 */
export async function handleAdminPaymentReconcilePost(
  paymentTxId: string,
  deps: AdminPaymentsRouteDeps
): Promise<AdminRouteResponsePayload> {
  try {
    const auth = await deps.verifyAdmin();
    if (auth.status === 'unauthenticated') {
      return { status: 401, body: { error: 'Authentication required' } };
    }
    if (auth.status === 'forbidden') {
      return { status: 403, body: { error: 'Administrative access required' } };
    }

    const originCheck = validateCheckoutOrigin({
      originHeader: deps.originHeader ?? null,
      hostHeader: deps.hostHeader ?? null,
      secFetchSiteHeader: deps.secFetchSiteHeader ?? null,
      siteUrlEnv: deps.siteUrlEnv,
      isProduction: deps.isProduction,
    });
    if (!originCheck.ok) {
      return { status: 403, body: { error: originCheck.error } };
    }

    if (!isValidOrderUuid(paymentTxId)) {
      return { status: 400, body: { error: 'Invalid payment transaction ID.' } };
    }

    let razorpayClient: RazorpayClient;
    try {
      if (!deps.getRazorpayClient) {
        throw new Error('RAZORPAY_CREDENTIALS_MISSING');
      }
      razorpayClient = deps.getRazorpayClient();
    } catch {
      return {
        status: 503,
        body: {
          code: 'RAZORPAY_CREDENTIALS_MISSING',
          error: 'Razorpay credentials are not configured yet. Gateway status refresh is unavailable.',
        },
      };
    }

    const adminClient = deps.getAdminClient();
    const detail = await fetchAdminPaymentDetail(adminClient, paymentTxId, deps.env);

    // 1. Refresh gateway payment status if payment_id exists
    let paymentSynced = false;
    if (isValidRazorpayPaymentId(detail.payment.razorpay_payment_id)) {
      const gwPayment = await razorpayClient.fetchPayment(detail.payment.razorpay_payment_id);
      const gwStatus = String(gwPayment.status || '').toLowerCase();
      if (
        isValidRazorpayOrderId(gwPayment.order_id) &&
        gwPayment.currency === 'INR' &&
        (gwStatus === 'captured' || gwStatus === 'authorized' || gwStatus === 'failed')
      ) {
        const { error: finErr } = await adminClient.rpc('finalize_razorpay_payment_atomic', {
          p_order_id: detail.order.id,
          p_receipt: detail.order.order_number,
          p_razorpay_order_id: gwPayment.order_id,
          p_razorpay_payment_id: gwPayment.id,
          p_razorpay_signature: null,
          p_amount_paise: gwPayment.amount,
          p_currency: 'INR',
          p_gateway_status: gwStatus,
          p_payment_method: gwPayment.method ? String(gwPayment.method) : null,
          p_verification_source: 'reconcile_poll',
          p_signature_verified: true,
          p_gateway_response: gwPayment,
        });
        if (!finErr) {
          paymentSynced = true;
        }
      }
    } else if (isValidRazorpayOrderId(detail.payment.razorpay_order_id)) {
      const gwPayments = await razorpayClient.fetchOrderPayments(detail.payment.razorpay_order_id);
      const captured = gwPayments.find(
        (p) =>
          isValidRazorpayPaymentId(p.id) &&
          p.status === 'captured' &&
          p.currency === 'INR' &&
          p.order_id === detail.payment.razorpay_order_id &&
          Number(p.amount) === detail.order.amount_paise
      );
      if (captured) {
        const { error: finErr } = await adminClient.rpc('finalize_razorpay_payment_atomic', {
          p_order_id: detail.order.id,
          p_receipt: detail.order.order_number,
          p_razorpay_order_id: detail.payment.razorpay_order_id,
          p_razorpay_payment_id: captured.id,
          p_razorpay_signature: null,
          p_amount_paise: captured.amount,
          p_currency: 'INR',
          p_gateway_status: 'captured',
          p_payment_method: captured.method ? String(captured.method) : null,
          p_verification_source: 'reconcile_poll',
          p_signature_verified: true,
          p_gateway_response: captured,
        });
        if (!finErr) {
          paymentSynced = true;
        }
      }
    }

    // 2. Reconcile any unresolved refunds deterministically (exact ID/notes match)
    let refundsSynced = 0;
    const actorAdminId = auth.user?.id ?? auth.userId ?? null;
    for (const ref of detail.refunds) {
      if (!UNRESOLVED_REFUND_STATUSES.has(ref.status)) continue;

      if (isValidRazorpayRefundId(ref.razorpay_refund_id) || actorAdminId) {
        try {
          if (ref.status === 'ambiguous' || ref.status === 'reconciling' || ref.status === 'submitting') {
            if (actorAdminId) {
              await executeRazorpayRefund(
                {
                  orderId: detail.order.id,
                  paymentTransactionId: detail.payment.id,
                  amountPaise: ref.requested_amount_paise,
                  idempotencyKey: ref.idempotency_key,
                  actorAdminId,
                  allowSystemRefund: false,
                },
                { getAdminClient: () => adminClient, razorpayClient }
              );
              refundsSynced += 1;
            }
          } else if (ref.status === 'pending' && isValidRazorpayRefundId(ref.razorpay_refund_id)) {
            const gwRefund: RazorpayRefundEntity = await razorpayClient.fetchRefund(ref.razorpay_refund_id);
            const notes = normalizeRazorpayNotes(gwRefund.notes);
            const mapped: 'pending' | 'ambiguous' | 'processed' | 'failed' =
              gwRefund.status === 'processed'
                ? 'processed'
                : gwRefund.status === 'failed'
                  ? 'failed'
                  : 'pending';
            if (mapped !== 'pending' && actorAdminId) {
              const res = await executeRazorpayRefund(
                {
                  orderId: detail.order.id,
                  paymentTransactionId: detail.payment.id,
                  amountPaise: ref.requested_amount_paise,
                  idempotencyKey:
                    typeof notes.idempotency_key === 'string' && notes.idempotency_key.length >= 10
                      ? notes.idempotency_key
                      : ref.idempotency_key,
                  actorAdminId,
                  allowSystemRefund: false,
                },
                { getAdminClient: () => adminClient, razorpayClient }
              );
              if (res.refundStatus === 'processed' || res.refundStatus === 'failed') {
                refundsSynced += 1;
              }
            }
          }
        } catch {
          // Continue checking other refunds cleanly
        }
      }
    }

    const updated = await fetchAdminPaymentDetail(adminClient, paymentTxId, deps.env);
    return {
      status: 200,
      body: {
        reconciled: true,
        paymentSynced,
        refundsSynced,
        detail: updated,
      },
    };
  } catch (err) {
    if (err instanceof RazorpayApiError) {
      return {
        status: 503,
        body: {
          code: 'GATEWAY_RECONCILE_UNAVAILABLE',
          error: `Razorpay status lookup failed: ${err.message}`,
        },
      };
    }
    const status = err instanceof AdminPaymentError ? err.statusCode : 500;
    const message = err instanceof Error ? err.message : 'Unable to reconcile payment status.';
    console.error('[POST /api/admin/payments/[id]/reconcile error]:', message);
    return { status, body: { error: message } };
  }
}

/**
 * Admin-initiated atomic unpaid order cancellation.
 */
export async function handleAdminUnpaidCancelPost(
  orderId: string,
  rawBody: unknown,
  deps: AdminPaymentsRouteDeps
): Promise<AdminRouteResponsePayload> {
  try {
    const auth = await deps.verifyAdmin();
    if (auth.status === 'unauthenticated') {
      return { status: 401, body: { error: 'Authentication required' } };
    }
    if (auth.status === 'forbidden') {
      return { status: 403, body: { error: 'Administrative access required' } };
    }

    const originCheck = validateCheckoutOrigin({
      originHeader: deps.originHeader ?? null,
      hostHeader: deps.hostHeader ?? null,
      secFetchSiteHeader: deps.secFetchSiteHeader ?? null,
      siteUrlEnv: deps.siteUrlEnv,
      isProduction: deps.isProduction,
    });
    if (!originCheck.ok) {
      return { status: 403, body: { error: originCheck.error } };
    }

    if (!isValidOrderUuid(orderId)) {
      return { status: 400, body: { error: 'Invalid order ID.' } };
    }

    const adminClient = deps.getAdminClient();
    const { data: orderRow, error: lookupErr } = await adminClient
      .from('orders')
      .select('id, order_number, payment_status, status, active_razorpay_order_id, gateway_order_state')
      .eq('id', orderId)
      .maybeSingle();

    if (lookupErr) {
      return { status: 500, body: { error: 'Unable to load order for cancellation.' } };
    }
    if (!orderRow) {
      return { status: 404, body: { error: 'Order not found.' } };
    }
    if (String(orderRow.payment_status) === 'paid' || String(orderRow.payment_status) === 'partially_refunded') {
      return {
        status: 409,
        body: {
          code: 'USE_REFUND_FLOW',
          error: 'Paid orders cannot be cancelled directly without a refund.',
        },
      };
    }

    const rzpClient = (() => {
      try {
        return deps.getRazorpayClient ? deps.getRazorpayClient() : null;
      } catch {
        return null;
      }
    })();

    const safety = await verifyOrderSafeToCancelAtGateway({
      adminClient,
      orderId,
      orderNumber: String(orderRow.order_number || ''),
      paymentStatus: String(orderRow.payment_status || 'pending'),
      activeRazorpayOrderId:
        orderRow.active_razorpay_order_id != null ? String(orderRow.active_razorpay_order_id) : null,
      gatewayOrderState:
        orderRow.gateway_order_state != null ? String(orderRow.gateway_order_state) : null,
      razorpayClient: rzpClient,
    });
    if (!safety.ok) {
      return {
        status: safety.status,
        body: {
          code: safety.code,
          error: safety.error,
        },
      };
    }

    const body =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
    const reason =
      typeof body.reason === 'string' && body.reason.trim().length > 0
        ? body.reason.trim().slice(0, 200)
        : 'ADMIN_CANCELLED_UNPAID';

    const actorAdminId = auth.user?.id ?? auth.userId ?? null;
    const { data, error } = await adminClient.rpc('cancel_unpaid_razorpay_order_atomic', {
      p_order_id: orderId,
      p_actor_user_id: actorAdminId,
      p_guest_session_hash: null,
      p_is_admin: true,
      p_reason: reason,
    });

    if (error) {
      const msg = error.message || '';
      if (msg.startsWith('ORDER_ALREADY_PAID:')) {
        return { status: 409, body: { code: 'ORDER_ALREADY_PAID', error: 'Order is already paid.' } };
      }
      if (msg.startsWith('ORDER_LEASE_ACTIVE:')) {
        return {
          status: 409,
          body: { code: 'ORDER_LEASE_ACTIVE', error: 'Gateway payment lease active; retry shortly.' },
        };
      }
      return { status: 500, body: { error: 'Failed to cancel unpaid order.' } };
    }

    return {
      status: 200,
      body: { cancelled: true, result: data },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to cancel unpaid order.';
    console.error('[POST /api/admin/orders/[id]/cancel-unpaid error]:', msg);
    return { status: 500, body: { error: 'Unable to cancel unpaid order.' } };
  }
}
