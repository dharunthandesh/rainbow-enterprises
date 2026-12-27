import { createServerSupabaseClient } from '@/lib/supabase/server';
import type { SupabaseClient } from '@supabase/supabase-js';

export type AdminOrderStatus =
  | 'New'
  | 'Accepted'
  | 'Packed'
  | 'Shipped'
  | 'Delivered'
  | 'Cancelled';

export type AdminPaymentStatus =
  | 'pending'
  | 'paid'
  | 'failed'
  | 'partially_refunded'
  | 'refunded';

export interface AdminDashboardPaymentMetrics {
  grossCapturedPayments: number;
  processedRefundsTotal: number;
  netCapturedRevenue: number;
  pendingPaymentOrders: number;
  paidOrders: number;
  failedPayments: number;
  partiallyRefundedOrders: number;
  refundedOrders: number;
  manualReviewOrders: number;
  duplicateCaptureCount: number;
  duplicateCaptureGrossAmount: number;
  duplicateCaptureRefundedAmount: number;
  duplicateCaptureAmount: number;
}

export interface AdminDashboardStats {
  totalProducts: number;
  activeProducts: number;
  outOfStockProducts: number;
  totalCategories: number;
  totalOrders: number;
  pendingOrders: number;
  completedOrders: number;
  todayOrders: number;
  totalRevenue: number;
}

export interface AdminRecentOrder {
  id: string;
  order_number: string;
  customer_name: string;
  status: AdminOrderStatus;
  payment_status: AdminPaymentStatus;
  payment_method: string;
  total_amount: number;
  requires_manual_review?: boolean;
  created_at: string;
}

export interface AdminDashboardData {
  stats: AdminDashboardStats;
  paymentMetrics: AdminDashboardPaymentMetrics;
  statusCounts: Record<AdminOrderStatus, number>;
  recentOrders: AdminRecentOrder[];
  fetchedAt: string;
}

export interface RevenueOrderRow {
  total_amount?: number | string | null;
  captured_amount_paise?: number | string | null;
  refunded_amount_paise?: number | string | null;
  status?: string | null;
  payment_status?: string | null;
}

function roundInr(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Determines whether an order counts toward realized dashboard revenue.
 * Strictly excludes pending, failed, refunded, and cancelled orders.
 */
export function isOrderRevenueEligible(order: {
  status?: string | null;
  payment_status?: string | null;
}): boolean {
  if (order.status === 'Cancelled') {
    return false;
  }
  return order.payment_status === 'paid' || order.payment_status === 'partially_refunded';
}

/**
 * Computes net captured primary order revenue in INR:
 * Uses (captured_amount_paise - refunded_amount_paise) / 100 when paise columns exist,
 * otherwise falls back to total_amount on non-cancelled paid orders.
 * Never counts pending, failed, refunded, or duplicate capture rows as ordinary order revenue.
 */
export function computeDashboardRevenue(orders: RevenueOrderRow[]): number {
  const sum = orders.reduce((acc, order) => {
    if (!isOrderRevenueEligible(order)) {
      return acc;
    }
    if (order.captured_amount_paise != null) {
      const capturedPaise = Math.max(0, Number(order.captured_amount_paise ?? 0));
      const refundedPaise = Math.max(0, Number(order.refunded_amount_paise ?? 0));
      const netPaise = Math.max(0, capturedPaise - refundedPaise);
      return Number.isFinite(netPaise) && netPaise > 0 ? acc + netPaise / 100 : acc;
    }
    const amount = Number(order.total_amount ?? 0);
    return Number.isFinite(amount) && amount > 0 ? acc + amount : acc;
  }, 0);
  return roundInr(sum);
}

export function computeDashboardPaymentBreakdown(
  orderFinancialRows: Array<{
    total_amount?: number | string | null;
    captured_amount_paise?: number | string | null;
    refunded_amount_paise?: number | string | null;
    payment_status?: string | null;
    status?: string | null;
    requires_manual_review?: boolean | null;
  }>,
  excessCapturedTxRows: Array<{
    captured_amount_paise?: number | string | null;
    refunded_amount_paise?: number | string | null;
    amount?: number | string | null;
    status?: string | null;
    is_primary_settlement?: boolean | null;
  }> = []
): AdminDashboardPaymentMetrics {
  let grossCapturedPaise = 0;
  let processedRefundsPaise = 0;
  let pendingPaymentOrders = 0;
  let paidOrders = 0;
  let failedPayments = 0;
  let partiallyRefundedOrders = 0;
  let refundedOrders = 0;
  let manualReviewOrders = 0;

  for (const row of orderFinancialRows) {
    const pStatus = String(row.payment_status || 'pending');
    if (pStatus === 'pending') pendingPaymentOrders += 1;
    else if (pStatus === 'paid') paidOrders += 1;
    else if (pStatus === 'failed') failedPayments += 1;
    else if (pStatus === 'partially_refunded') partiallyRefundedOrders += 1;
    else if (pStatus === 'refunded') refundedOrders += 1;

    if (row.requires_manual_review === true) {
      manualReviewOrders += 1;
    }

    if (row.captured_amount_paise != null) {
      const cap = Math.max(0, Number(row.captured_amount_paise ?? 0));
      const ref = Math.max(0, Number(row.refunded_amount_paise ?? 0));
      if (Number.isFinite(cap)) grossCapturedPaise += cap;
      if (Number.isFinite(ref)) processedRefundsPaise += ref;
    } else if (isOrderRevenueEligible(row)) {
      const amtPaise = Math.max(0, Math.round(Number(row.total_amount ?? 0) * 100));
      if (Number.isFinite(amtPaise)) grossCapturedPaise += amtPaise;
    }
  }

  let duplicateCaptureCount = 0;
  let duplicateCaptureGrossPaise = 0;
  let duplicateCaptureRefundedPaise = 0;
  for (const tx of excessCapturedTxRows) {
    if (tx.is_primary_settlement === true) continue;
    const txStatus = String(tx.status || '');
    if (txStatus === 'captured' || txStatus === 'partially_refunded' || txStatus === 'refunded') {
      duplicateCaptureCount += 1;
      const cap =
        tx.captured_amount_paise != null
          ? Math.max(0, Number(tx.captured_amount_paise ?? 0))
          : Math.max(0, Math.round(Number(tx.amount ?? 0) * 100));
      const ref = Math.max(0, Number(tx.refunded_amount_paise ?? 0));
      duplicateCaptureGrossPaise += cap;
      duplicateCaptureRefundedPaise += ref;
    }
  }

  const grossCapturedPayments = roundInr(grossCapturedPaise / 100);
  const processedRefundsTotal = roundInr(processedRefundsPaise / 100);
  const netCapturedRevenue = roundInr(Math.max(0, grossCapturedPaise - processedRefundsPaise) / 100);
  const duplicateCaptureGrossAmount = roundInr(duplicateCaptureGrossPaise / 100);
  const duplicateCaptureRefundedAmount = roundInr(duplicateCaptureRefundedPaise / 100);
  const duplicateCaptureAmount = roundInr(
    Math.max(0, duplicateCaptureGrossPaise - duplicateCaptureRefundedPaise) / 100
  );

  return {
    grossCapturedPayments,
    processedRefundsTotal,
    netCapturedRevenue,
    pendingPaymentOrders,
    paidOrders,
    failedPayments,
    partiallyRefundedOrders,
    refundedOrders,
    manualReviewOrders,
    duplicateCaptureCount,
    duplicateCaptureGrossAmount,
    duplicateCaptureRefundedAmount,
    duplicateCaptureAmount,
  };
}

export function emptyAdminDashboardData(): AdminDashboardData {
  return {
    stats: {
      totalProducts: 0,
      activeProducts: 0,
      outOfStockProducts: 0,
      totalCategories: 0,
      totalOrders: 0,
      pendingOrders: 0,
      completedOrders: 0,
      todayOrders: 0,
      totalRevenue: 0,
    },
    paymentMetrics: {
      grossCapturedPayments: 0,
      processedRefundsTotal: 0,
      netCapturedRevenue: 0,
      pendingPaymentOrders: 0,
      paidOrders: 0,
      failedPayments: 0,
      partiallyRefundedOrders: 0,
      refundedOrders: 0,
      manualReviewOrders: 0,
      duplicateCaptureCount: 0,
      duplicateCaptureGrossAmount: 0,
      duplicateCaptureRefundedAmount: 0,
      duplicateCaptureAmount: 0,
    },
    statusCounts: {
      New: 0,
      Accepted: 0,
      Packed: 0,
      Shipped: 0,
      Delivered: 0,
      Cancelled: 0,
    },
    recentOrders: [],
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * Verifies the caller has a valid Supabase Auth session and is_admin = true in public.profiles.
 * Server-only helper.
 */
export async function verifyAdminSession() {
  if (typeof window !== 'undefined') {
    throw new Error('SECURITY VIOLATION: verifyAdminSession cannot run in the browser.');
  }

  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return {
      status: 'unauthenticated' as const,
      supabase,
      user: null,
      adminName: null,
    };
  }

  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('is_admin, name')
    .eq('id', user.id)
    .maybeSingle();

  if (profileError || !profile?.is_admin) {
    return {
      status: 'forbidden' as const,
      supabase,
      user,
      adminName: null,
    };
  }

  return {
    status: 'authorized' as const,
    supabase,
    user,
    adminName: profile.name || user.email || 'Admin',
  };
}

/**
 * Queries live aggregate counts, financial payment metrics, pipeline status counts,
 * and recent orders using the authenticated admin Supabase client.
 */
export async function fetchAdminDashboardDataFromClient(
  supabase: SupabaseClient
): Promise<AdminDashboardData> {
  const startOfToday = new Date();
  startOfToday.setUTCHours(0, 0, 0, 0);
  const startOfTodayIso = startOfToday.toISOString();

  const [
    totalProductsRes,
    activeProductsRes,
    outOfStockRes,
    totalCategoriesRes,
    totalOrdersRes,
    pendingOrdersRes,
    completedOrdersRes,
    cancelledOrdersRes,
    newOrdersRes,
    acceptedOrdersRes,
    packedOrdersRes,
    shippedOrdersRes,
    todayOrdersRes,
    revenueRowsRes,
    recentOrdersRes,
    financialOrdersRes,
    duplicateCaptureRes,
  ] = await Promise.all([
    supabase.from('products').select('id', { count: 'exact', head: true }),
    supabase.from('products').select('id', { count: 'exact', head: true }).eq('is_active', true),
    supabase.from('products').select('id', { count: 'exact', head: true }).lte('stock', 0),
    supabase.from('categories').select('id', { count: 'exact', head: true }),
    supabase.from('orders').select('id', { count: 'exact', head: true }),
    supabase
      .from('orders')
      .select('id', { count: 'exact', head: true })
      .in('status', ['New', 'Accepted', 'Packed', 'Shipped']),
    supabase.from('orders').select('id', { count: 'exact', head: true }).eq('status', 'Delivered'),
    supabase.from('orders').select('id', { count: 'exact', head: true }).eq('status', 'Cancelled'),
    supabase.from('orders').select('id', { count: 'exact', head: true }).eq('status', 'New'),
    supabase.from('orders').select('id', { count: 'exact', head: true }).eq('status', 'Accepted'),
    supabase.from('orders').select('id', { count: 'exact', head: true }).eq('status', 'Packed'),
    supabase.from('orders').select('id', { count: 'exact', head: true }).eq('status', 'Shipped'),
    supabase
      .from('orders')
      .select('id', { count: 'exact', head: true })
      .gte('created_at', startOfTodayIso),
    supabase
      .from('orders')
      .select('total_amount, captured_amount_paise, refunded_amount_paise, status, payment_status')
      .neq('status', 'Cancelled')
      .eq('payment_status', 'paid'),
    supabase
      .from('orders')
      .select('id, order_number, customer_name, status, payment_status, payment_method, total_amount, requires_manual_review, created_at')
      .order('created_at', { ascending: false })
      .limit(5),
    supabase
      .from('orders')
      .select('total_amount, captured_amount_paise, refunded_amount_paise, status, payment_status, requires_manual_review'),
    supabase
      .from('payment_transactions')
      .select('captured_amount_paise, refunded_amount_paise, amount, status, is_primary_settlement')
      .eq('is_primary_settlement', false),
  ]);

  const coreResponses = [
    totalProductsRes,
    activeProductsRes,
    outOfStockRes,
    totalCategoriesRes,
    totalOrdersRes,
    pendingOrdersRes,
    completedOrdersRes,
    cancelledOrdersRes,
    newOrdersRes,
    acceptedOrdersRes,
    packedOrdersRes,
    shippedOrdersRes,
    todayOrdersRes,
    revenueRowsRes,
    recentOrdersRes,
  ];

  const firstError = coreResponses.find((r) => r.error)?.error;
  if (firstError) {
    throw new Error(`Dashboard query failed: ${firstError.message}`);
  }

  const financialRows =
    !financialOrdersRes.error && Array.isArray(financialOrdersRes.data)
      ? financialOrdersRes.data
      : ((revenueRowsRes.data || []) as RevenueOrderRow[]);

  const duplicateRows =
    !duplicateCaptureRes.error && Array.isArray(duplicateCaptureRes.data)
      ? duplicateCaptureRes.data
      : [];

  const paymentMetrics = computeDashboardPaymentBreakdown(financialRows, duplicateRows);

  const fallbackPaidRevenue = computeDashboardRevenue((revenueRowsRes.data || []) as RevenueOrderRow[]);
  const totalRevenue =
    !financialOrdersRes.error && Array.isArray(financialOrdersRes.data)
      ? paymentMetrics.netCapturedRevenue
      : fallbackPaidRevenue;

  const recentOrders: AdminRecentOrder[] = (recentOrdersRes.data || []).map((row) => ({
    id: String(row.id),
    order_number: String(row.order_number),
    customer_name: String(row.customer_name),
    status: row.status as AdminOrderStatus,
    payment_status: (row.payment_status || 'pending') as AdminPaymentStatus,
    payment_method: String(row.payment_method || ''),
    total_amount: Number(row.total_amount ?? 0),
    requires_manual_review: Boolean((row as Record<string, unknown>).requires_manual_review),
    created_at: String(row.created_at),
  }));

  const completedCount = completedOrdersRes.count ?? 0;

  return {
    stats: {
      totalProducts: totalProductsRes.count ?? 0,
      activeProducts: activeProductsRes.count ?? 0,
      outOfStockProducts: outOfStockRes.count ?? 0,
      totalCategories: totalCategoriesRes.count ?? 0,
      totalOrders: totalOrdersRes.count ?? 0,
      pendingOrders: pendingOrdersRes.count ?? 0,
      completedOrders: completedCount,
      todayOrders: todayOrdersRes.count ?? 0,
      totalRevenue,
    },
    paymentMetrics: {
      ...paymentMetrics,
      ...(totalRevenue !== paymentMetrics.netCapturedRevenue
        ? {
            grossCapturedPayments: totalRevenue,
            netCapturedRevenue: totalRevenue,
          }
        : {}),
    },
    statusCounts: {
      New: newOrdersRes.count ?? 0,
      Accepted: acceptedOrdersRes.count ?? 0,
      Packed: packedOrdersRes.count ?? 0,
      Shipped: shippedOrdersRes.count ?? 0,
      Delivered: completedCount,
      Cancelled: cancelledOrdersRes.count ?? 0,
    },
    recentOrders,
    fetchedAt: new Date().toISOString(),
  };
}
