import type { SupabaseClient } from '@supabase/supabase-js';
import type { AdminOrderStatus, AdminPaymentStatus } from '@/lib/admin/dashboard';
import type { AdminRouteAuthResult, AdminRouteResponsePayload } from '@/lib/admin/products';
import type { RazorpayClient } from '@/lib/payments/razorpay-client';
import { verifyOrderSafeToCancelAtGateway } from '@/lib/payments/razorpay-service';

export type AdminOrderStatusFilter = 'All' | AdminOrderStatus;
export type AdminPaymentStatusFilter = 'all' | AdminPaymentStatus;

export interface AdminOrdersQueryParams {
  page?: number;
  pageSize?: number;
  search?: string;
  status?: AdminOrderStatusFilter;
  paymentStatus?: AdminPaymentStatusFilter;
}

export interface AdminOrderSummary {
  id: string;
  order_number: string;
  customer_name: string;
  customer_email: string;
  payment_method: string;
  payment_status: AdminPaymentStatus;
  status: AdminOrderStatus;
  subtotal: number;
  shipping_cost: number;
  discount_amount: number;
  coupon_code: string | null;
  total_amount: number;
  amount_paise: number;
  captured_amount_paise: number;
  refunded_amount_paise: number;
  reservation_status: string;
  gateway_order_state: string;
  active_razorpay_order_id: string | null;
  requires_manual_review: boolean;
  manual_review_reason: string | null;
  shipping_city: string;
  created_at: string;
  updated_at: string;
}

export interface AdminOrderItem {
  id: string;
  order_id: string;
  product_id: string | null;
  product_name: string;
  product_price: number;
  quantity: number;
  weight: string | null;
  created_at: string;
}

export interface AdminPaymentTransactionSummary {
  id: string;
  gateway: string;
  razorpay_order_id: string | null;
  razorpay_payment_id: string | null;
  amount: number;
  amount_paise: number;
  captured_amount_paise: number;
  refunded_amount_paise: number;
  currency: string;
  status: 'created' | 'authorized' | 'captured' | 'failed' | 'partially_refunded' | 'refunded';
  payment_method: string | null;
  verification_source: string | null;
  signature_verified: boolean;
  is_primary_settlement: boolean;
  error_code: string | null;
  error_description: string | null;
  authorized_at: string | null;
  captured_at: string | null;
  failed_at: string | null;
  created_at: string;
}

export interface AdminOrderRefundSummary {
  id: string;
  payment_transaction_id: string;
  razorpay_payment_id: string;
  razorpay_refund_id: string | null;
  requested_amount_paise: number;
  currency: string;
  status: string;
  reason: string | null;
  gateway_error_code: string | null;
  gateway_error_description: string | null;
  processed_at: string | null;
  created_at: string;
}

export interface AdminOrderDetail extends AdminOrderSummary {
  customer_phone: string;
  shipping_address: string;
  shipping_state: string;
  shipping_zip_code: string;
  notes: string | null;
  cancellation_source: string | null;
  cancellation_reason: string | null;
  paid_at: string | null;
  cancelled_at: string | null;
  has_unresolved_refund: boolean;
  fulfillment_block_reason: string | null;
  order_items: AdminOrderItem[];
  payment_transactions: AdminPaymentTransactionSummary[];
  refund_records: AdminOrderRefundSummary[];
}

export interface AdminOrdersListResult {
  orders: AdminOrderSummary[];
  statusCounts: Record<AdminOrderStatus, number>;
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export class AdminOrderError extends Error {
  public statusCode: number;
  public code?: string;

  constructor(message: string, statusCode = 400, code?: string) {
    super(message);
    this.name = 'AdminOrderError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export const ORDER_STATUS_VALUES: AdminOrderStatus[] = [
  'New',
  'Accepted',
  'Packed',
  'Shipped',
  'Delivered',
  'Cancelled',
];

export const PAYMENT_STATUS_VALUES: AdminPaymentStatus[] = [
  'pending',
  'paid',
  'failed',
  'partially_refunded',
  'refunded',
];

export const UNRESOLVED_REFUND_STATUSES = new Set([
  'requested',
  'submitting',
  'reconciling',
  'pending',
  'ambiguous',
]);

export const ALLOWED_ORDER_STATUS_TRANSITIONS: Record<AdminOrderStatus, AdminOrderStatus[]> = {
  New: ['Accepted', 'Cancelled'],
  Accepted: ['Packed', 'Cancelled'],
  Packed: ['Shipped', 'Cancelled'],
  Shipped: ['Delivered', 'Cancelled'],
  Delivered: [],
  Cancelled: [],
};

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidOrderUuid(value: string): boolean {
  return UUID_REGEX.test(value.trim());
}

export function isValidOrderStatus(value: unknown): value is AdminOrderStatus {
  return typeof value === 'string' && ORDER_STATUS_VALUES.includes(value as AdminOrderStatus);
}

export function isValidOrderStatusTransition(
  currentStatus: AdminOrderStatus,
  nextStatus: AdminOrderStatus
): boolean {
  return ALLOWED_ORDER_STATUS_TRANSITIONS[currentStatus].includes(nextStatus);
}

export function getNextOrderStatus(currentStatus: AdminOrderStatus): AdminOrderStatus | null {
  const allowed = ALLOWED_ORDER_STATUS_TRANSITIONS[currentStatus];
  return allowed.find((s) => s !== 'Cancelled') ?? null;
}

/**
 * Computes a merchant-friendly explanation whenever an order cannot advance fulfillment.
 * Matches database trigger protections in guard_order_financials_and_fulfillment.
 */
export function computeFulfillmentBlockReason(params: {
  orderStatus: AdminOrderStatus;
  paymentStatus: AdminPaymentStatus;
  reservationStatus?: string | null;
  gatewayOrderState?: string | null;
  requiresManualReview?: boolean;
  manualReviewReason?: string | null;
  hasUnresolvedRefund?: boolean;
}): string | null {
  if (params.orderStatus === 'Cancelled' || params.orderStatus === 'Delivered') {
    return null;
  }

  if (params.paymentStatus === 'pending') {
    return 'Awaiting verified Razorpay payment capture. Unpaid orders cannot enter fulfillment.';
  }

  if (params.paymentStatus === 'failed') {
    return 'Payment failed or expired. Only cancellation is permitted.';
  }

  if (params.paymentStatus === 'refunded') {
    return 'Order has been fully refunded and cannot advance fulfillment.';
  }

  if (params.hasUnresolvedRefund) {
    return 'An active or unresolved refund request is in progress. Reconcile or settle the refund before changing fulfillment status.';
  }

  if (
    params.requiresManualReview ||
    params.reservationStatus === 'capture_conflict_unfulfilled'
  ) {
    const suffix = params.manualReviewReason ? ` (${params.manualReviewReason})` : '';
    return `Manual payment review required before fulfillment can continue${suffix}.`;
  }

  if (
    params.gatewayOrderState === 'creating' ||
    params.gatewayOrderState === 'ambiguous'
  ) {
    return 'Payment gateway attempt status is ambiguous. Refresh/reconcile payment status before advancing.';
  }

  return null;
}

export function normalizeOrderSummary(raw: Record<string, unknown>): AdminOrderSummary {
  const totalAmount = Number(raw.total_amount ?? 0);
  const amountPaise =
    raw.amount_paise != null ? Number(raw.amount_paise) : Math.round(totalAmount * 100);
  const capturedAmountPaise =
    raw.captured_amount_paise != null
      ? Number(raw.captured_amount_paise)
      : raw.payment_status === 'paid'
        ? amountPaise
        : 0;
  const refundedAmountPaise =
    raw.refunded_amount_paise != null
      ? Number(raw.refunded_amount_paise)
      : raw.payment_status === 'refunded'
        ? capturedAmountPaise
        : 0;

  return {
    id: String(raw.id),
    order_number: String(raw.order_number),
    customer_name: String(raw.customer_name || ''),
    customer_email: String(raw.customer_email || ''),
    payment_method: String(raw.payment_method || ''),
    payment_status: (PAYMENT_STATUS_VALUES.includes(raw.payment_status as AdminPaymentStatus)
      ? raw.payment_status
      : 'pending') as AdminPaymentStatus,
    status: (isValidOrderStatus(raw.status) ? raw.status : 'New') as AdminOrderStatus,
    subtotal: Number(raw.subtotal ?? 0),
    shipping_cost: Number(raw.shipping_cost ?? 0),
    discount_amount: Number(raw.discount_amount ?? 0),
    coupon_code: raw.coupon_code != null ? String(raw.coupon_code) : null,
    total_amount: totalAmount,
    amount_paise: amountPaise,
    captured_amount_paise: capturedAmountPaise,
    refunded_amount_paise: refundedAmountPaise,
    reservation_status: String(raw.reservation_status || 'none'),
    gateway_order_state: String(raw.gateway_order_state || 'none'),
    active_razorpay_order_id:
      raw.active_razorpay_order_id != null ? String(raw.active_razorpay_order_id) : null,
    requires_manual_review: Boolean(raw.requires_manual_review),
    manual_review_reason:
      raw.manual_review_reason != null ? String(raw.manual_review_reason) : null,
    shipping_city: String(raw.shipping_city || ''),
    created_at: String(raw.created_at),
    updated_at: String(raw.updated_at || raw.created_at),
  };
}

export function validateOrderStatusPatch(
  rawInput: unknown
): { ok: true; status: AdminOrderStatus } | { ok: false; error: string } {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return { ok: false, error: 'Invalid order update payload.' };
  }

  const input = rawInput as Record<string, unknown>;
  const forbiddenKeys = [
    'payment_status',
    'payment_method',
    'subtotal',
    'shipping_cost',
    'discount_amount',
    'total_amount',
    'amount_paise',
    'captured_amount_paise',
    'refunded_amount_paise',
    'coupon_code',
    'requires_manual_review',
    'reservation_status',
  ];

  for (const key of forbiddenKeys) {
    if (input[key] !== undefined) {
      return {
        ok: false,
        error: 'Payment status and financial totals cannot be modified via order status updates.',
      };
    }
  }

  if (!isValidOrderStatus(input.status)) {
    return {
      ok: false,
      error: 'Status must be one of: New, Accepted, Packed, Shipped, Delivered, Cancelled.',
    };
  }

  return { ok: true, status: input.status };
}

const LIST_SELECT_COLUMNS =
  'id, order_number, customer_name, customer_email, payment_method, payment_status, status, subtotal, shipping_cost, discount_amount, coupon_code, total_amount, amount_paise, captured_amount_paise, refunded_amount_paise, reservation_status, gateway_order_state, active_razorpay_order_id, requires_manual_review, manual_review_reason, shipping_city, created_at, updated_at';

const DETAIL_SELECT_COLUMNS =
  'id, order_number, customer_name, customer_email, customer_phone, shipping_address, shipping_city, shipping_state, shipping_zip_code, payment_method, payment_status, status, subtotal, shipping_cost, discount_amount, coupon_code, total_amount, amount_paise, captured_amount_paise, refunded_amount_paise, reservation_status, gateway_order_state, active_razorpay_order_id, requires_manual_review, manual_review_reason, cancellation_source, cancellation_reason, paid_at, cancelled_at, notes, created_at, updated_at';

const PAYMENT_TX_SAFE_COLUMNS =
  'id, gateway, razorpay_order_id, razorpay_payment_id, amount, amount_paise, captured_amount_paise, refunded_amount_paise, currency, status, payment_method, verification_source, signature_verified, is_primary_settlement, error_code, error_description, authorized_at, captured_at, failed_at, created_at';

const REFUND_SAFE_COLUMNS =
  'id, payment_transaction_id, razorpay_payment_id, razorpay_refund_id, requested_amount_paise, currency, status, reason, gateway_error_code, gateway_error_description, processed_at, created_at';

/**
 * Fetches paginated live orders (omitting shipping street address and phone from list view)
 * along with per-status pipeline counts.
 */
export async function fetchAdminOrders(
  adminClient: SupabaseClient,
  params: AdminOrdersQueryParams = {}
): Promise<AdminOrdersListResult> {
  const pageSize = Math.min(Math.max(1, Math.floor(params.pageSize ?? 20)), 100);
  const requestedPage = Math.max(1, Math.floor(params.page ?? 1));
  const search = (params.search || '').trim();
  const status = params.status || 'All';
  const paymentStatus = params.paymentStatus || 'all';

  const buildOrdersQuery = (from: number, to: number) => {
    let query = adminClient
      .from('orders')
      .select(LIST_SELECT_COLUMNS, { count: 'exact' });

    if (status !== 'All' && isValidOrderStatus(status)) {
      query = query.eq('status', status);
    }

    if (paymentStatus !== 'all' && PAYMENT_STATUS_VALUES.includes(paymentStatus)) {
      query = query.eq('payment_status', paymentStatus);
    }

    if (search) {
      const safeTerm = search.replace(/[%_,()]/g, '').trim();
      if (safeTerm) {
        if (isValidOrderUuid(safeTerm)) {
          query = query.or(
            `id.eq.${safeTerm},order_number.ilike.%${safeTerm}%,customer_name.ilike.%${safeTerm}%,customer_email.ilike.%${safeTerm}%`
          );
        } else {
          query = query.or(
            `order_number.ilike.%${safeTerm}%,customer_name.ilike.%${safeTerm}%,customer_email.ilike.%${safeTerm}%`
          );
        }
      }
    }

    return query
      .order('created_at', { ascending: false })
      .range(from, to);
  };

  const from = (requestedPage - 1) * pageSize;
  const to = from + pageSize - 1;

  const [
    ordersRes,
    newCountRes,
    acceptedCountRes,
    packedCountRes,
    shippedCountRes,
    deliveredCountRes,
    cancelledCountRes,
  ] = await Promise.all([
    buildOrdersQuery(from, to),
    adminClient.from('orders').select('id', { count: 'exact', head: true }).eq('status', 'New'),
    adminClient.from('orders').select('id', { count: 'exact', head: true }).eq('status', 'Accepted'),
    adminClient.from('orders').select('id', { count: 'exact', head: true }).eq('status', 'Packed'),
    adminClient.from('orders').select('id', { count: 'exact', head: true }).eq('status', 'Shipped'),
    adminClient.from('orders').select('id', { count: 'exact', head: true }).eq('status', 'Delivered'),
    adminClient.from('orders').select('id', { count: 'exact', head: true }).eq('status', 'Cancelled'),
  ]);

  const firstError = [
    ordersRes,
    newCountRes,
    acceptedCountRes,
    packedCountRes,
    shippedCountRes,
    deliveredCountRes,
    cancelledCountRes,
  ].find((r) => r.error)?.error;

  if (firstError) {
    throw new AdminOrderError(`Failed to load orders: ${firstError.message}`, 500);
  }

  const totalCount = ordersRes.count ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const clampedPage = Math.min(requestedPage, totalPages);

  let finalRows = ordersRes.data || [];
  if (requestedPage > totalPages && totalCount > 0) {
    const clampedFrom = (clampedPage - 1) * pageSize;
    const clampedRes = await buildOrdersQuery(clampedFrom, clampedFrom + pageSize - 1);
    if (clampedRes.error) {
      throw new AdminOrderError(`Failed to load orders: ${clampedRes.error.message}`, 500);
    }
    finalRows = clampedRes.data || [];
  }

  return {
    orders: finalRows.map((row) => normalizeOrderSummary(row as unknown as Record<string, unknown>)),
    statusCounts: {
      New: newCountRes.count ?? 0,
      Accepted: acceptedCountRes.count ?? 0,
      Packed: packedCountRes.count ?? 0,
      Shipped: shippedCountRes.count ?? 0,
      Delivered: deliveredCountRes.count ?? 0,
      Cancelled: cancelledCountRes.count ?? 0,
    },
    totalCount,
    page: clampedPage,
    pageSize,
    totalPages,
  };
}

/**
 * Fetches full order fulfillment details, order_items, safe payment transactions, and refund records.
 * Never returns razorpay_signature or gateway_response.
 */
export async function fetchAdminOrderDetail(
  adminClient: SupabaseClient,
  orderId: string
): Promise<AdminOrderDetail> {
  if (!isValidOrderUuid(orderId)) {
    throw new AdminOrderError('Invalid order ID.', 400);
  }

  const [orderRes, itemsRes, txRes, refundsRes] = await Promise.all([
    adminClient.from('orders').select(DETAIL_SELECT_COLUMNS).eq('id', orderId).maybeSingle(),
    adminClient
      .from('order_items')
      .select('id, order_id, product_id, product_name, product_price, quantity, weight, created_at')
      .eq('order_id', orderId)
      .order('created_at', { ascending: true }),
    adminClient
      .from('payment_transactions')
      .select(PAYMENT_TX_SAFE_COLUMNS)
      .eq('order_id', orderId)
      .order('created_at', { ascending: false }),
    adminClient
      .from('payment_refunds')
      .select(REFUND_SAFE_COLUMNS)
      .eq('order_id', orderId)
      .order('created_at', { ascending: false }),
  ]);

  if (orderRes.error) {
    throw new AdminOrderError(`Failed to load order details: ${orderRes.error.message}`, 500);
  }
  if (!orderRes.data) {
    throw new AdminOrderError('Order not found.', 404);
  }
  if (itemsRes.error) {
    throw new AdminOrderError(`Failed to load order items: ${itemsRes.error.message}`, 500);
  }
  if (txRes.error) {
    throw new AdminOrderError(`Failed to load payment records: ${txRes.error.message}`, 500);
  }

  const raw = orderRes.data as unknown as Record<string, unknown>;
  const summary = normalizeOrderSummary(raw);

  const refundRecords: AdminOrderRefundSummary[] =
    !refundsRes.error && Array.isArray(refundsRes.data)
      ? refundsRes.data.map((r) => ({
          id: String(r.id),
          payment_transaction_id: String(r.payment_transaction_id),
          razorpay_payment_id: String(r.razorpay_payment_id),
          razorpay_refund_id: r.razorpay_refund_id != null ? String(r.razorpay_refund_id) : null,
          requested_amount_paise: Number(r.requested_amount_paise ?? 0),
          currency: String(r.currency || 'INR'),
          status: String(r.status || 'requested'),
          reason: r.reason != null ? String(r.reason) : null,
          gateway_error_code: r.gateway_error_code != null ? String(r.gateway_error_code) : null,
          gateway_error_description:
            r.gateway_error_description != null ? String(r.gateway_error_description) : null,
          processed_at: r.processed_at != null ? String(r.processed_at) : null,
          created_at: String(r.created_at),
        }))
      : [];

  const hasUnresolvedRefund = refundRecords.some((r) => UNRESOLVED_REFUND_STATUSES.has(r.status));
  const fulfillmentBlockReason = computeFulfillmentBlockReason({
    orderStatus: summary.status,
    paymentStatus: summary.payment_status,
    reservationStatus: summary.reservation_status,
    gatewayOrderState: summary.gateway_order_state,
    requiresManualReview: summary.requires_manual_review,
    manualReviewReason: summary.manual_review_reason,
    hasUnresolvedRefund,
  });

  return {
    ...summary,
    customer_phone: String(raw.customer_phone || ''),
    shipping_address: String(raw.shipping_address || ''),
    shipping_state: String(raw.shipping_state || ''),
    shipping_zip_code: String(raw.shipping_zip_code || ''),
    notes: raw.notes != null ? String(raw.notes) : null,
    cancellation_source: raw.cancellation_source != null ? String(raw.cancellation_source) : null,
    cancellation_reason: raw.cancellation_reason != null ? String(raw.cancellation_reason) : null,
    paid_at: raw.paid_at != null ? String(raw.paid_at) : null,
    cancelled_at: raw.cancelled_at != null ? String(raw.cancelled_at) : null,
    has_unresolved_refund: hasUnresolvedRefund,
    fulfillment_block_reason: fulfillmentBlockReason,
    order_items: (itemsRes.data || []).map((item) => ({
      id: String(item.id),
      order_id: String(item.order_id),
      product_id: item.product_id != null ? String(item.product_id) : null,
      product_name: String(item.product_name),
      product_price: Number(item.product_price),
      quantity: Number(item.quantity),
      weight: item.weight != null ? String(item.weight) : null,
      created_at: String(item.created_at),
    })),
    payment_transactions: (txRes.data || []).map((tx) => {
      const txRec = tx as unknown as Record<string, unknown>;
      const amt = Number(txRec.amount ?? 0);
      const amtPaise = txRec.amount_paise != null ? Number(txRec.amount_paise) : Math.round(amt * 100);
      const capPaise =
        txRec.captured_amount_paise != null
          ? Number(txRec.captured_amount_paise)
          : txRec.status === 'captured'
            ? amtPaise
            : 0;
      const refPaise =
        txRec.refunded_amount_paise != null
          ? Number(txRec.refunded_amount_paise)
          : txRec.status === 'refunded'
            ? capPaise
            : 0;

      return {
        id: String(txRec.id),
        gateway: String(txRec.gateway || 'razorpay'),
        razorpay_order_id: txRec.razorpay_order_id != null ? String(txRec.razorpay_order_id) : null,
        razorpay_payment_id: txRec.razorpay_payment_id != null ? String(txRec.razorpay_payment_id) : null,
        amount: amt,
        amount_paise: amtPaise,
        captured_amount_paise: capPaise,
        refunded_amount_paise: refPaise,
        currency: String(txRec.currency || 'INR'),
        status: txRec.status as AdminPaymentTransactionSummary['status'],
        payment_method: txRec.payment_method != null ? String(txRec.payment_method) : null,
        verification_source:
          txRec.verification_source != null ? String(txRec.verification_source) : null,
        signature_verified: Boolean(txRec.signature_verified),
        is_primary_settlement: Boolean(txRec.is_primary_settlement ?? true),
        error_code: txRec.error_code != null ? String(txRec.error_code) : null,
        error_description:
          txRec.error_description != null ? String(txRec.error_description) : null,
        authorized_at: txRec.authorized_at != null ? String(txRec.authorized_at) : null,
        captured_at: txRec.captured_at != null ? String(txRec.captured_at) : null,
        failed_at: txRec.failed_at != null ? String(txRec.failed_at) : null,
        created_at: String(txRec.created_at),
      };
    }),
    refund_records: refundRecords,
  };
}

/**
 * Safely advances an order's fulfillment status or atomically cancels an unpaid order.
 * Enforces unpaid, failed, refunded, unresolved-refund, ambiguous-gateway, and manual-review protections.
 */
export async function updateAdminOrderStatus(
  adminClient: SupabaseClient,
  orderId: string,
  rawInput: unknown,
  options?: { actorAdminId?: string | null; reason?: string | null; razorpayClient?: RazorpayClient | null }
): Promise<AdminOrderDetail> {
  if (!isValidOrderUuid(orderId)) {
    throw new AdminOrderError('Invalid order ID.', 400);
  }

  const validation = validateOrderStatusPatch(rawInput);
  if (!validation.ok) {
    throw new AdminOrderError(validation.error, 400);
  }

  const nextStatus = validation.status;
  const existing = await fetchAdminOrderDetail(adminClient, orderId);

  if (!isValidOrderStatusTransition(existing.status, nextStatus)) {
    throw new AdminOrderError(
      `Invalid status transition from "${existing.status}" to "${nextStatus}".`,
      400
    );
  }

  if (nextStatus === 'Cancelled') {
    if (existing.payment_status === 'paid' || existing.payment_status === 'partially_refunded') {
      throw new AdminOrderError(
        `Paid order "${existing.order_number}" cannot be cancelled directly without refunding. Issue a full refund in Payments (unshipped orders auto-cancel and restore stock on full refund).`,
        409,
        'USE_REFUND_FLOW'
      );
    }

    const safety = await verifyOrderSafeToCancelAtGateway({
      adminClient,
      orderId,
      orderNumber: existing.order_number,
      paymentStatus: existing.payment_status,
      activeRazorpayOrderId: existing.active_razorpay_order_id,
      gatewayOrderState: existing.gateway_order_state,
      razorpayClient: options?.razorpayClient ?? null,
    });
    if (!safety.ok) {
      throw new AdminOrderError(safety.error, safety.status, safety.code);
    }

    const { error: cancelRpcErr } = await adminClient.rpc('cancel_unpaid_razorpay_order_atomic', {
      p_order_id: orderId,
      p_actor_user_id: options?.actorAdminId ?? null,
      p_guest_session_hash: null,
      p_is_admin: true,
      p_reason: options?.reason?.trim() || 'ADMIN_CANCELLED_UNPAID',
    });

    if (cancelRpcErr) {
      const msg = cancelRpcErr.message || '';
      if (msg.startsWith('ORDER_ALREADY_PAID:')) {
        throw new AdminOrderError('Paid orders must be cancelled through refund.', 409);
      }
      if (msg.startsWith('ORDER_LEASE_ACTIVE:')) {
        throw new AdminOrderError(
          'Payment initialization lease is currently active; retry cancellation shortly.',
          409
        );
      }
      throw new AdminOrderError(`Failed to cancel unpaid order: ${msg}`, 500);
    }

    return fetchAdminOrderDetail(adminClient, orderId);
  }

  if (existing.fulfillment_block_reason) {
    throw new AdminOrderError(
      `Cannot advance order "${existing.order_number}": ${existing.fulfillment_block_reason}`,
      409,
      'FULFILLMENT_BLOCKED'
    );
  }

  const { error: updateError } = await adminClient
    .from('orders')
    .update({ status: nextStatus })
    .eq('id', orderId);

  if (updateError) {
    throw new AdminOrderError(`Failed to update order status: ${updateError.message}`, 500);
  }

  return fetchAdminOrderDetail(adminClient, orderId);
}

export interface AdminOrdersRouteDeps {
  verifyAdmin: () => Promise<AdminRouteAuthResult>;
  getAdminClient: () => SupabaseClient;
  getRazorpayClient?: () => RazorpayClient | null;
}

export async function handleAdminOrdersGet(
  searchParams: URLSearchParams,
  deps: AdminOrdersRouteDeps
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
    const rawStatus = searchParams.get('status') || 'All';
    const rawPaymentStatus = searchParams.get('paymentStatus') || 'all';

    const status: AdminOrderStatusFilter = isValidOrderStatus(rawStatus) ? rawStatus : 'All';
    const paymentStatus: AdminPaymentStatusFilter = PAYMENT_STATUS_VALUES.includes(
      rawPaymentStatus as AdminPaymentStatus
    )
      ? (rawPaymentStatus as AdminPaymentStatus)
      : 'all';

    const adminClient = deps.getAdminClient();
    const result = await fetchAdminOrders(adminClient, {
      page,
      pageSize,
      search,
      status,
      paymentStatus,
    });

    return { status: 200, body: result as unknown as Record<string, unknown> };
  } catch (err) {
    const status = err instanceof AdminOrderError ? err.statusCode : 500;
    const message = err instanceof Error ? err.message : 'Failed to load orders.';
    console.error('[GET /api/admin/orders error]:', message);
    return { status, body: { error: message } };
  }
}

export async function handleAdminOrderDetailGet(
  orderId: string,
  deps: AdminOrdersRouteDeps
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
    const order = await fetchAdminOrderDetail(adminClient, orderId);
    return { status: 200, body: { order } };
  } catch (err) {
    const status = err instanceof AdminOrderError ? err.statusCode : 500;
    const message = err instanceof Error ? err.message : 'Failed to load order details.';
    console.error('[GET /api/admin/orders/[id] error]:', message);
    return { status, body: { error: message } };
  }
}

export async function handleAdminOrderPatch(
  orderId: string,
  rawBody: unknown,
  deps: AdminOrdersRouteDeps
): Promise<AdminRouteResponsePayload> {
  try {
    const auth = await deps.verifyAdmin();
    if (auth.status === 'unauthenticated') {
      return { status: 401, body: { error: 'Authentication required' } };
    }
    if (auth.status === 'forbidden') {
      return { status: 403, body: { error: 'Administrative access required' } };
    }

    if (!rawBody) {
      return { status: 400, body: { error: 'Invalid JSON request body.' } };
    }

    const adminClient = deps.getAdminClient();
    const actorAdminId = auth.user?.id ?? auth.userId ?? null;
    const razorpayClient = (() => {
      try {
        return deps.getRazorpayClient ? deps.getRazorpayClient() : null;
      } catch {
        return null;
      }
    })();
    const order = await updateAdminOrderStatus(adminClient, orderId, rawBody, {
      actorAdminId,
      razorpayClient,
    });
    return { status: 200, body: { order } };
  } catch (err) {
    const status = err instanceof AdminOrderError ? err.statusCode : 500;
    const message = err instanceof Error ? err.message : 'Failed to update order status.';
    console.error('[PATCH /api/admin/orders/[id] error]:', message);
    return {
      status,
      body: {
        error: message,
        ...(err instanceof AdminOrderError && err.code ? { code: err.code } : {}),
      },
    };
  }
}
