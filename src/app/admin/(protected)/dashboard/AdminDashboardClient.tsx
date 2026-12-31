'use client';

import React, { useEffect, useState, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import Image from 'next/image';
import { motion, AnimatePresence } from 'framer-motion';
import {
  LayoutDashboard,
  ShoppingBag,
  Bell,
  LogOut,
  Leaf,
  Package,
  IndianRupee,
  Search,
  X,
  ChevronRight,
  Phone,
  MapPin,
  CreditCard,
  Clock,
  CheckCircle2,
  Truck,
  PackageCheck,
  Ban,
  RefreshCw,
  Eye,
  Download,
  Printer,
  Plus,
  Tag,
  AlertTriangle,
  ExternalLink,
  Edit,
  Power,
  ChevronLeft,
  Trash2
} from 'lucide-react';
import { useAuth } from '@/store/useAuth';
import type {
  AdminDashboardData,
  AdminOrderStatus,
  AdminPaymentStatus,
} from '@/lib/admin/dashboard';
import type {
  AdminOrderDetail,
  AdminOrderStatusFilter,
  AdminOrderSummary,
  AdminOrdersListResult,
  AdminPaymentStatusFilter,
} from '@/lib/admin/orders';
import type {
  AdminProductsListResult,
  AdminProductStatusFilter,
  AdminProductStockFilter,
} from '@/lib/admin/products';
import {
  isCouponExpired,
  isCouponScheduled,
  isCouponUsageExhausted,
  type AdminCoupon,
  type AdminCouponStatusFilter,
  type AdminCouponTypeFilter,
  type CouponDiscountType,
} from '@/lib/admin/coupons';
import { Category, Product } from '@/lib/supabase';
import { encodePublicAssetPath } from '@/lib/products';
import { Button } from '@/components/ui/button';
import { AdminPaymentsTabPanel } from './AdminPaymentsPanel';

// ─── Status config ────────────────────────────────────────────────────────────
const STATUS_CONFIG = {
  New:       { color: 'bg-blue-500/20 text-blue-400 border-blue-500/30',    icon: Clock,         next: 'Accepted'  },
  Accepted:  { color: 'bg-amber-500/20 text-amber-400 border-amber-500/30', icon: CheckCircle2,  next: 'Packed'    },
  Packed:    { color: 'bg-purple-500/20 text-purple-400 border-purple-500/30', icon: PackageCheck, next: 'Shipped'  },
  Shipped:   { color: 'bg-cyan-500/20 text-cyan-400 border-cyan-500/30',    icon: Truck,         next: 'Delivered' },
  Delivered: { color: 'bg-green-500/20 text-green-400 border-green-500/30', icon: CheckCircle2,  next: null        },
  Cancelled: { color: 'bg-red-500/20 text-red-400 border-red-500/30',       icon: Ban,           next: null        },
};

const STATUS_FLOW: AdminOrderStatus[] = ['New', 'Accepted', 'Packed', 'Shipped', 'Delivered'];

const PAYMENT_STATUS_CONFIG: Record<AdminPaymentStatus, { label: string; color: string }> = {
  paid: { label: 'Paid', color: 'bg-green-500/20 text-green-400 border-green-500/30' },
  pending: { label: 'Pending', color: 'bg-amber-500/20 text-amber-400 border-amber-500/30' },
  failed: { label: 'Failed', color: 'bg-red-500/20 text-red-400 border-red-500/30' },
  partially_refunded: {
    label: 'Partially Refunded',
    color: 'bg-purple-500/20 text-purple-300 border-purple-500/30',
  },
  refunded: { label: 'Refunded', color: 'bg-purple-500/20 text-purple-400 border-purple-500/30' },
};

const formatCurrency = (n: number) =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 }).format(n);

const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

const toDateTimeLocalInput = (iso: string | null) => {
  if (!iso) return '';
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

// ─── Metric Card ─────────────────────────────────────────────────────────────
function MetricCard({ title, value, icon: Icon, color, sub }: { title: string; value: string; icon: React.ElementType; color: string; sub?: string }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      className="bg-white/5 border border-white/10 rounded-2xl p-5 flex items-start justify-between gap-3"
    >
      <div>
        <div className="min-w-0">
          <p className="text-xs font-bold text-white/40 uppercase tracking-wider mb-1">{title}</p>
          <p className="text-2xl font-black text-white break-words">{value}</p>
          {sub && <p className="text-xs text-white/30 mt-1">{sub}</p>}
        </div>
      </div>
      <div className={`w-11 h-11 rounded-xl flex items-center justify-center flex-shrink-0 ${color}`}>
        <Icon className="h-5 w-5" />
      </div>
    </motion.div>
  );
}

// ─── Status Badge ─────────────────────────────────────────────────────────────
function StatusBadge({ status }: { status: AdminOrderStatus }) {
  const cfg = STATUS_CONFIG[status] || STATUS_CONFIG.New;
  const Icon = cfg.icon;
  return (
    <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-xs font-bold ${cfg.color}`}>
      <Icon className="h-3 w-3" />
      {status}
    </span>
  );
}

function PaymentStatusBadge({ status }: { status: AdminPaymentStatus }) {
  const cfg = PAYMENT_STATUS_CONFIG[status] || PAYMENT_STATUS_CONFIG.pending;
  return (
    <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full border text-[11px] font-bold ${cfg.color}`}>
      {cfg.label}
    </span>
  );
}

// ─── Order Detail Drawer ──────────────────────────────────────────────────────
function OrderDetailDrawer({
  order,
  isLoading,
  error,
  onRetry,
  onClose,
  onStatusUpdate,
  onInspectPayment,
}: {
  order: AdminOrderDetail | null;
  isLoading: boolean;
  error: string | null;
  onRetry: () => void;
  onClose: () => void;
  onStatusUpdate: (id: string, status: AdminOrderStatus) => Promise<void>;
  onInspectPayment?: (paymentTxId: string) => void;
}) {
  const cfg = STATUS_CONFIG[order?.status || 'New'] || STATUS_CONFIG.New;
  const currentStep = order ? STATUS_FLOW.indexOf(order.status) : 0;
  const [updating, setUpdating] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);

  const isPaymentBlocked = Boolean(
    order?.fulfillment_block_reason ||
      order?.payment_status === 'pending' ||
      order?.payment_status === 'failed' ||
      order?.payment_status === 'refunded' ||
      order?.requires_manual_review ||
      order?.has_unresolved_refund
  );
  const isPaidOrderCancelBlocked =
    order?.payment_status === 'paid' || order?.payment_status === 'partially_refunded';

  const handleAdvance = async () => {
    if (!order) return;
    const next = cfg.next as AdminOrderStatus | null;
    if (!next) return;
    setStatusError(null);
    setUpdating(true);
    try {
      await onStatusUpdate(order.id, next);
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Failed to update order status.');
    } finally {
      setUpdating(false);
    }
  };

  const handleCancel = async () => {
    if (!order) return;
    setStatusError(null);
    setUpdating(true);
    try {
      await onStatusUpdate(order.id, 'Cancelled');
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Failed to cancel order.');
    } finally {
      setUpdating(false);
    }
  };

  const handlePrint = () => {
    if (!order) return;
    window.open(`/order-confirmation?orderNumber=${order.order_number}`, '_blank');
  };

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="fixed inset-0 z-50 flex"
    >
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={onClose} />

      {/* Drawer */}
      <motion.div
        initial={{ x: '100%' }}
        animate={{ x: 0 }}
        exit={{ x: '100%' }}
        transition={{ type: 'spring', damping: 30, stiffness: 300 }}
        className="ml-auto relative w-full max-w-lg h-full bg-[#0d1f13] border-l border-white/10 overflow-y-auto"
      >
        {/* Header */}
        <div className="sticky top-0 bg-[#0d1f13]/95 backdrop-blur border-b border-white/10 px-6 py-4 flex items-center justify-between z-10">
          <div>
            <p className="text-xs text-white/40 font-bold uppercase tracking-wider">Order Details</p>
            <h2 className="text-lg font-black text-white font-mono">
              {order ? order.order_number : 'Loading order...'}
            </h2>
          </div>
          <div className="flex items-center gap-2">
            {order && (
              <button
                onClick={handlePrint}
                title="Print Customer Invoice"
                className="px-3 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 flex items-center gap-1.5 text-xs text-white/70 hover:text-white transition-colors cursor-pointer"
              >
                <Printer className="h-3.5 w-3.5 text-[#4ade80]" />
                Invoice
              </button>
            )}
            <button onClick={onClose} className="w-8 h-8 rounded-full bg-white/5 hover:bg-white/10 flex items-center justify-center text-white/50 hover:text-white transition-colors cursor-pointer">
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {isLoading && !order ? (
          <div className="flex flex-col items-center justify-center py-24 text-white/40 gap-3">
            <div className="h-8 w-8 border-2 border-white/10 border-t-[#4ade80] rounded-full animate-spin" />
            <p className="text-xs font-bold uppercase tracking-wider">Loading order record...</p>
          </div>
        ) : error && !order ? (
          <div className="p-6">
            <div className="bg-red-500/10 border border-red-500/30 rounded-2xl p-4 space-y-3 text-xs text-red-300">
              <div className="flex items-center gap-2 font-medium">
                <AlertTriangle className="h-4 w-4 flex-shrink-0 text-red-400" />
                <span>{error}</span>
              </div>
              <button
                type="button"
                onClick={onRetry}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-500/20 hover:bg-red-500/30 text-red-200 font-bold cursor-pointer"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Retry
              </button>
            </div>
          </div>
        ) : order ? (
          <div className="p-6 space-y-6">
            {/* Status + Progress */}
            <div className="bg-white/5 border border-white/10 rounded-2xl p-4 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <StatusBadge status={order.status} />
                  <PaymentStatusBadge status={order.payment_status} />
                </div>
                <span className="text-xs text-white/30">{formatDate(order.created_at)}</span>
              </div>

              {/* Progress bar */}
              {order.status !== 'Cancelled' && (
                <div className="space-y-2">
                  <div className="flex gap-1.5">
                    {STATUS_FLOW.map((s, i) => (
                      <div
                        key={s}
                        className={`h-1.5 flex-1 rounded-full transition-all duration-500 ${
                          i <= currentStep ? 'bg-[#4ade80]' : 'bg-white/10'
                        }`}
                      />
                    ))}
                  </div>
                  <div className="flex justify-between text-[10px] text-white/30 font-bold">
                    {STATUS_FLOW.map(s => <span key={s}>{s}</span>)}
                  </div>
                </div>
              )}

              {isPaymentBlocked && order.status !== 'Cancelled' && order.status !== 'Delivered' && (
                <p className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-xl px-3 py-2">
                  {order.fulfillment_block_reason ||
                    `Fulfillment progression is blocked while payment status is ${order.payment_status}.`}
                </p>
              )}

              {statusError && (
                <p className="text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded-xl px-3 py-2">
                  {statusError}
                </p>
              )}

              {/* Actions */}
              <div className="flex gap-2 pt-1">
                {cfg.next && (
                  <button
                    onClick={handleAdvance}
                    disabled={updating || isPaymentBlocked}
                    className="flex-1 py-2.5 bg-gradient-to-r from-[#1e3b26] to-[#2d5a3d] hover:from-[#2d5a3d] hover:to-[#3d7a53] border border-[#4ade80]/20 rounded-xl text-sm font-bold text-white transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2 cursor-pointer"
                  >
                    {updating ? <RefreshCw className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4 text-[#4ade80]" />}
                    Mark as {cfg.next}
                  </button>
                )}
                {order.status !== 'Cancelled' && order.status !== 'Delivered' && !isPaidOrderCancelBlocked && (
                  <button
                    onClick={handleCancel}
                    disabled={updating}
                    className="px-4 py-2.5 bg-red-500/10 hover:bg-red-500/20 border border-red-500/30 rounded-xl text-sm font-bold text-red-400 transition-all disabled:opacity-50 flex items-center gap-2 cursor-pointer"
                  >
                    <Ban className="h-4 w-4" />
                    Cancel Unpaid
                  </button>
                )}
              </div>
              {isPaidOrderCancelBlocked && order.status !== 'Cancelled' && order.status !== 'Delivered' && order.payment_transactions.length > 0 && onInspectPayment && (
                <button
                  type="button"
                  onClick={() => onInspectPayment(order.payment_transactions[0].id)}
                  className="w-full py-2 px-3 bg-white/5 hover:bg-white/10 border border-white/10 rounded-xl text-xs font-bold text-[#b08953] transition-colors cursor-pointer"
                >
                  Open Payment &amp; Refund Controls to Issue Refund
                </button>
              )}
            </div>

            {/* Customer Info */}
            <div className="bg-white/5 border border-white/10 rounded-2xl p-4 space-y-3">
              <h3 className="text-xs font-black text-white/40 uppercase tracking-wider">Customer Information</h3>
              <div className="space-y-2">
                <p className="font-bold text-white">{order.customer_name}</p>
                <a href={`mailto:${order.customer_email}`} className="flex items-center gap-2 text-sm text-white/50 hover:text-[#4ade80] transition-colors">
                  <span className="text-[10px] font-bold text-white/25 uppercase w-12">Email</span>
                  {order.customer_email}
                </a>
                {order.customer_phone && (
                  <div className="flex items-center gap-2 text-sm text-white/50">
                    <Phone className="h-3.5 w-3.5 flex-shrink-0 text-white/25" />
                    {order.customer_phone}
                  </div>
                )}
              </div>
            </div>

            {/* Shipping Address */}
            <div className="bg-white/5 border border-white/10 rounded-2xl p-4 space-y-2">
              <h3 className="text-xs font-black text-white/40 uppercase tracking-wider flex items-center gap-1.5">
                <MapPin className="h-3.5 w-3.5" /> Shipping Address
              </h3>
              <p className="text-sm text-white/70 leading-relaxed">
                {order.shipping_address},<br />
                {order.shipping_city}, {order.shipping_state} – {order.shipping_zip_code}
              </p>
              {order.notes && (
                <p className="text-xs text-white/40 pt-1 border-t border-white/5">
                  Note: {order.notes}
                </p>
              )}
            </div>

            {/* Order Items */}
            <div className="bg-white/5 border border-white/10 rounded-2xl p-4 space-y-3">
              <h3 className="text-xs font-black text-white/40 uppercase tracking-wider">
                Order Items ({order.order_items?.length || 0})
              </h3>
              {order.order_items.length === 0 ? (
                <p className="text-xs text-white/30">No line items recorded for this order.</p>
              ) : (
                <div className="space-y-2">
                  {order.order_items.map(item => (
                    <div key={item.id} className="flex items-center justify-between py-2 border-b border-white/5 last:border-0">
                      <div>
                        <p className="text-sm font-bold text-white">{item.product_name}</p>
                        <p className="text-xs text-white/30">
                          {item.weight ? `${item.weight} × ` : 'Qty '}{item.quantity}
                        </p>
                      </div>
                      <span className="text-sm font-bold text-[#b08953]">
                        {formatCurrency(item.product_price * item.quantity)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Payment & Total */}
            <div className="bg-white/5 border border-white/10 rounded-2xl p-4 space-y-3">
              <h3 className="text-xs font-black text-white/40 uppercase tracking-wider flex items-center gap-1.5">
                <CreditCard className="h-3.5 w-3.5" /> Payment Summary (Read-Only)
              </h3>
              <div className="space-y-2 text-sm">
                <div className="flex justify-between text-white/50">
                  <span>Subtotal</span>
                  <span>{formatCurrency(order.subtotal)}</span>
                </div>
                <div className="flex justify-between text-white/50">
                  <span>Shipping</span>
                  <span>{order.shipping_cost === 0 ? 'Free' : formatCurrency(order.shipping_cost)}</span>
                </div>
                {order.discount_amount > 0 && (
                  <div className="flex justify-between text-green-400">
                    <span>Discount{order.coupon_code ? ` (${order.coupon_code})` : ''}</span>
                    <span>−{formatCurrency(order.discount_amount)}</span>
                  </div>
                )}
                <div className="flex justify-between font-black text-white border-t border-white/10 pt-2 mt-1 text-base">
                  <span>Total</span>
                  <span className="text-[#b08953]">{formatCurrency(order.total_amount)}</span>
                </div>
                <div className="flex items-center justify-between gap-2 pt-1">
                  <div className="flex items-center gap-2">
                    <span className="text-white/30 text-xs uppercase font-bold">Method:</span>
                    <span className="text-xs font-bold text-white uppercase">{order.payment_method}</span>
                  </div>
                  <PaymentStatusBadge status={order.payment_status} />
                </div>
              </div>

              <div className="border-t border-white/10 pt-3 space-y-2">
                <p className="text-[11px] font-black text-white/40 uppercase tracking-wider">
                  Gateway Transactions
                </p>
                {order.payment_transactions.length === 0 ? (
                  <p className="text-xs text-white/35">No payment gateway transaction recorded.</p>
                ) : (
                  <div className="space-y-2">
                    {order.payment_transactions.map((tx) => (
                      <div key={tx.id} className="rounded-xl bg-white/5 border border-white/10 px-3 py-2 text-xs space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold text-white uppercase">
                            {tx.gateway} · {tx.is_primary_settlement ? 'Primary' : 'Duplicate Capture'}
                          </span>
                          <span className="font-bold text-white/70 uppercase">{tx.status}</span>
                        </div>
                        {tx.razorpay_payment_id && (
                          <p className="text-white/50 font-mono text-[11px]">Payment ID: {tx.razorpay_payment_id}</p>
                        )}
                        {tx.razorpay_order_id && (
                          <p className="text-white/40 font-mono text-[11px]">Gateway Order: {tx.razorpay_order_id}</p>
                        )}
                        <div className="flex items-center justify-between text-white/40 text-[11px]">
                          <span>{tx.currency} {formatCurrency(tx.amount)}</span>
                          <span>{formatDate(tx.created_at)}</span>
                        </div>
                        {tx.error_description && (
                          <p className="text-red-300 text-[11px]">{tx.error_description}</p>
                        )}
                        {onInspectPayment && (
                          <button
                            type="button"
                            onClick={() => onInspectPayment(tx.id)}
                            className="text-[11px] font-bold text-[#4ade80] hover:underline pt-0.5 cursor-pointer"
                          >
                            Inspect Payment &amp; Refunds →
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        ) : null}
      </motion.div>
    </motion.div>
  );
}

interface AdminDashboardClientProps {
  initialDashboardData: AdminDashboardData;
  initialError: string | null;
  adminName: string;
}

// ─── Main Dashboard Client ────────────────────────────────────────────────────
export function AdminDashboardClient({
  initialDashboardData,
  initialError,
  adminName,
}: AdminDashboardClientProps) {
  const router = useRouter();
  const { user, logout, initialize, isInitialized } = useAuth();

  const [dashboardData, setDashboardData] = useState<AdminDashboardData>(initialDashboardData);
  const [dashboardError, setDashboardError] = useState<string | null>(initialError);
  const [isRefreshingDashboard, setIsRefreshingDashboard] = useState(false);

  const [activeTab, setActiveTab] = useState<'overview' | 'orders' | 'payments' | 'products' | 'coupons'>('overview');
  const [selectedPaymentTxId, setSelectedPaymentTxId] = useState<string | null>(null);

  // Orders state (live Supabase)
  const [ordersList, setOrdersList] = useState<AdminOrderSummary[]>([]);
  const [orderStatusCounts, setOrderStatusCounts] = useState<Record<AdminOrderStatus, number>>({
    New: initialDashboardData.statusCounts.New ?? 0,
    Accepted: initialDashboardData.statusCounts.Accepted ?? 0,
    Packed: initialDashboardData.statusCounts.Packed ?? 0,
    Shipped: initialDashboardData.statusCounts.Shipped ?? 0,
    Delivered: initialDashboardData.statusCounts.Delivered ?? 0,
    Cancelled: initialDashboardData.statusCounts.Cancelled ?? 0,
  });
  const [ordersPage, setOrdersPage] = useState(1);
  const [ordersTotalPages, setOrdersTotalPages] = useState(1);
  const [ordersTotalCount, setOrdersTotalCount] = useState(0);
  const [isLoadingOrders, setIsLoadingOrders] = useState(true);
  const [ordersError, setOrdersError] = useState<string | null>(null);
  const [orderFeedback, setOrderFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);
  const [activeOrderId, setActiveOrderId] = useState<string | null>(null);
  const [selectedOrderDetail, setSelectedOrderDetail] = useState<AdminOrderDetail | null>(null);
  const [isLoadingOrderDetail, setIsLoadingOrderDetail] = useState(false);
  const [orderDetailError, setOrderDetailError] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [debouncedOrderSearch, setDebouncedOrderSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<AdminOrderStatusFilter>('All');
  const [paymentStatusFilter, setPaymentStatusFilter] = useState<AdminPaymentStatusFilter>('all');
  const [showNotifPanel, setShowNotifPanel] = useState(false);

  // Products state (live Supabase)
  const [productsList, setProductsList] = useState<Product[]>([]);
  const [categoriesList, setCategoriesList] = useState<Category[]>([]);
  const [productsPage, setProductsPage] = useState(1);
  const [productsTotalPages, setProductsTotalPages] = useState(1);
  const [productsTotalCount, setProductsTotalCount] = useState(0);
  const [isLoadingProducts, setIsLoadingProducts] = useState(true);
  const [productsError, setProductsError] = useState<string | null>(null);
  const [productFeedback, setProductFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);
  const [mutatingProductIds, setMutatingProductIds] = useState<Record<string, boolean>>({});

  const [productSearch, setProductSearch] = useState('');
  const [debouncedProductSearch, setDebouncedProductSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [productStatusFilter, setProductStatusFilter] = useState<AdminProductStatusFilter>('all');
  const [productStockFilter, setProductStockFilter] = useState<AdminProductStockFilter>('all');

  const [isProductModalOpen, setIsProductModalOpen] = useState(false);
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [isSavingProduct, setIsSavingProduct] = useState(false);
  const [productFormError, setProductFormError] = useState<string | null>(null);
  const [productConflictLatest, setProductConflictLatest] = useState<Product | null>(null);
  const [productForm, setProductForm] = useState({
    name: '',
    slug: '',
    category_id: '',
    price: '350',
    original_price: '',
    weight: '500ml',
    stock: '50',
    description: '',
    image_url: '',
    is_featured: false,
    is_active: true,
  });

  // Coupons state (live Supabase)
  const [coupons, setCoupons] = useState<AdminCoupon[]>([]);
  const [isLoadingCoupons, setIsLoadingCoupons] = useState(true);
  const [couponsError, setCouponsError] = useState<string | null>(null);
  const [couponFeedback, setCouponFeedback] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);
  const [mutatingCouponIds, setMutatingCouponIds] = useState<Record<string, boolean>>({});
  const [couponSearch, setCouponSearch] = useState('');
  const [debouncedCouponSearch, setDebouncedCouponSearch] = useState('');
  const [couponStatusFilter, setCouponStatusFilter] = useState<AdminCouponStatusFilter>('all');
  const [couponTypeFilter, setCouponTypeFilter] = useState<AdminCouponTypeFilter>('all');

  const [isCouponModalOpen, setIsCouponModalOpen] = useState(false);
  const [editingCoupon, setEditingCoupon] = useState<AdminCoupon | null>(null);
  const [isSavingCoupon, setIsSavingCoupon] = useState(false);
  const [couponFormError, setCouponFormError] = useState<string | null>(null);
  const [couponForm, setCouponForm] = useState({
    code: '',
    discount_type: 'percentage' as CouponDiscountType,
    discount_value: '10',
    min_order_amount: '500',
    max_discount_amount: '',
    usage_limit: '',
    starts_at: '',
    expires_at: '',
    is_active: true,
  });

  // Refresh live Overview stats from protected server endpoint
  const handleRefreshDashboard = useCallback(async () => {
    setIsRefreshingDashboard(true);
    setDashboardError(null);
    try {
      const response = await fetch('/api/admin/dashboard', { cache: 'no-store' });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error || 'Unable to refresh live dashboard metrics.');
      }
      const nextData = (await response.json()) as AdminDashboardData;
      setDashboardData(nextData);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Unable to refresh live dashboard metrics.';
      setDashboardError(message);
    } finally {
      setIsRefreshingDashboard(false);
    }
  }, []);

  // Debounce product search input
  useEffect(() => {
    const timer = setTimeout(() => {
      if (productSearch !== debouncedProductSearch) {
        setIsLoadingProducts(true);
        setDebouncedProductSearch(productSearch);
        setProductsPage(1);
      }
    }, 250);
    return () => clearTimeout(timer);
  }, [productSearch, debouncedProductSearch]);

  // Fetch paginated live products & categories from protected admin API
  const fetchLiveProducts = useCallback(async () => {
    setIsLoadingProducts(true);
    setProductsError(null);
    try {
      const params = new URLSearchParams({
        page: String(productsPage),
        pageSize: '20',
        search: debouncedProductSearch,
        categoryId: categoryFilter,
        status: productStatusFilter,
        stock: productStockFilter,
      });
      const response = await fetch(`/api/admin/products?${params.toString()}`, {
        cache: 'no-store',
      });
      const body = (await response.json().catch(() => null)) as
        | (AdminProductsListResult & { error?: string })
        | null;

      if (!response.ok || !body) {
        throw new Error(body?.error || 'Unable to load products from database.');
      }

      setProductsList(body.products);
      setCategoriesList(body.categories);
      setProductsTotalCount(body.totalCount);
      setProductsTotalPages(body.totalPages);
      if (body.page !== productsPage) {
        setProductsPage(body.page);
      }
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Unable to load products from database.';
      setProductsError(message);
    } finally {
      setIsLoadingProducts(false);
    }
  }, [productsPage, debouncedProductSearch, categoryFilter, productStatusFilter, productStockFilter]);

  // Debounce coupon search input
  useEffect(() => {
    const timer = setTimeout(() => {
      if (couponSearch !== debouncedCouponSearch) {
        setIsLoadingCoupons(true);
        setDebouncedCouponSearch(couponSearch);
      }
    }, 250);
    return () => clearTimeout(timer);
  }, [couponSearch, debouncedCouponSearch]);

  // Fetch live coupons from protected admin API
  const fetchLiveCoupons = useCallback(async () => {
    setIsLoadingCoupons(true);
    setCouponsError(null);
    try {
      const params = new URLSearchParams({
        search: debouncedCouponSearch,
        status: couponStatusFilter,
        type: couponTypeFilter,
      });
      const response = await fetch(`/api/admin/coupons?${params.toString()}`, {
        cache: 'no-store',
      });
      const body = (await response.json().catch(() => null)) as
        | { coupons?: AdminCoupon[]; error?: string }
        | null;

      if (!response.ok || !body?.coupons) {
        throw new Error(body?.error || 'Unable to load coupons from database.');
      }
      setCoupons(body.coupons);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Unable to load coupons from database.';
      setCouponsError(message);
    } finally {
      setIsLoadingCoupons(false);
    }
  }, [debouncedCouponSearch, couponStatusFilter, couponTypeFilter]);

  // Load live coupons whenever admin is verified or filters change
  useEffect(() => {
    if (!user?.isAdmin) return;
    let active = true;

    const params = new URLSearchParams({
      search: debouncedCouponSearch,
      status: couponStatusFilter,
      type: couponTypeFilter,
    });

    fetch(`/api/admin/coupons?${params.toString()}`, { cache: 'no-store' })
      .then(async (response) => {
        const body = (await response.json().catch(() => null)) as
          | { coupons?: AdminCoupon[]; error?: string }
          | null;
        if (!active) return;
        if (!response.ok || !body?.coupons) {
          throw new Error(body?.error || 'Unable to load coupons from database.');
        }
        setCoupons(body.coupons);
        setCouponsError(null);
      })
      .catch((err) => {
        if (!active) return;
        const message =
          err instanceof Error ? err.message : 'Unable to load coupons from database.';
        setCouponsError(message);
      })
      .finally(() => {
        if (active) {
          setIsLoadingCoupons(false);
        }
      });

    return () => {
      active = false;
    };
  }, [user?.isAdmin, debouncedCouponSearch, couponStatusFilter, couponTypeFilter]);

  // Auth guard
  useEffect(() => {
    if (!isInitialized) { initialize(); return; }
    if (!user) { router.replace('/admin/login'); return; }
    if (!user.isAdmin) { router.replace('/'); }
  }, [user, isInitialized, initialize, router]);

  // Debounce order search input
  useEffect(() => {
    const timer = setTimeout(() => {
      if (searchTerm !== debouncedOrderSearch) {
        setIsLoadingOrders(true);
        setDebouncedOrderSearch(searchTerm);
        setOrdersPage(1);
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [searchTerm, debouncedOrderSearch]);

  const fetchLiveOrders = useCallback(async () => {
    if (!user?.isAdmin) return;
    setIsLoadingOrders(true);
    setOrdersError(null);
    try {
      const params = new URLSearchParams({
        page: String(ordersPage),
        pageSize: '20',
        search: debouncedOrderSearch,
        status: statusFilter,
        paymentStatus: paymentStatusFilter,
      });
      const response = await fetch(`/api/admin/orders?${params.toString()}`, {
        cache: 'no-store',
      });
      const body = (await response.json().catch(() => null)) as
        | (AdminOrdersListResult & { error?: string })
        | null;
      if (!response.ok || !body) {
        throw new Error(body?.error || 'Unable to load orders from database.');
      }
      setOrdersList(body.orders);
      setOrderStatusCounts(body.statusCounts);
      setOrdersTotalCount(body.totalCount);
      setOrdersTotalPages(body.totalPages);
      if (body.page !== ordersPage) {
        setOrdersPage(body.page);
      }
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Unable to load orders from database.';
      setOrdersError(message);
    } finally {
      setIsLoadingOrders(false);
    }
  }, [user?.isAdmin, ordersPage, debouncedOrderSearch, statusFilter, paymentStatusFilter]);

  // Fetch live orders whenever admin is verified and filters/page change
  useEffect(() => {
    if (!user?.isAdmin) return;
    let active = true;

    const params = new URLSearchParams({
      page: String(ordersPage),
      pageSize: '20',
      search: debouncedOrderSearch,
      status: statusFilter,
      paymentStatus: paymentStatusFilter,
    });

    fetch(`/api/admin/orders?${params.toString()}`, { cache: 'no-store' })
      .then(async (response) => {
        const body = (await response.json().catch(() => null)) as
          | (AdminOrdersListResult & { error?: string })
          | null;
        if (!active) return;
        if (!response.ok || !body) {
          throw new Error(body?.error || 'Unable to load orders from database.');
        }
        setOrdersList(body.orders);
        setOrderStatusCounts(body.statusCounts);
        setOrdersTotalCount(body.totalCount);
        setOrdersTotalPages(body.totalPages);
        setOrdersError(null);
        if (body.page !== ordersPage) {
          setOrdersPage(body.page);
        }
      })
      .catch((err) => {
        if (!active) return;
        const message =
          err instanceof Error ? err.message : 'Unable to load orders from database.';
        setOrdersError(message);
      })
      .finally(() => {
        if (active) {
          setIsLoadingOrders(false);
        }
      });

    return () => {
      active = false;
    };
  }, [
    user?.isAdmin,
    ordersPage,
    debouncedOrderSearch,
    statusFilter,
    paymentStatusFilter,
  ]);

  // Fetch live products whenever admin is verified and filters/page change
  useEffect(() => {
    if (!user?.isAdmin) return;
    let active = true;

    const params = new URLSearchParams({
      page: String(productsPage),
      pageSize: '20',
      search: debouncedProductSearch,
      categoryId: categoryFilter,
      status: productStatusFilter,
      stock: productStockFilter,
    });

    fetch(`/api/admin/products?${params.toString()}`, { cache: 'no-store' })
      .then(async (response) => {
        const body = (await response.json().catch(() => null)) as
          | (AdminProductsListResult & { error?: string })
          | null;
        if (!active) return;
        if (!response.ok || !body) {
          throw new Error(body?.error || 'Unable to load products from database.');
        }
        setProductsList(body.products);
        setCategoriesList(body.categories);
        setProductsTotalCount(body.totalCount);
        setProductsTotalPages(body.totalPages);
        setProductsError(null);
        if (body.page !== productsPage) {
          setProductsPage(body.page);
        }
      })
      .catch((err) => {
        if (!active) return;
        const message =
          err instanceof Error ? err.message : 'Unable to load products from database.';
        setProductsError(message);
      })
      .finally(() => {
        if (active) {
          setIsLoadingProducts(false);
        }
      });

    return () => {
      active = false;
    };
  }, [
    user?.isAdmin,
    productsPage,
    debouncedProductSearch,
    categoryFilter,
    productStatusFilter,
    productStockFilter,
  ]);

  const openOrderDetail = useCallback(async (orderId: string) => {
    setActiveOrderId(orderId);
    setSelectedOrderDetail(null);
    setOrderDetailError(null);
    setIsLoadingOrderDetail(true);
    try {
      const response = await fetch(`/api/admin/orders/${orderId}`, {
        cache: 'no-store',
      });
      const body = (await response.json().catch(() => null)) as
        | { order?: AdminOrderDetail; error?: string }
        | null;
      if (!response.ok || !body?.order) {
        throw new Error(body?.error || 'Unable to load order details.');
      }
      setSelectedOrderDetail(body.order);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Unable to load order details.';
      setOrderDetailError(message);
    } finally {
      setIsLoadingOrderDetail(false);
    }
  }, []);

  const closeOrderDetail = useCallback(() => {
    setActiveOrderId(null);
    setSelectedOrderDetail(null);
    setOrderDetailError(null);
    setIsLoadingOrderDetail(false);
  }, []);

  const handleStatusUpdate = useCallback(
    async (orderId: string, status: AdminOrderStatus) => {
      setOrderFeedback(null);
      const response = await fetch(`/api/admin/orders/${orderId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      const body = (await response.json().catch(() => null)) as
        | { order?: AdminOrderDetail; error?: string }
        | null;
      if (!response.ok || !body?.order) {
        const message = body?.error || 'Failed to update order status.';
        setOrderFeedback({ type: 'error', text: message });
        throw new Error(message);
      }

      setSelectedOrderDetail(body.order);
      setOrderFeedback({
        type: 'success',
        text: `Order ${body.order.order_number} marked as ${body.order.status}.`,
      });
      await Promise.all([fetchLiveOrders(), handleRefreshDashboard()]);
    },
    [fetchLiveOrders, handleRefreshDashboard]
  );

  const handleLogout = async () => {
    await logout();
    router.replace('/admin/login');
  };

  // CSV Export
  const handleExportCSV = () => {
    const headers = ['Order Number', 'Date', 'Customer Name', 'Email', 'City', 'Status', 'Payment Status', 'Payment Method', 'Subtotal', 'Shipping', 'Discount', 'Total'];
    const rows = ordersList.map(o => [
      o.order_number,
      new Date(o.created_at).toISOString().split('T')[0],
      `"${(o.customer_name || '').replace(/"/g, '""')}"`,
      o.customer_email || '',
      `"${(o.shipping_city || '').replace(/"/g, '""')}"`,
      o.status,
      o.payment_status,
      o.payment_method,
      o.subtotal,
      o.shipping_cost,
      o.discount_amount,
      o.total_amount
    ]);
    const csvContent = 'data:text/csv;charset=utf-8,' + [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `rainbow_orders_${new Date().toISOString().split('T')[0]}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const openAddProductModal = () => {
    setEditingProduct(null);
    setProductFormError(null);
    setProductConflictLatest(null);
    setProductForm({
      name: '',
      slug: '',
      category_id: categoriesList[0]?.id || '',
      price: '350',
      original_price: '',
      weight: '500ml',
      stock: '50',
      description: '',
      image_url: '',
      is_featured: false,
      is_active: true,
    });
    setIsProductModalOpen(true);
  };

  const openEditProductModal = (product: Product) => {
    setEditingProduct(product);
    setProductFormError(null);
    setProductConflictLatest(null);
    setProductForm({
      name: product.name,
      slug: product.slug,
      category_id: product.category_id,
      price: String(product.price),
      original_price: product.original_price != null ? String(product.original_price) : '',
      weight: product.weight || '',
      stock: String(product.stock),
      description: product.description || '',
      image_url: product.image_url || '',
      is_featured: Boolean(product.is_featured),
      is_active: product.is_active !== false,
    });
    setIsProductModalOpen(true);
  };

  // Add or Edit Product Handler (persisted to Supabase)
  const handleSaveProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    setProductFormError(null);
    setProductFeedback(null);

    const trimmedName = productForm.name.trim();
    const trimmedWeight = productForm.weight.trim();
    const parsedPrice = Number(productForm.price);
    const parsedOriginal =
      productForm.original_price.trim() === '' ? null : Number(productForm.original_price);
    const parsedStock = Number(productForm.stock);

    if (trimmedName.length < 2) {
      setProductFormError('Product name must be at least 2 characters.');
      return;
    }
    if (!productForm.category_id) {
      setProductFormError('Please select a valid category.');
      return;
    }
    if (!trimmedWeight) {
      setProductFormError('Weight / pack size is required.');
      return;
    }
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
      setProductFormError('Price must be a valid non-negative number.');
      return;
    }
    if (parsedOriginal !== null && (!Number.isFinite(parsedOriginal) || parsedOriginal < parsedPrice)) {
      setProductFormError('Original price must be empty or greater than or equal to price.');
      return;
    }
    if (!Number.isInteger(parsedStock) || parsedStock < 0) {
      setProductFormError('Stock must be a whole number of 0 or more.');
      return;
    }

    setIsSavingProduct(true);
    try {
      const payload = {
        name: trimmedName,
        slug: productForm.slug.trim() || undefined,
        category_id: productForm.category_id,
        weight: trimmedWeight,
        price: parsedPrice,
        original_price: parsedOriginal,
        stock: parsedStock,
        image_url: productForm.image_url.trim(),
        description: productForm.description.trim(),
        is_featured: productForm.is_featured,
        is_active: productForm.is_active,
      };

      const isEditing = Boolean(editingProduct);
      const endpoint = isEditing
        ? `/api/admin/products/${editingProduct!.id}`
        : '/api/admin/products';
      const method = isEditing ? 'PATCH' : 'POST';

      const requestPayload = isEditing
        ? {
            ...payload,
            expectedUpdatedAt: editingProduct!.updated_at,
            expectedStock: editingProduct!.stock,
            ...(editingProduct!.stock_version !== undefined
              ? { expectedStockVersion: editingProduct!.stock_version }
              : {}),
          }
        : payload;

      const response = await fetch(endpoint, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestPayload),
      });

      const body = (await response.json().catch(() => null)) as
        | { product?: Product; currentProduct?: Product; code?: string; error?: string }
        | null;

      if (response.status === 409 && body?.currentProduct) {
        const latest = body.currentProduct;
        setProductsList((prev) =>
          prev.map((item) => (item.id === latest.id ? latest : item))
        );
        setProductConflictLatest(latest);
        setProductFormError(
          body.error ||
            `Concurrent edit detected (latest stock: ${latest.stock}). Reload latest values before saving.`
        );
        return;
      }

      if (!response.ok || !body?.product) {
        throw new Error(body?.error || 'Failed to save product.');
      }

      setProductConflictLatest(null);
      setIsProductModalOpen(false);
      setEditingProduct(null);
      setProductFeedback({
        type: 'success',
        text: isEditing
          ? `Updated "${body.product.name} (${body.product.weight})" in live catalog.`
          : `Created "${body.product.name} (${body.product.weight})" in live catalog.`,
      });
      await Promise.all([fetchLiveProducts(), handleRefreshDashboard()]);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to save product.';
      setProductFormError(message);
    } finally {
      setIsSavingProduct(false);
    }
  };

  // Toggle Active/Inactive status
  const handleToggleProductActive = async (product: Product) => {
    const nextActive = product.is_active === false;
    setProductFeedback(null);
    setMutatingProductIds((prev) => ({ ...prev, [product.id]: true }));
    try {
      const response = await fetch(`/api/admin/products/${product.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          is_active: nextActive,
          ...(product.updated_at ? { expectedUpdatedAt: product.updated_at } : {}),
        }),
      });
      const body = (await response.json().catch(() => null)) as
        | { product?: Product; currentProduct?: Product; error?: string }
        | null;

      if (response.status === 409 && body?.currentProduct) {
        const latest = body.currentProduct;
        setProductsList((prev) => prev.map((item) => (item.id === latest.id ? latest : item)));
        throw new Error(body.error || 'Product changed concurrently and list was refreshed. Please retry.');
      }

      if (!response.ok || !body?.product) {
        throw new Error(body?.error || 'Failed to update product status.');
      }

      setProductsList((prev) =>
        prev.map((item) => (item.id === product.id ? body.product! : item))
      );
      setProductFeedback({
        type: 'success',
        text: `${body.product.name} (${body.product.weight}) is now ${
          body.product.is_active ? 'Active' : 'Inactive'
        }.`,
      });
      void handleRefreshDashboard();
      if (productStatusFilter !== 'all') {
        void fetchLiveProducts();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to update product status.';
      setProductFeedback({ type: 'error', text: message });
    } finally {
      setMutatingProductIds((prev) => ({ ...prev, [product.id]: false }));
    }
  };

  // Quick Stock Update (persisted to Supabase)
  const handleUpdateStock = async (product: Product, delta: number) => {
    const nextStock = Math.max(0, product.stock + delta);
    if (nextStock === product.stock) return;

    setProductFeedback(null);
    setMutatingProductIds((prev) => ({ ...prev, [product.id]: true }));
    try {
      const response = await fetch(`/api/admin/products/${product.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          stock: nextStock,
          expectedUpdatedAt: product.updated_at,
          expectedStock: product.stock,
          ...(product.stock_version !== undefined
            ? { expectedStockVersion: product.stock_version }
            : {}),
        }),
      });
      const body = (await response.json().catch(() => null)) as
        | { product?: Product; currentProduct?: Product; error?: string }
        | null;

      if (response.status === 409 && body?.currentProduct) {
        const latest = body.currentProduct;
        setProductsList((prev) => prev.map((item) => (item.id === latest.id ? latest : item)));
        throw new Error(
          body.error ||
            `Stock changed concurrently for ${latest.name} (${latest.weight}). Refreshed to ${latest.stock}; review and retry.`
        );
      }

      if (!response.ok || !body?.product) {
        throw new Error(body?.error || 'Failed to update stock.');
      }

      setProductsList((prev) =>
        prev.map((item) => (item.id === product.id ? body.product! : item))
      );
      setProductFeedback({
        type: 'success',
        text: `Updated stock for ${body.product.name} (${body.product.weight}) to ${body.product.stock}.`,
      });
      void handleRefreshDashboard();
      if (productStockFilter !== 'all') {
        void fetchLiveProducts();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to update stock.';
      setProductFeedback({ type: 'error', text: message });
    } finally {
      setMutatingProductIds((prev) => ({ ...prev, [product.id]: false }));
    }
  };

  const openCreateCouponModal = () => {
    setEditingCoupon(null);
    setCouponFormError(null);
    setCouponForm({
      code: '',
      discount_type: 'percentage',
      discount_value: '10',
      min_order_amount: '500',
      max_discount_amount: '',
      usage_limit: '',
      starts_at: '',
      expires_at: '',
      is_active: true,
    });
    setIsCouponModalOpen(true);
  };

  const openEditCouponModal = (coupon: AdminCoupon) => {
    setEditingCoupon(coupon);
    setCouponFormError(null);
    setCouponForm({
      code: coupon.code,
      discount_type: coupon.discount_type,
      discount_value: String(coupon.discount_value),
      min_order_amount: String(coupon.min_order_amount),
      max_discount_amount:
        coupon.max_discount_amount != null ? String(coupon.max_discount_amount) : '',
      usage_limit: coupon.usage_limit != null ? String(coupon.usage_limit) : '',
      starts_at: toDateTimeLocalInput(coupon.starts_at),
      expires_at: toDateTimeLocalInput(coupon.expires_at),
      is_active: coupon.is_active,
    });
    setIsCouponModalOpen(true);
  };

  // Create or Edit Coupon (persisted to Supabase)
  const handleSaveCoupon = async (e: React.FormEvent) => {
    e.preventDefault();
    setCouponFormError(null);
    setCouponFeedback(null);

    const normalizedCode = couponForm.code.trim().toUpperCase();
    const parsedValue = Number(couponForm.discount_value);
    const parsedMinOrder =
      couponForm.min_order_amount.trim() === '' ? 0 : Number(couponForm.min_order_amount);
    const parsedMaxDiscount =
      couponForm.max_discount_amount.trim() === ''
        ? null
        : Number(couponForm.max_discount_amount);
    const parsedUsageLimit =
      couponForm.usage_limit.trim() === '' ? null : Number(couponForm.usage_limit);

    if (!/^[A-Z0-9_-]{3,32}$/.test(normalizedCode)) {
      setCouponFormError(
        'Coupon code must be 3–32 characters using A–Z, 0–9, hyphens, or underscores.'
      );
      return;
    }
    if (!Number.isFinite(parsedValue) || parsedValue <= 0) {
      setCouponFormError('Discount value must be greater than 0.');
      return;
    }
    if (couponForm.discount_type === 'percentage' && parsedValue > 100) {
      setCouponFormError('Percentage discount cannot exceed 100%.');
      return;
    }
    if (!Number.isFinite(parsedMinOrder) || parsedMinOrder < 0) {
      setCouponFormError('Minimum order amount must be 0 or greater.');
      return;
    }
    if (
      parsedMaxDiscount !== null &&
      (!Number.isFinite(parsedMaxDiscount) || parsedMaxDiscount <= 0)
    ) {
      setCouponFormError('Maximum discount amount must be greater than 0.');
      return;
    }
    if (
      parsedUsageLimit !== null &&
      (!Number.isInteger(parsedUsageLimit) || parsedUsageLimit <= 0)
    ) {
      setCouponFormError('Usage limit must be a whole number greater than 0.');
      return;
    }
    if (couponForm.starts_at && couponForm.expires_at) {
      if (new Date(couponForm.expires_at).getTime() <= new Date(couponForm.starts_at).getTime()) {
        setCouponFormError('Expiration date must be after start date.');
        return;
      }
    }

    setIsSavingCoupon(true);
    try {
      const payload = {
        code: normalizedCode,
        discount_type: couponForm.discount_type,
        discount_value: parsedValue,
        min_order_amount: parsedMinOrder,
        max_discount_amount: parsedMaxDiscount,
        usage_limit: parsedUsageLimit,
        starts_at: couponForm.starts_at ? new Date(couponForm.starts_at).toISOString() : null,
        expires_at: couponForm.expires_at ? new Date(couponForm.expires_at).toISOString() : null,
        is_active: couponForm.is_active,
      };

      const isEditing = Boolean(editingCoupon);
      const endpoint = isEditing
        ? `/api/admin/coupons/${editingCoupon!.id}`
        : '/api/admin/coupons';
      const method = isEditing ? 'PATCH' : 'POST';

      const response = await fetch(endpoint, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = (await response.json().catch(() => null)) as
        | { coupon?: AdminCoupon; error?: string }
        | null;

      if (!response.ok || !body?.coupon) {
        throw new Error(body?.error || 'Failed to save coupon.');
      }

      setIsCouponModalOpen(false);
      setEditingCoupon(null);
      setCouponFeedback({
        type: 'success',
        text: isEditing
          ? `Updated coupon "${body.coupon.code}".`
          : `Created coupon "${body.coupon.code}".`,
      });
      await fetchLiveCoupons();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to save coupon.';
      setCouponFormError(message);
    } finally {
      setIsSavingCoupon(false);
    }
  };

  // Toggle Coupon Active/Inactive
  const handleToggleCoupon = async (coupon: AdminCoupon) => {
    setCouponFeedback(null);
    setMutatingCouponIds((prev) => ({ ...prev, [coupon.id]: true }));
    try {
      const response = await fetch(`/api/admin/coupons/${coupon.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_active: !coupon.is_active }),
      });
      const body = (await response.json().catch(() => null)) as
        | { coupon?: AdminCoupon; error?: string }
        | null;

      if (!response.ok || !body?.coupon) {
        throw new Error(body?.error || 'Failed to update coupon status.');
      }

      setCoupons((prev) =>
        prev.map((item) => (item.id === coupon.id ? body.coupon! : item))
      );
      setCouponFeedback({
        type: 'success',
        text: `Coupon "${body.coupon.code}" is now ${body.coupon.is_active ? 'Active' : 'Disabled'}.`,
      });
      if (couponStatusFilter !== 'all') {
        void fetchLiveCoupons();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to update coupon status.';
      setCouponFeedback({ type: 'error', text: message });
    } finally {
      setMutatingCouponIds((prev) => ({ ...prev, [coupon.id]: false }));
    }
  };

  // Delete unused coupon safely
  const handleDeleteCoupon = async (coupon: AdminCoupon) => {
    if (!confirm(`Delete unused coupon "${coupon.code}"? This cannot be undone.`)) {
      return;
    }
    setCouponFeedback(null);
    setMutatingCouponIds((prev) => ({ ...prev, [coupon.id]: true }));
    try {
      const response = await fetch(`/api/admin/coupons/${coupon.id}`, {
        method: 'DELETE',
      });
      const body = (await response.json().catch(() => null)) as
        | { deletedId?: string; code?: string; error?: string }
        | null;

      if (!response.ok) {
        throw new Error(body?.error || 'Failed to delete coupon.');
      }

      setCouponFeedback({
        type: 'success',
        text: `Deleted coupon "${coupon.code}".`,
      });
      await fetchLiveCoupons();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to delete coupon.';
      setCouponFeedback({ type: 'error', text: message });
    } finally {
      setMutatingCouponIds((prev) => ({ ...prev, [coupon.id]: false }));
    }
  };

  const categoryNameById = new Map(categoriesList.map((cat) => [cat.id, cat.name]));
  const newOrdersCount = orderStatusCounts.New ?? 0;

  const handleSelectRecentOrder = (recentOrderId: string) => {
    void openOrderDetail(recentOrderId);
  };

  if (!user?.isAdmin) {
    return (
      <div className="min-h-screen bg-[#0a1a0f] flex items-center justify-center">
        <div className="h-8 w-8 border-2 border-[#4ade80]/30 border-t-[#4ade80] rounded-full animate-spin" />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#0a1a0f] text-white flex flex-col">
      {/* Top Nav */}
      <header className="sticky top-0 z-40 bg-[#0d1f13]/95 backdrop-blur-xl border-b border-white/10 px-3 sm:px-6 lg:px-8 py-2.5 lg:py-0">
        <div className="max-w-7xl mx-auto flex flex-wrap lg:flex-nowrap items-center justify-between lg:h-16 gap-2.5 sm:gap-4">
          {/* Brand */}
          <div className="flex items-center gap-2.5 sm:gap-3 flex-shrink-0 order-1">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-[#1e3b26] to-[#2d5a3d] border border-[#4ade80]/20 flex items-center justify-center">
              <Leaf className="h-4 w-4 text-[#4ade80]" />
            </div>
            <span className="font-black text-sm tracking-tight hidden sm:block">
              Rainbow <span className="text-[#b08953]">Admin</span>
            </span>
          </div>

          {/* Navigation Tabs */}
          <nav className="order-3 lg:order-2 w-full lg:w-auto flex flex-wrap sm:flex-nowrap items-center justify-center sm:justify-start gap-1 bg-white/5 rounded-xl p-1 min-w-0">
            {[
              { id: 'overview', label: 'Overview', icon: LayoutDashboard },
              { id: 'orders', label: 'Orders', icon: ShoppingBag },
              { id: 'payments', label: 'Payments', icon: CreditCard },
              { id: 'products', label: 'Products', icon: Package },
              { id: 'coupons', label: 'Discounts', icon: Tag },
            ].map(tab => (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id as typeof activeTab)}
                className={`flex items-center gap-1.5 px-2.5 sm:px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all duration-200 cursor-pointer whitespace-nowrap ${
                  activeTab === tab.id ? 'bg-[#1e3b26] text-[#4ade80] shadow-sm' : 'text-white/40 hover:text-white/70'
                }`}
              >
                <tab.icon className="h-3.5 w-3.5" />
                <span>{tab.label}</span>
              </button>
            ))}
          </nav>

          {/* Right Action Icons */}
          <div className="flex items-center gap-2 order-2 lg:order-3 shrink-0">
            {/* Store Link */}
            <a
              href="/"
              target="_blank"
              rel="noopener noreferrer"
              className="hidden md:flex items-center gap-1 px-3 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-bold text-white/50 hover:text-white transition-colors"
            >
              <span>Live Store</span>
              <ExternalLink className="h-3 w-3" />
            </a>

            {/* Notification Bell */}
            <div className="relative">
              <button
                onClick={() => setShowNotifPanel(!showNotifPanel)}
                className="w-9 h-9 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 flex items-center justify-center text-white/50 hover:text-white transition-colors relative cursor-pointer"
              >
                <Bell className="h-4 w-4" />
                {newOrdersCount > 0 && (
                  <span className="absolute -top-1 -right-1 w-4.5 h-4.5 bg-red-500 text-white text-[9px] font-black rounded-full flex items-center justify-center animate-pulse">
                    {newOrdersCount}
                  </span>
                )}
              </button>
              <AnimatePresence>
                {showNotifPanel && (
                  <motion.div
                    initial={{ opacity: 0, y: 8, scale: 0.95 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: 8, scale: 0.95 }}
                    className="absolute right-0 top-11 w-64 bg-[#0d1f13] border border-white/10 rounded-2xl shadow-2xl p-4 z-50"
                  >
                    <p className="text-xs font-black text-white/40 uppercase tracking-wider mb-3">New Orders ({newOrdersCount})</p>
                    {ordersList.filter(o => o.status === 'New').slice(0, 5).length > 0 ? (
                      ordersList.filter(o => o.status === 'New').slice(0, 5).map(o => (
                        <div key={o.id} onClick={() => { void openOrderDetail(o.id); setShowNotifPanel(false); }} className="flex items-center gap-2 py-2 cursor-pointer hover:bg-white/5 rounded-lg px-2 transition-colors">
                          <div className="w-2 h-2 rounded-full bg-blue-400 flex-shrink-0" />
                          <div>
                            <p className="text-xs font-bold text-white">{o.order_number}</p>
                            <p className="text-[10px] text-white/30">{o.customer_name}</p>
                          </div>
                        </div>
                      ))
                    ) : <p className="text-xs text-white/20 text-center py-3">No new orders</p>}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            {/* Logout */}
            <button
              onClick={handleLogout}
              className="w-9 h-9 rounded-xl bg-white/5 hover:bg-red-500/20 border border-white/10 hover:border-red-500/30 flex items-center justify-center text-white/50 hover:text-red-400 transition-all cursor-pointer"
              title="Sign Out"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </div>
      </header>

      {/* Main Container */}
      <main className="flex-1 max-w-7xl mx-auto w-full px-4 sm:px-6 lg:px-8 py-8">
        {/* ── OVERVIEW TAB ─────────────────────────────────────────── */}
        {activeTab === 'overview' && (
          <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-8">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <h1 className="text-2xl font-black text-white">Dashboard <span className="text-[#b08953] font-serif italic font-normal">Overview</span></h1>
                <p className="text-sm text-white/30 mt-1">Welcome back, {user.name || adminName}. Here is Rainbow Enterprises live summary.</p>
              </div>
              <button
                onClick={() => void handleRefreshDashboard()}
                disabled={isRefreshingDashboard}
                className="flex items-center gap-1.5 px-3.5 py-2 bg-white/5 hover:bg-white/10 border border-white/10 rounded-xl text-xs font-bold text-white/60 hover:text-white transition-all cursor-pointer self-start sm:self-auto disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${isRefreshingDashboard ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            </div>

            {dashboardError && (
              <div className="bg-red-500/10 border border-red-500/30 rounded-2xl p-4 flex items-center justify-between gap-3 text-xs text-red-300">
                <div className="flex items-center gap-2 font-medium">
                  <AlertTriangle className="h-4 w-4 flex-shrink-0 text-red-400" />
                  <span>{dashboardError}</span>
                </div>
                <button
                  type="button"
                  onClick={() => void handleRefreshDashboard()}
                  disabled={isRefreshingDashboard}
                  className="inline-flex items-center gap-1 font-bold text-red-200 hover:underline flex-shrink-0 disabled:opacity-50 cursor-pointer"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${isRefreshingDashboard ? 'animate-spin' : ''}`} />
                  Retry
                </button>
              </div>
            )}

            {/* Order & Revenue Metric Cards */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
              <MetricCard
                title="Total Orders"
                value={String(dashboardData.stats.totalOrders)}
                icon={ShoppingBag}
                color="bg-blue-500/10 text-blue-400"
                sub={`${dashboardData.stats.todayOrders} placed today`}
              />
              <MetricCard
                title="Pending Orders"
                value={String(dashboardData.stats.pendingOrders)}
                icon={Clock}
                color="bg-amber-500/10 text-amber-400"
                sub="In fulfillment pipeline"
              />
              <MetricCard
                title="Completed Orders"
                value={String(dashboardData.stats.completedOrders)}
                icon={CheckCircle2}
                color="bg-green-500/10 text-green-400"
                sub="Delivered orders"
              />
              <MetricCard
                title="Total Revenue"
                value={formatCurrency(dashboardData.stats.totalRevenue)}
                icon={IndianRupee}
                color="bg-[#b08953]/10 text-[#b08953]"
                sub="Paid & completed orders"
              />
            </div>

            {/* Payment & Revenue Reconciliation Section */}
            <div className="bg-white/5 border border-white/10 rounded-2xl p-6 space-y-5">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                <div>
                  <h2 className="text-sm font-black text-white/50 uppercase tracking-wider">
                    Razorpay Payment &amp; Refund Accounting
                  </h2>
                  <p className="text-[11px] text-white/35 mt-0.5">
                    Captured gateway revenue (before Razorpay settlement fees &amp; bank payouts); unpaid, failed, and excess duplicate captures are excluded.
                  </p>
                </div>
                <button
                  onClick={() => setActiveTab('payments')}
                  className="text-xs font-bold text-[#4ade80] hover:underline flex items-center gap-1 cursor-pointer self-start sm:self-auto"
                >
                  Open Payments <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div className="bg-white/5 border border-white/10 rounded-xl p-4">
                  <p className="text-[10px] font-bold text-white/40 uppercase">Gross Captured Payments</p>
                  <p className="text-xl font-black text-white mt-1">
                    {formatCurrency(dashboardData.paymentMetrics.grossCapturedPayments)}
                  </p>
                </div>
                <div className="bg-white/5 border border-white/10 rounded-xl p-4">
                  <p className="text-[10px] font-bold text-white/40 uppercase">Processed Refunds</p>
                  <p className="text-xl font-black text-purple-300 mt-1">
                    −{formatCurrency(dashboardData.paymentMetrics.processedRefundsTotal)}
                  </p>
                </div>
                <div className="bg-white/5 border border-white/10 rounded-xl p-4">
                  <p className="text-[10px] font-bold text-white/40 uppercase">Net Captured Revenue</p>
                  <p className="text-xl font-black text-[#4ade80] mt-1">
                    {formatCurrency(dashboardData.paymentMetrics.netCapturedRevenue)}
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
                <div className="rounded-xl border border-green-500/25 bg-green-500/10 p-3 text-center">
                  <p className="text-lg font-black text-green-300">{dashboardData.paymentMetrics.paidOrders}</p>
                  <p className="text-[10px] font-bold uppercase text-white/60 mt-0.5">Paid Orders</p>
                </div>
                <div className="rounded-xl border border-amber-500/25 bg-amber-500/10 p-3 text-center">
                  <p className="text-lg font-black text-amber-300">{dashboardData.paymentMetrics.pendingPaymentOrders}</p>
                  <p className="text-[10px] font-bold uppercase text-white/60 mt-0.5">Pending Pay</p>
                </div>
                <div className="rounded-xl border border-red-500/25 bg-red-500/10 p-3 text-center">
                  <p className="text-lg font-black text-red-300">{dashboardData.paymentMetrics.failedPayments}</p>
                  <p className="text-[10px] font-bold uppercase text-white/60 mt-0.5">Failed Pay</p>
                </div>
                <div className="rounded-xl border border-purple-500/25 bg-purple-500/10 p-3 text-center">
                  <p className="text-lg font-black text-purple-300">{dashboardData.paymentMetrics.partiallyRefundedOrders}</p>
                  <p className="text-[10px] font-bold uppercase text-white/60 mt-0.5">Part. Refunded</p>
                </div>
                <div className="rounded-xl border border-purple-500/25 bg-purple-500/10 p-3 text-center">
                  <p className="text-lg font-black text-purple-300">{dashboardData.paymentMetrics.refundedOrders}</p>
                  <p className="text-[10px] font-bold uppercase text-white/60 mt-0.5">Full Refunded</p>
                </div>
                <div className="rounded-xl border border-amber-500/30 bg-amber-500/15 p-3 text-center">
                  <p className="text-lg font-black text-amber-200">{dashboardData.paymentMetrics.manualReviewOrders}</p>
                  <p className="text-[10px] font-bold uppercase text-white/70 mt-0.5">Manual Review</p>
                </div>
              </div>

              {dashboardData.paymentMetrics.duplicateCaptureCount > 0 && (
                <div className="bg-amber-500/10 border border-amber-500/30 rounded-xl p-3 text-xs text-amber-200 flex items-center justify-between gap-2">
                  <span>
                    <strong>{dashboardData.paymentMetrics.duplicateCaptureCount}</strong> excess duplicate capture(s) — Gross {formatCurrency(dashboardData.paymentMetrics.duplicateCaptureGrossAmount)}, Refunded {formatCurrency(dashboardData.paymentMetrics.duplicateCaptureRefundedAmount)}, Remaining {formatCurrency(dashboardData.paymentMetrics.duplicateCaptureAmount)} (separately tracked &amp; excluded from ordinary revenue).
                  </span>
                  <button
                    type="button"
                    onClick={() => setActiveTab('payments')}
                    className="font-bold text-amber-300 hover:underline shrink-0 cursor-pointer"
                  >
                    Review →
                  </button>
                </div>
              )}
            </div>

            {/* Catalog & Category Metric Cards */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
              <MetricCard
                title="Total Products"
                value={String(dashboardData.stats.totalProducts)}
                icon={Package}
                color="bg-emerald-500/10 text-emerald-400"
                sub="All catalog SKUs"
              />
              <MetricCard
                title="Active Products"
                value={String(dashboardData.stats.activeProducts)}
                icon={Leaf}
                color="bg-green-500/10 text-green-400"
                sub="Published in store"
              />
              <MetricCard
                title="Out of Stock"
                value={String(dashboardData.stats.outOfStockProducts)}
                icon={AlertTriangle}
                color="bg-red-500/10 text-red-400"
                sub="Zero inventory SKUs"
              />
              <MetricCard
                title="Total Categories"
                value={String(dashboardData.stats.totalCategories)}
                icon={Tag}
                color="bg-purple-500/10 text-purple-400"
                sub="Store categories"
              />
            </div>

            {/* Orders by Status */}
            <div className="bg-white/5 border border-white/10 rounded-2xl p-6">
              <h2 className="text-sm font-black text-white/50 uppercase tracking-wider mb-4">Orders Pipeline Status</h2>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5 sm:gap-3">
                {Object.entries(STATUS_CONFIG).map(([status, cfg]) => {
                  const count =
                    dashboardData.statusCounts[status as keyof typeof STATUS_CONFIG] ?? 0;
                  return (
                    <div key={status} className={`rounded-xl border p-3 text-center ${cfg.color}`}>
                      <p className="text-2xl font-black">{count}</p>
                      <p className="text-[10px] font-bold uppercase tracking-wider mt-1 opacity-70">{status}</p>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Recent Orders List */}
            <div className="bg-white/5 border border-white/10 rounded-2xl overflow-hidden">
              <div className="px-6 py-4 border-b border-white/10 flex items-center justify-between">
                <h2 className="text-sm font-black text-white/50 uppercase tracking-wider">Recent Orders</h2>
                <button onClick={() => setActiveTab('orders')} className="text-xs font-bold text-[#4ade80] hover:underline flex items-center gap-1 cursor-pointer">
                  View All <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
              {isRefreshingDashboard && dashboardData.recentOrders.length === 0 ? (
                <div className="flex items-center justify-center py-16">
                  <div className="h-6 w-6 border-2 border-white/10 border-t-[#4ade80] rounded-full animate-spin" />
                </div>
              ) : dashboardData.recentOrders.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-16 text-white/20">
                  <ShoppingBag className="h-10 w-10 mb-3 opacity-30" />
                  <p className="font-bold">No orders yet</p>
                </div>
              ) : (
                <div className="divide-y divide-white/5">
                  {dashboardData.recentOrders.map(order => (
                    <div
                      key={order.id}
                      onClick={() => handleSelectRecentOrder(order.id)}
                      className="flex items-center gap-4 px-6 py-3.5 hover:bg-white/5 cursor-pointer transition-colors"
                    >
                      <div className="flex-1 min-w-0">
                        <p className="font-mono text-sm font-bold text-white">{order.order_number}</p>
                        <p className="text-xs text-white/30 truncate">{order.customer_name}</p>
                      </div>
                      <StatusBadge status={order.status} />
                      <span className="text-sm font-bold text-[#b08953] hidden sm:block">{formatCurrency(order.total_amount)}</span>
                      <Eye className="h-4 w-4 text-white/20" />
                    </div>
                  ))}
                </div>
              )}
            </div>
          </motion.div>
        )}

        {/* ── ORDERS TAB ───────────────────────────────────────────── */}
        {activeTab === 'orders' && (
          <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-6">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <h1 className="text-2xl font-black text-white">Order <span className="text-[#b08953] font-serif italic font-normal">Fulfillment</span></h1>
                <p className="text-sm text-white/30 mt-0.5">
                  {ordersTotalCount} matching orders ({ordersList.length} shown on page {ordersPage} of {ordersTotalPages})
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={handleExportCSV}
                  disabled={ordersList.length === 0}
                  className="flex items-center gap-1.5 px-3.5 py-2 bg-[#1e3b26] hover:bg-[#274c32] border border-[#4ade80]/30 rounded-xl text-xs font-bold text-[#4ade80] transition-colors cursor-pointer disabled:opacity-50"
                >
                  <Download className="h-3.5 w-3.5" />
                  Export CSV
                </button>
                <button
                  onClick={() => void fetchLiveOrders()}
                  disabled={isLoadingOrders}
                  className="flex items-center gap-1.5 px-3.5 py-2 bg-white/5 hover:bg-white/10 border border-white/10 rounded-xl text-xs font-bold text-white/60 hover:text-white transition-all cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${isLoadingOrders ? 'animate-spin' : ''}`} />
                  Refresh
                </button>
              </div>
            </div>

            {orderFeedback && (
              <div
                className={`rounded-2xl p-4 flex items-center justify-between gap-3 text-xs border ${
                  orderFeedback.type === 'success'
                    ? 'bg-green-500/10 border-green-500/30 text-green-300'
                    : 'bg-red-500/10 border-red-500/30 text-red-300'
                }`}
              >
                <div className="flex items-center gap-2 font-medium">
                  {orderFeedback.type === 'success' ? (
                    <CheckCircle2 className="h-4 w-4 text-green-400 flex-shrink-0" />
                  ) : (
                    <AlertTriangle className="h-4 w-4 text-red-400 flex-shrink-0" />
                  )}
                  <span>{orderFeedback.text}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setOrderFeedback(null)}
                  className="text-white/50 hover:text-white cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            )}

            {ordersError && (
              <div className="bg-red-500/10 border border-red-500/30 rounded-2xl p-4 flex items-center justify-between gap-3 text-xs text-red-300">
                <div className="flex items-center gap-2 font-medium">
                  <AlertTriangle className="h-4 w-4 flex-shrink-0 text-red-400" />
                  <span>{ordersError}</span>
                </div>
                <button
                  type="button"
                  onClick={() => void fetchLiveOrders()}
                  disabled={isLoadingOrders}
                  className="inline-flex items-center gap-1 font-bold text-red-200 hover:underline flex-shrink-0 disabled:opacity-50 cursor-pointer"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${isLoadingOrders ? 'animate-spin' : ''}`} />
                  Retry
                </button>
              </div>
            )}

            {/* Filters */}
            <div className="flex flex-col lg:flex-row gap-3">
              <div className="relative flex-1">
                <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-white/30" />
                <input
                  type="text"
                  placeholder="Search order ID, customer name, email..."
                  value={searchTerm}
                  onChange={e => setSearchTerm(e.target.value)}
                  className="w-full pl-10 pr-4 py-2.5 bg-white/5 border border-white/10 rounded-xl text-sm text-white placeholder-white/25 focus:outline-none focus:ring-2 focus:ring-[#4ade80]/30"
                />
              </div>
              <select
                aria-label="Filter by payment status"
                value={paymentStatusFilter}
                onChange={e => {
                  setIsLoadingOrders(true);
                  setPaymentStatusFilter(e.target.value as AdminPaymentStatusFilter);
                  setOrdersPage(1);
                }}
                className="px-3.5 py-2.5 bg-[#0d1f13] border border-white/10 rounded-xl text-xs font-bold text-white/70 focus:outline-none focus:ring-2 focus:ring-[#4ade80]/30 cursor-pointer"
              >
                <option value="all">All Payments</option>
                <option value="paid">Paid</option>
                <option value="pending">Pending</option>
                <option value="failed">Failed</option>
                <option value="partially_refunded">Partially Refunded</option>
                <option value="refunded">Refunded</option>
              </select>
              <div className="flex gap-2 flex-wrap">
                {(['All', 'New', 'Accepted', 'Packed', 'Shipped', 'Delivered', 'Cancelled'] as AdminOrderStatusFilter[]).map(s => (
                  <button
                    key={s}
                    onClick={() => {
                      setIsLoadingOrders(true);
                      setStatusFilter(s);
                      setOrdersPage(1);
                    }}
                    className={`px-3 py-2 rounded-xl text-xs font-bold border transition-all cursor-pointer ${
                      statusFilter === s
                        ? 'bg-[#1e3b26] border-[#4ade80]/30 text-[#4ade80]'
                        : 'bg-white/5 border-white/10 text-white/40 hover:text-white/70'
                    }`}
                  >
                    {s}
                    {s !== 'All' && (
                      <span className="ml-1.5 opacity-60 text-[10px]">
                        ({orderStatusCounts[s] ?? 0})
                      </span>
                    )}
                  </button>
                ))}
              </div>
            </div>

            {/* Table */}
            <div className="bg-white/5 border border-white/10 rounded-2xl overflow-hidden">
              {isLoadingOrders ? (
                <div className="flex items-center justify-center py-20">
                  <div className="h-8 w-8 border-2 border-white/10 border-t-[#4ade80] rounded-full animate-spin" />
                </div>
              ) : ordersList.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-20 text-white/20">
                  <ShoppingBag className="h-12 w-12 mb-4 opacity-30" />
                  <p className="font-bold text-lg">No orders found</p>
                </div>
              ) : (
                <>
                  <div className="hidden md:grid grid-cols-12 gap-4 px-6 py-3 border-b border-white/10 text-[10px] font-black text-white/30 uppercase tracking-wider">
                    <div className="col-span-2">Order</div>
                    <div className="col-span-2">Customer</div>
                    <div className="col-span-2">Date</div>
                    <div className="col-span-2">Payment</div>
                    <div className="col-span-2">Status</div>
                    <div className="col-span-1 text-right">Amount</div>
                    <div className="col-span-1" />
                  </div>

                  <div className="divide-y divide-white/5">
                    {ordersList.map(order => (
                      <motion.div
                        key={order.id}
                        layout
                        onClick={() => void openOrderDetail(order.id)}
                        className="grid grid-cols-2 md:grid-cols-12 gap-2 md:gap-4 px-6 py-4 hover:bg-white/[0.03] cursor-pointer transition-colors items-center"
                      >
                        <div className="col-span-1 md:col-span-2 min-w-0">
                          <p className="font-mono text-sm font-bold text-white truncate">{order.order_number}</p>
                          <p className="text-[10px] text-white/30 md:hidden mt-0.5 truncate">{order.customer_name}</p>
                        </div>
                        <div className="col-span-1 md:col-span-2 hidden md:block min-w-0">
                          <p className="text-sm text-white/80 font-semibold truncate">{order.customer_name}</p>
                          <p className="text-[10px] text-white/30 truncate">{order.customer_email}</p>
                        </div>
                        <div className="col-span-1 md:col-span-2 hidden md:block">
                          <p className="text-xs text-white/40">{new Date(order.created_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}</p>
                        </div>
                        <div className="col-span-1 md:col-span-2 hidden md:block">
                          <PaymentStatusBadge status={order.payment_status} />
                        </div>
                        <div className="col-span-1 md:col-span-2 flex justify-end md:justify-start">
                          <StatusBadge status={order.status} />
                        </div>
                        <div className="col-span-1 md:hidden">
                          <PaymentStatusBadge status={order.payment_status} />
                        </div>
                        <div className="col-span-1 md:col-span-1 text-right">
                          <p className="font-bold text-[#b08953] text-sm">{formatCurrency(order.total_amount)}</p>
                        </div>
                        <div className="hidden md:flex col-span-1 justify-end">
                          <Eye className="h-4 w-4 text-white/20" />
                        </div>
                      </motion.div>
                    ))}
                  </div>
                </>
              )}

              {!isLoadingOrders && ordersTotalCount > 0 && (
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 px-6 py-4 border-t border-white/10 text-xs text-white/50">
                  <span>
                    Page {ordersPage} of {ordersTotalPages} ({ordersTotalCount} total orders)
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={ordersPage <= 1 || isLoadingOrders}
                      onClick={() => {
                        setIsLoadingOrders(true);
                        setOrdersPage((p) => Math.max(1, p - 1));
                      }}
                      className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-white/70 font-bold disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                    >
                      Previous
                    </button>
                    <button
                      type="button"
                      disabled={ordersPage >= ordersTotalPages || isLoadingOrders}
                      onClick={() => {
                        setIsLoadingOrders(true);
                        setOrdersPage((p) => Math.min(ordersTotalPages, p + 1));
                      }}
                      className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-white/70 font-bold disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                    >
                      Next
                    </button>
                  </div>
                </div>
              )}
            </div>
          </motion.div>
        )}

        {/* ── PRODUCTS TAB ─────────────────────────────────────────── */}
        {activeTab === 'products' && (
          <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-6">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <h1 className="text-2xl font-black text-white">Product <span className="text-[#b08953] font-serif italic font-normal">Catalog</span></h1>
                <p className="text-sm text-white/30 mt-0.5">
                  {productsTotalCount} live catalog SKUs — manage stock levels, pricing, and visibility
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => void fetchLiveProducts()}
                  disabled={isLoadingProducts}
                  className="flex items-center gap-1.5 px-3.5 py-2 bg-white/5 hover:bg-white/10 border border-white/10 rounded-xl text-xs font-bold text-white/60 hover:text-white transition-all cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${isLoadingProducts ? 'animate-spin' : ''}`} />
                  Refresh
                </button>
                <Button
                  onClick={openAddProductModal}
                  className="bg-[#1e3b26] hover:bg-[#274c32] text-[#4ade80] border border-[#4ade80]/30 font-bold px-4 rounded-xl flex items-center gap-1.5 cursor-pointer"
                >
                  <Plus className="h-4 w-4" />
                  Add Product
                </Button>
              </div>
            </div>

            {productFeedback && (
              <div
                className={`rounded-2xl p-4 flex items-center justify-between gap-3 text-xs border ${
                  productFeedback.type === 'success'
                    ? 'bg-green-500/10 border-green-500/30 text-green-300'
                    : 'bg-red-500/10 border-red-500/30 text-red-300'
                }`}
              >
                <span className="font-medium">{productFeedback.text}</span>
                <button
                  type="button"
                  onClick={() => setProductFeedback(null)}
                  className="text-white/50 hover:text-white cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            )}

            {productsError && (
              <div className="bg-red-500/10 border border-red-500/30 rounded-2xl p-4 flex items-center justify-between gap-3 text-xs text-red-300">
                <div className="flex items-center gap-2 font-medium">
                  <AlertTriangle className="h-4 w-4 flex-shrink-0 text-red-400" />
                  <span>{productsError}</span>
                </div>
                <button
                  type="button"
                  onClick={() => void fetchLiveProducts()}
                  disabled={isLoadingProducts}
                  className="inline-flex items-center gap-1 font-bold text-red-200 hover:underline flex-shrink-0 cursor-pointer"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${isLoadingProducts ? 'animate-spin' : ''}`} />
                  Retry
                </button>
              </div>
            )}

            {/* Search and Filters */}
            <div className="flex flex-col lg:flex-row gap-3">
              <div className="relative flex-1">
                <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-white/30" />
                <input
                  type="text"
                  placeholder="Search by product name, SKU slug, or UUID..."
                  value={productSearch}
                  onChange={e => setProductSearch(e.target.value)}
                  className="w-full pl-10 pr-4 py-2.5 bg-white/5 border border-white/10 rounded-xl text-sm text-white placeholder-white/25 focus:outline-none focus:ring-2 focus:ring-[#4ade80]/30"
                />
              </div>

              <div className="flex flex-wrap gap-2">
                <select
                  value={categoryFilter}
                  onChange={e => {
                    setIsLoadingProducts(true);
                    setCategoryFilter(e.target.value);
                    setProductsPage(1);
                  }}
                  aria-label="Filter by category"
                  className="px-4 py-2.5 bg-[#0d1f13] border border-white/10 rounded-xl text-xs font-bold text-white focus:outline-none"
                >
                  <option value="all">All Categories</option>
                  {categoriesList.map(cat => (
                    <option key={cat.id} value={cat.id}>{cat.name}</option>
                  ))}
                </select>

                <select
                  value={productStatusFilter}
                  onChange={e => {
                    setIsLoadingProducts(true);
                    setProductStatusFilter(e.target.value as AdminProductStatusFilter);
                    setProductsPage(1);
                  }}
                  aria-label="Filter by status"
                  className="px-4 py-2.5 bg-[#0d1f13] border border-white/10 rounded-xl text-xs font-bold text-white focus:outline-none"
                >
                  <option value="all">All Status</option>
                  <option value="active">Active Only</option>
                  <option value="inactive">Inactive Only</option>
                </select>

                <select
                  value={productStockFilter}
                  onChange={e => {
                    setIsLoadingProducts(true);
                    setProductStockFilter(e.target.value as AdminProductStockFilter);
                    setProductsPage(1);
                  }}
                  aria-label="Filter by stock"
                  className="px-4 py-2.5 bg-[#0d1f13] border border-white/10 rounded-xl text-xs font-bold text-white focus:outline-none"
                >
                  <option value="all">All Stock</option>
                  <option value="in_stock">In Stock (&gt; 0)</option>
                  <option value="low_stock">Low Stock (1–10)</option>
                  <option value="out_of_stock">Out of Stock (0)</option>
                </select>
              </div>
            </div>

            {/* Products Table */}
            <div className="bg-white/5 border border-white/10 rounded-2xl overflow-hidden">
              <div className="hidden md:grid grid-cols-12 gap-4 px-6 py-3 border-b border-white/10 text-[10px] font-black text-white/30 uppercase tracking-wider">
                <div className="col-span-5">Product & SKU</div>
                <div className="col-span-2">Weight / Variant</div>
                <div className="col-span-2">Price</div>
                <div className="col-span-2">Stock Level</div>
                <div className="col-span-1 text-right">Actions</div>
              </div>

              {isLoadingProducts && productsList.length === 0 ? (
                <div className="flex items-center justify-center py-20">
                  <div className="h-8 w-8 border-2 border-white/10 border-t-[#4ade80] rounded-full animate-spin" />
                </div>
              ) : productsList.length === 0 ? (
                <div className="flex flex-col items-center justify-center py-20 text-white/20">
                  <Package className="h-12 w-12 mb-4 opacity-30" />
                  <p className="font-bold text-lg">No matching products found</p>
                  <p className="text-xs text-white/30 mt-1">Try adjusting your search or filter criteria.</p>
                </div>
              ) : (
                <div className="divide-y divide-white/5">
                  {productsList.map(p => {
                    const isOutOfStock = p.stock <= 0;
                    const isLowStock = p.stock > 0 && p.stock <= 10;
                    const isActive = p.is_active !== false;
                    const isMutating = Boolean(mutatingProductIds[p.id]);
                    const categoryLabel = categoryNameById.get(p.category_id) || 'Uncategorized';

                    return (
                      <div
                        key={p.id}
                        className={`grid grid-cols-1 md:grid-cols-12 gap-3 px-6 py-4 items-center hover:bg-white/[0.02] ${
                          !isActive ? 'opacity-65' : ''
                        }`}
                      >
                        <div className="col-span-1 md:col-span-5 flex items-center gap-3">
                          <div className="relative w-12 h-12 rounded-xl bg-white/5 border border-white/10 overflow-hidden flex-shrink-0 flex items-center justify-center">
                            {p.image_url ? (
                              <Image
                                src={encodePublicAssetPath(p.image_url)}
                                alt={p.name}
                                fill
                                unoptimized={p.image_url.startsWith('http')}
                                className="object-cover"
                                sizes="48px"
                              />
                            ) : (
                              <Leaf className="h-5 w-5 text-[#4ade80]/50" />
                            )}
                          </div>
                          <div className="min-w-0 space-y-0.5">
                            <div className="flex items-center gap-2">
                              <p className="font-bold text-sm text-white truncate">{p.name}</p>
                              <span
                                className={`px-2 py-0.5 rounded-full text-[9px] font-bold uppercase border flex-shrink-0 ${
                                  isActive
                                    ? 'bg-green-500/15 text-green-400 border-green-500/25'
                                    : 'bg-white/10 text-white/50 border-white/15'
                                }`}
                              >
                                {isActive ? 'Active' : 'Inactive'}
                              </span>
                            </div>
                            <p className="text-[10px] text-white/40 font-mono truncate">
                              SKU: {p.slug} · {categoryLabel}
                            </p>
                          </div>
                        </div>

                        <div className="col-span-1 md:col-span-2 text-xs text-white/70 font-mono">
                          {p.weight || '—'}
                        </div>

                        <div className="col-span-1 md:col-span-2">
                          <span className="font-bold text-sm text-[#b08953] font-mono">₹{p.price}</span>
                          {p.original_price && (
                            <span className="text-[10px] text-white/30 line-through ml-2">₹{p.original_price}</span>
                          )}
                        </div>

                        <div className="col-span-1 md:col-span-2 flex flex-wrap items-center gap-2">
                          <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold border ${
                            isOutOfStock
                              ? 'bg-red-500/10 text-red-400 border-red-500/20'
                              : isLowStock
                              ? 'bg-amber-500/10 text-amber-400 border-amber-500/20'
                              : 'bg-green-500/10 text-green-400 border-green-500/20'
                          }`}>
                            {p.stock} in stock
                          </span>

                          <div className="flex items-center gap-1">
                            <button
                              onClick={() => void handleUpdateStock(p, -5)}
                              disabled={isMutating || p.stock <= 0}
                              className="w-5 h-5 rounded bg-white/10 hover:bg-white/20 text-white text-xs flex items-center justify-center font-bold disabled:opacity-40 cursor-pointer"
                              title="Reduce by 5"
                            >
                              -
                            </button>
                            <button
                              onClick={() => void handleUpdateStock(p, 10)}
                              disabled={isMutating}
                              className="w-5 h-5 rounded bg-white/10 hover:bg-white/20 text-white text-xs flex items-center justify-center font-bold disabled:opacity-40 cursor-pointer"
                              title="Add 10"
                            >
                              +
                            </button>
                          </div>
                        </div>

                        <div className="col-span-1 flex items-center justify-end gap-1.5">
                          <button
                            onClick={() => openEditProductModal(p)}
                            disabled={isMutating}
                            className="text-white/40 hover:text-[#4ade80] p-1.5 transition-colors cursor-pointer disabled:opacity-40"
                            title="Edit product"
                            aria-label={`Edit ${p.name}`}
                          >
                            <Edit className="h-4 w-4" />
                          </button>
                          <button
                            onClick={() => void handleToggleProductActive(p)}
                            disabled={isMutating}
                            className={`p-1.5 transition-colors cursor-pointer disabled:opacity-40 ${
                              isActive
                                ? 'text-green-400/70 hover:text-amber-400'
                                : 'text-white/30 hover:text-green-400'
                            }`}
                            title={isActive ? 'Deactivate product' : 'Activate product'}
                            aria-label={isActive ? `Deactivate ${p.name}` : `Activate ${p.name}`}
                          >
                            <Power className="h-4 w-4" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Pagination Footer */}
              {productsTotalCount > 0 && (
                <div className="px-6 py-4 border-t border-white/10 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-white/50">
                  <span>
                    Page <strong className="text-white">{productsPage}</strong> of{' '}
                    <strong className="text-white">{productsTotalPages}</strong> ({productsTotalCount} SKUs)
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setIsLoadingProducts(true);
                        setProductsPage((prev) => Math.max(1, prev - 1));
                      }}
                      disabled={productsPage <= 1 || isLoadingProducts}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 font-bold text-white/70 disabled:opacity-40 cursor-pointer"
                    >
                      <ChevronLeft className="h-3.5 w-3.5" />
                      Previous
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setIsLoadingProducts(true);
                        setProductsPage((prev) => Math.min(productsTotalPages, prev + 1));
                      }}
                      disabled={productsPage >= productsTotalPages || isLoadingProducts}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 font-bold text-white/70 disabled:opacity-40 cursor-pointer"
                    >
                      Next
                      <ChevronRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Add / Edit Product Modal */}
            <AnimatePresence>
              {isProductModalOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm">
                  <motion.div
                    initial={{ opacity: 0, scale: 0.95 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.95 }}
                    className="bg-[#0d1f13] border border-white/10 rounded-3xl p-6 sm:p-8 max-w-lg w-full max-h-[90vh] overflow-y-auto space-y-5 shadow-2xl"
                  >
                    <div className="flex justify-between items-center border-b border-white/10 pb-3">
                      <h3 className="text-lg font-black text-white">
                        {editingProduct ? 'Edit Product SKU' : 'Add New Organic Product'}
                      </h3>
                      <button
                        type="button"
                        onClick={() => setIsProductModalOpen(false)}
                        className="text-white/40 hover:text-white cursor-pointer"
                      >
                        <X className="h-5 w-5" />
                      </button>
                    </div>

                    {productFormError && (
                      <div className="px-3.5 py-2.5 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-300 font-medium space-y-2">
                        <p>{productFormError}</p>
                        {productConflictLatest && (
                          <button
                            type="button"
                            onClick={() => openEditProductModal(productConflictLatest)}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-white font-bold cursor-pointer"
                          >
                            <RefreshCw className="h-3 w-3" />
                            Refresh Latest Stock ({productConflictLatest.stock}) &amp; Details
                          </button>
                        )}
                      </div>
                    )}

                    <form onSubmit={(e) => void handleSaveProduct(e)} className="space-y-4 text-xs">
                      <div className="space-y-1">
                        <label className="font-bold text-white/50 uppercase">Product Name</label>
                        <input
                          type="text"
                          required
                          value={productForm.name}
                          onChange={e => setProductForm({ ...productForm, name: e.target.value })}
                          placeholder="e.g. Cold Pressed Groundnut Oil"
                          className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-white text-sm"
                        />
                      </div>

                      <div className="space-y-1">
                        <label className="font-bold text-white/50 uppercase">
                          SKU Slug <span className="text-white/30 normal-case font-normal">(auto-generated if blank)</span>
                        </label>
                        <input
                          type="text"
                          value={productForm.slug}
                          onChange={e => setProductForm({ ...productForm, slug: e.target.value })}
                          placeholder="e.g. groundnut-oil-500ml"
                          className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-white text-sm font-mono"
                        />
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div className="space-y-1">
                          <label className="font-bold text-white/50 uppercase">Category</label>
                          <select
                            required
                            value={productForm.category_id}
                            onChange={e => setProductForm({ ...productForm, category_id: e.target.value })}
                            className="w-full px-3 py-2 bg-[#0d1f13] border border-white/10 rounded-xl text-white text-sm"
                          >
                            <option value="">Select category</option>
                            {categoriesList.map(cat => (
                              <option key={cat.id} value={cat.id}>{cat.name}</option>
                            ))}
                          </select>
                        </div>

                        <div className="space-y-1">
                          <label className="font-bold text-white/50 uppercase">Weight / Pack</label>
                          <input
                            type="text"
                            required
                            value={productForm.weight}
                            onChange={e => setProductForm({ ...productForm, weight: e.target.value })}
                            placeholder="e.g. 1000ml or 500g"
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-white text-sm"
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <div className="space-y-1">
                          <label className="font-bold text-white/50 uppercase">Price (₹)</label>
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            required
                            value={productForm.price}
                            onChange={e => setProductForm({ ...productForm, price: e.target.value })}
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-white text-sm"
                          />
                        </div>

                        <div className="space-y-1">
                          <label className="font-bold text-white/50 uppercase">Original (₹)</label>
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            value={productForm.original_price}
                            onChange={e => setProductForm({ ...productForm, original_price: e.target.value })}
                            placeholder="Optional"
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-white text-sm"
                          />
                        </div>

                        <div className="space-y-1">
                          <label className="font-bold text-white/50 uppercase">Stock Count</label>
                          <input
                            type="number"
                            min="0"
                            step="1"
                            required
                            value={productForm.stock}
                            onChange={e => setProductForm({ ...productForm, stock: e.target.value })}
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-white text-sm"
                          />
                        </div>
                      </div>

                      <div className="space-y-1">
                        <label className="font-bold text-white/50 uppercase">Image URL</label>
                        <input
                          type="text"
                          value={productForm.image_url}
                          onChange={e => setProductForm({ ...productForm, image_url: e.target.value })}
                          placeholder="/products/RAINBOW ENTERPRISES/... or https://..."
                          className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-white text-sm"
                        />
                        <p className="text-[10px] text-white/35">
                          Uses direct image URLs or local <code className="text-white/50">/products/...</code> paths (Supabase Storage upload bucket not configured).
                        </p>
                      </div>

                      <div className="space-y-1">
                        <label className="font-bold text-white/50 uppercase">Description</label>
                        <textarea
                          rows={2}
                          value={productForm.description}
                          onChange={e => setProductForm({ ...productForm, description: e.target.value })}
                          placeholder="Traditional extraction process and organic health benefits..."
                          className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-white text-sm"
                        />
                      </div>

                      <div className="flex items-center gap-6 pt-1">
                        <label className="inline-flex items-center gap-2 cursor-pointer text-white/80 font-semibold">
                          <input
                            type="checkbox"
                            checked={productForm.is_active}
                            onChange={e => setProductForm({ ...productForm, is_active: e.target.checked })}
                            className="rounded border-white/20"
                          />
                          Active in Store
                        </label>
                        <label className="inline-flex items-center gap-2 cursor-pointer text-white/80 font-semibold">
                          <input
                            type="checkbox"
                            checked={productForm.is_featured}
                            onChange={e => setProductForm({ ...productForm, is_featured: e.target.checked })}
                            className="rounded border-white/20"
                          />
                          Featured Product
                        </label>
                      </div>

                      <div className="pt-2 flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setIsProductModalOpen(false)}
                          disabled={isSavingProduct}
                          className="px-4 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-white font-bold cursor-pointer"
                        >
                          Cancel
                        </button>
                        <Button
                          type="submit"
                          disabled={isSavingProduct}
                          className="bg-primary hover:bg-primary/95 text-primary-foreground font-bold px-6 py-2 rounded-xl cursor-pointer disabled:opacity-50"
                        >
                          {isSavingProduct
                            ? 'Saving...'
                            : editingProduct
                              ? 'Update Product'
                              : 'Save Product'}
                        </Button>
                      </div>
                    </form>
                  </motion.div>
                </div>
              )}
            </AnimatePresence>
          </motion.div>
        )}

        {/* ── COUPONS TAB ─────────────────────────────────────────── */}
        {activeTab === 'coupons' && (
          <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-6">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <h1 className="text-2xl font-black text-white">Discounts & <span className="text-[#b08953] font-serif italic font-normal">Coupons</span></h1>
                <p className="text-sm text-white/30 mt-0.5">
                  {coupons.length} coupon{coupons.length === 1 ? '' : 's'} — manage promotional vouchers, limits, and expiry rules
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => void fetchLiveCoupons()}
                  disabled={isLoadingCoupons}
                  className="flex items-center gap-1.5 px-3.5 py-2 bg-white/5 hover:bg-white/10 border border-white/10 rounded-xl text-xs font-bold text-white/60 hover:text-white transition-all cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${isLoadingCoupons ? 'animate-spin' : ''}`} />
                  Refresh
                </button>
                <Button
                  onClick={openCreateCouponModal}
                  className="bg-[#1e3b26] hover:bg-[#274c32] text-[#4ade80] border border-[#4ade80]/30 font-bold px-4 rounded-xl flex items-center gap-1.5 cursor-pointer"
                >
                  <Plus className="h-4 w-4" />
                  Create Coupon
                </Button>
              </div>
            </div>

            {couponFeedback && (
              <div
                className={`rounded-2xl p-4 flex items-center justify-between gap-3 text-xs border ${
                  couponFeedback.type === 'success'
                    ? 'bg-green-500/10 border-green-500/30 text-green-300'
                    : 'bg-red-500/10 border-red-500/30 text-red-300'
                }`}
              >
                <span className="font-medium">{couponFeedback.text}</span>
                <button
                  type="button"
                  onClick={() => setCouponFeedback(null)}
                  className="text-white/50 hover:text-white cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            )}

            {couponsError && (
              <div className="bg-red-500/10 border border-red-500/30 rounded-2xl p-4 flex items-center justify-between gap-3 text-xs text-red-300">
                <div className="flex items-center gap-2 font-medium">
                  <AlertTriangle className="h-4 w-4 flex-shrink-0 text-red-400" />
                  <span>{couponsError}</span>
                </div>
                <button
                  type="button"
                  onClick={() => void fetchLiveCoupons()}
                  disabled={isLoadingCoupons}
                  className="inline-flex items-center gap-1 font-bold text-red-200 hover:underline flex-shrink-0 cursor-pointer"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${isLoadingCoupons ? 'animate-spin' : ''}`} />
                  Retry
                </button>
              </div>
            )}

            {/* Search and Filters */}
            <div className="flex flex-col lg:flex-row gap-3">
              <div className="relative flex-1">
                <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-white/30" />
                <input
                  type="text"
                  placeholder="Search coupon code..."
                  value={couponSearch}
                  onChange={e => setCouponSearch(e.target.value)}
                  className="w-full pl-10 pr-4 py-2.5 bg-white/5 border border-white/10 rounded-xl text-sm text-white placeholder-white/25 focus:outline-none focus:ring-2 focus:ring-[#4ade80]/30"
                />
              </div>

              <div className="flex flex-wrap gap-2">
                <select
                  value={couponStatusFilter}
                  onChange={e => {
                    setIsLoadingCoupons(true);
                    setCouponStatusFilter(e.target.value as AdminCouponStatusFilter);
                  }}
                  aria-label="Filter coupons by status"
                  className="px-4 py-2.5 bg-[#0d1f13] border border-white/10 rounded-xl text-xs font-bold text-white focus:outline-none"
                >
                  <option value="all">All Status</option>
                  <option value="active">Active</option>
                  <option value="inactive">Disabled</option>
                  <option value="expired">Expired</option>
                </select>

                <select
                  value={couponTypeFilter}
                  onChange={e => {
                    setIsLoadingCoupons(true);
                    setCouponTypeFilter(e.target.value as AdminCouponTypeFilter);
                  }}
                  aria-label="Filter coupons by discount type"
                  className="px-4 py-2.5 bg-[#0d1f13] border border-white/10 rounded-xl text-xs font-bold text-white focus:outline-none"
                >
                  <option value="all">All Types</option>
                  <option value="percentage">Percentage (%)</option>
                  <option value="flat">Flat Amount (₹)</option>
                </select>
              </div>
            </div>

            {isLoadingCoupons && coupons.length === 0 ? (
              <div className="bg-white/5 border border-white/10 rounded-2xl flex items-center justify-center py-20">
                <div className="h-8 w-8 border-2 border-white/10 border-t-[#4ade80] rounded-full animate-spin" />
              </div>
            ) : coupons.length === 0 ? (
              <div className="bg-white/5 border border-white/10 rounded-2xl flex flex-col items-center justify-center py-20 text-white/20">
                <Tag className="h-12 w-12 mb-4 opacity-30" />
                <p className="font-bold text-lg">No coupons found</p>
                <p className="text-xs text-white/30 mt-1">Create a coupon or adjust your filters.</p>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                {coupons.map(coupon => {
                  const expired = isCouponExpired(coupon);
                  const scheduled = isCouponScheduled(coupon);
                  const exhausted = isCouponUsageExhausted(coupon);
                  const isMutating = Boolean(mutatingCouponIds[coupon.id]);

                  return (
                    <div key={coupon.id} className="bg-white/5 border border-white/10 rounded-2xl p-5 space-y-4 relative overflow-hidden">
                      <div className="flex justify-between items-start gap-2">
                        <div className="min-w-0">
                          <span className="text-[10px] font-black text-white/40 uppercase tracking-widest">PROMO CODE</span>
                          <h3 className="text-xl font-black font-mono text-[#4ade80] tracking-wider truncate">{coupon.code}</h3>
                        </div>
                        <div className="flex items-center gap-1.5 flex-shrink-0">
                          {expired && (
                            <span className="px-2 py-0.5 rounded-full text-[9px] font-bold uppercase bg-amber-500/20 text-amber-300 border border-amber-500/30">
                              Expired
                            </span>
                          )}
                          {!expired && scheduled && (
                            <span className="px-2 py-0.5 rounded-full text-[9px] font-bold uppercase bg-blue-500/20 text-blue-300 border border-blue-500/30">
                              Scheduled
                            </span>
                          )}
                          {exhausted && (
                            <span className="px-2 py-0.5 rounded-full text-[9px] font-bold uppercase bg-purple-500/20 text-purple-300 border border-purple-500/30">
                              Limit Hit
                            </span>
                          )}
                          <button
                            onClick={() => void handleToggleCoupon(coupon)}
                            disabled={isMutating}
                            className={`px-2.5 py-1 rounded-full text-[10px] font-bold border transition-colors cursor-pointer disabled:opacity-50 ${
                              coupon.is_active
                                ? 'bg-green-500/20 text-green-400 border-green-500/30'
                                : 'bg-red-500/20 text-red-400 border-red-500/30'
                            }`}
                          >
                            {coupon.is_active ? 'Active' : 'Disabled'}
                          </button>
                        </div>
                      </div>

                      <div className="space-y-1.5 text-xs text-white/70">
                        <p className="flex justify-between">
                          <span className="text-white/40">Discount:</span>
                          <span className="font-bold text-white">
                            {coupon.discount_type === 'percentage'
                              ? `${coupon.discount_value}% Off`
                              : `₹${coupon.discount_value} Off`}
                            {coupon.max_discount_amount != null && ` (Max ₹${coupon.max_discount_amount})`}
                          </span>
                        </p>
                        <p className="flex justify-between">
                          <span className="text-white/40">Min Cart Value:</span>
                          <span className="font-bold text-white">₹{coupon.min_order_amount}</span>
                        </p>
                        <p className="flex justify-between">
                          <span className="text-white/40">Usage:</span>
                          <span className="font-bold text-white font-mono">
                            {coupon.times_used} / {coupon.usage_limit ?? '∞'}
                          </span>
                        </p>
                        <p className="flex justify-between">
                          <span className="text-white/40">Expires:</span>
                          <span className="font-semibold text-white/80">
                            {coupon.expires_at ? formatDate(coupon.expires_at) : 'No expiry'}
                          </span>
                        </p>
                      </div>

                      <div className="pt-2 border-t border-white/10 flex items-center justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => openEditCouponModal(coupon)}
                          disabled={isMutating}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-xs font-bold text-white/70 hover:text-white transition-colors cursor-pointer disabled:opacity-40"
                        >
                          <Edit className="h-3.5 w-3.5" />
                          Edit
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteCoupon(coupon)}
                          disabled={isMutating || coupon.times_used > 0}
                          title={
                            coupon.times_used > 0
                              ? 'Used coupons cannot be deleted; disable instead'
                              : 'Delete unused coupon'
                          }
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/5 hover:bg-red-500/20 text-xs font-bold text-white/50 hover:text-red-400 transition-colors cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          Delete
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Create / Edit Coupon Modal */}
            <AnimatePresence>
              {isCouponModalOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm">
                  <motion.div
                    initial={{ opacity: 0, scale: 0.95 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.95 }}
                    className="bg-[#0d1f13] border border-white/10 rounded-3xl p-6 sm:p-8 max-w-md w-full max-h-[90vh] overflow-y-auto space-y-5 shadow-2xl"
                  >
                    <div className="flex justify-between items-center border-b border-white/10 pb-3">
                      <h3 className="text-lg font-black text-white">
                        {editingCoupon ? `Edit Coupon: ${editingCoupon.code}` : 'Create New Coupon'}
                      </h3>
                      <button
                        type="button"
                        onClick={() => setIsCouponModalOpen(false)}
                        className="text-white/40 hover:text-white cursor-pointer"
                      >
                        <X className="h-5 w-5" />
                      </button>
                    </div>

                    {couponFormError && (
                      <div className="px-3.5 py-2.5 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-300 font-medium">
                        {couponFormError}
                      </div>
                    )}

                    <form onSubmit={(e) => void handleSaveCoupon(e)} className="space-y-4 text-xs">
                      <div className="space-y-1">
                        <label className="font-bold text-white/50 uppercase">Coupon Code</label>
                        <input
                          type="text"
                          required
                          value={couponForm.code}
                          onChange={e => setCouponForm({ ...couponForm, code: e.target.value.toUpperCase() })}
                          placeholder="e.g. FESTIVAL15"
                          className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-white text-sm uppercase font-mono"
                        />
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div className="space-y-1">
                          <label className="font-bold text-white/50 uppercase">Discount Type</label>
                          <select
                            value={couponForm.discount_type}
                            onChange={e =>
                              setCouponForm({
                                ...couponForm,
                                discount_type: e.target.value as CouponDiscountType,
                              })
                            }
                            className="w-full px-3 py-2 bg-[#0d1f13] border border-white/10 rounded-xl text-white text-sm"
                          >
                            <option value="percentage">Percentage (%)</option>
                            <option value="flat">Flat Amount (₹)</option>
                          </select>
                        </div>

                        <div className="space-y-1">
                          <label className="font-bold text-white/50 uppercase">Discount Value</label>
                          <input
                            type="number"
                            step="0.01"
                            min="0.01"
                            required
                            value={couponForm.discount_value}
                            onChange={e => setCouponForm({ ...couponForm, discount_value: e.target.value })}
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-white text-sm"
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div className="space-y-1">
                          <label className="font-bold text-white/50 uppercase">Min Cart Value (₹)</label>
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            required
                            value={couponForm.min_order_amount}
                            onChange={e => setCouponForm({ ...couponForm, min_order_amount: e.target.value })}
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-white text-sm"
                          />
                        </div>

                        <div className="space-y-1">
                          <label className="font-bold text-white/50 uppercase">Max Discount (₹)</label>
                          <input
                            type="number"
                            step="0.01"
                            min="0.01"
                            value={couponForm.max_discount_amount}
                            onChange={e => setCouponForm({ ...couponForm, max_discount_amount: e.target.value })}
                            placeholder="Optional"
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-white text-sm"
                          />
                        </div>
                      </div>

                      <div className="space-y-1">
                        <label className="font-bold text-white/50 uppercase">Usage Limit</label>
                        <input
                          type="number"
                          min="1"
                          step="1"
                          value={couponForm.usage_limit}
                          onChange={e => setCouponForm({ ...couponForm, usage_limit: e.target.value })}
                          placeholder="Unlimited if blank"
                          className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-white text-sm"
                        />
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div className="space-y-1">
                          <label className="font-bold text-white/50 uppercase">Starts At</label>
                          <input
                            type="datetime-local"
                            value={couponForm.starts_at}
                            onChange={e => setCouponForm({ ...couponForm, starts_at: e.target.value })}
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-white text-xs"
                          />
                        </div>

                        <div className="space-y-1">
                          <label className="font-bold text-white/50 uppercase">Expires At</label>
                          <input
                            type="datetime-local"
                            value={couponForm.expires_at}
                            onChange={e => setCouponForm({ ...couponForm, expires_at: e.target.value })}
                            className="w-full px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-white text-xs"
                          />
                        </div>
                      </div>

                      <label className="inline-flex items-center gap-2 cursor-pointer text-white/80 font-semibold pt-1">
                        <input
                          type="checkbox"
                          checked={couponForm.is_active}
                          onChange={e => setCouponForm({ ...couponForm, is_active: e.target.checked })}
                          className="rounded border-white/20"
                        />
                        Active Coupon
                      </label>

                      <div className="pt-2 flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setIsCouponModalOpen(false)}
                          disabled={isSavingCoupon}
                          className="px-4 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-white font-bold cursor-pointer"
                        >
                          Cancel
                        </button>
                        <Button
                          type="submit"
                          disabled={isSavingCoupon}
                          className="bg-primary hover:bg-primary/95 text-primary-foreground font-bold px-6 py-2 rounded-xl cursor-pointer disabled:opacity-50"
                        >
                          {isSavingCoupon
                            ? 'Saving...'
                            : editingCoupon
                              ? 'Update Coupon'
                              : 'Save Coupon'}
                        </Button>
                      </div>
                    </form>
                  </motion.div>
                </div>
              )}
            </AnimatePresence>
          </motion.div>
        )}
      </main>

      {activeTab === 'payments' && (
        <div className="max-w-7xl mx-auto w-full px-4 sm:px-6 lg:px-8 pb-8 flex-1">
          <AdminPaymentsTabPanel
            externalPaymentId={selectedPaymentTxId}
            onClearExternalPaymentId={() => setSelectedPaymentTxId(null)}
            onOpenOrder={(orderId) => {
              setActiveTab('orders');
              void openOrderDetail(orderId);
            }}
            onMutated={async () => {
              await Promise.all([handleRefreshDashboard(), fetchLiveOrders()]);
            }}
          />
        </div>
      )}

      {/* Order Detail Drawer */}
      <AnimatePresence>
        {activeOrderId && (
          <OrderDetailDrawer
            key={activeOrderId}
            order={selectedOrderDetail}
            isLoading={isLoadingOrderDetail}
            error={orderDetailError}
            onRetry={() => void openOrderDetail(activeOrderId)}
            onClose={closeOrderDetail}
            onStatusUpdate={handleStatusUpdate}
            onInspectPayment={(paymentTxId) => {
              closeOrderDetail();
              setActiveTab('payments');
              setSelectedPaymentTxId(paymentTxId);
            }}
          />
        )}
      </AnimatePresence>
    </div>
  );
}
