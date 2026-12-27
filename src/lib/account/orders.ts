import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { normalizeIndianMobile } from '@/lib/account/profile';
import { roundCurrency } from '@/lib/checkout/pricing';
import { validateCheckoutOrigin } from '@/lib/checkout/orders';

export const FULFILLMENT_LIFECYCLE_STEPS = [
  'New',
  'Accepted',
  'Packed',
  'Shipped',
  'Delivered',
] as const;

export type OrderLifecycleStep = (typeof FULFILLMENT_LIFECYCLE_STEPS)[number];
export type CustomerOrderStatus = OrderLifecycleStep | 'Cancelled';

export const DEFAULT_CUSTOMER_ORDERS_PAGE = 1;
export const DEFAULT_CUSTOMER_ORDERS_PAGE_SIZE = 10;
export const MAX_CUSTOMER_ORDERS_PAGE_SIZE = 20;

const ORDER_NUMBER_REGEX = /^RWB-[A-Z0-9]{4,32}(?:-[A-Z0-9]{2,32})*$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const CUSTOMER_ORDER_SUMMARY_COLUMNS = [
  'id',
  'user_id',
  'order_number',
  'status',
  'payment_method',
  'payment_status',
  'subtotal',
  'shipping_cost',
  'discount_amount',
  'coupon_code',
  'total_amount',
  'created_at',
  'updated_at',
].join(', ');

const CUSTOMER_ORDER_DETAIL_COLUMNS = [
  'id',
  'user_id',
  'order_number',
  'status',
  'payment_method',
  'payment_status',
  'subtotal',
  'shipping_cost',
  'discount_amount',
  'coupon_code',
  'total_amount',
  'customer_name',
  'customer_phone',
  'shipping_address',
  'shipping_city',
  'shipping_state',
  'shipping_zip_code',
  'created_at',
  'updated_at',
].join(', ');

const GUEST_TRACKING_ORDER_COLUMNS = [
  'id',
  'user_id',
  'order_number',
  'status',
  'payment_method',
  'payment_status',
  'subtotal',
  'shipping_cost',
  'discount_amount',
  'coupon_code',
  'total_amount',
  'customer_email',
  'customer_phone',
  'created_at',
  'updated_at',
].join(', ');

const ORDER_ITEM_SNAPSHOT_COLUMNS = [
  'id',
  'order_id',
  'product_id',
  'product_name',
  'product_price',
  'quantity',
  'weight',
].join(', ');

export interface CustomerOrderItem {
  id: string;
  productId: string | null;
  productName: string;
  productPrice: number;
  quantity: number;
  weight: string | null;
}

export interface CustomerOrderSummary {
  id: string;
  orderNumber: string;
  status: CustomerOrderStatus;
  isCancelled: boolean;
  paymentMethod: string;
  paymentStatus: string;
  subtotal: number;
  shippingCost: number;
  discountAmount: number;
  couponCode: string | null;
  totalAmount: number;
  itemCount: number;
  items: CustomerOrderItem[];
  createdAt: string;
  updatedAt: string;
}

export interface CustomerOrderDetail extends CustomerOrderSummary {
  customerName: string;
  customerPhone: string;
  shippingAddress: string;
  shippingCity: string;
  shippingState: string;
  shippingZipCode: string;
}

export interface CustomerTrackingItem {
  productName: string;
  productPrice: number;
  quantity: number;
  weight: string | null;
}

export interface OrderTrackingView {
  orderNumber: string;
  status: CustomerOrderStatus;
  isCancelled: boolean;
  lifecycleSteps: readonly OrderLifecycleStep[];
  currentStepIndex: number;
  paymentMethod: string;
  paymentStatus: string;
  subtotal: number;
  shippingCost: number;
  discountAmount: number;
  couponCode: string | null;
  totalAmount: number;
  itemCount: number;
  items: CustomerTrackingItem[];
  createdAt: string;
  updatedAt: string;
}

export interface CustomerOrdersPagination {
  page: number;
  pageSize: number;
  totalCount: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

export interface CustomerRouteResponse {
  status: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
}

export interface DistributedRateLimiter {
  consume(key: string): Promise<{ allowed: boolean; retryAfterSeconds?: number }>;
}

interface RawOrderRow {
  id: string;
  user_id?: string | null;
  order_number: string;
  status: string;
  payment_method: string;
  payment_status: string;
  subtotal: number | string;
  shipping_cost: number | string;
  discount_amount: number | string | null;
  coupon_code: string | null;
  total_amount: number | string;
  customer_name?: string;
  customer_email?: string;
  customer_phone?: string;
  shipping_address?: string;
  shipping_city?: string;
  shipping_state?: string;
  shipping_zip_code?: string;
  created_at: string;
  updated_at: string;
}

interface RawOrderItemRow {
  id: string;
  order_id: string;
  product_id: string | null;
  product_name: string;
  product_price: number | string;
  quantity: number;
  weight: string | null;
}

function normalizeStatus(rawStatus: unknown): CustomerOrderStatus {
  if (typeof rawStatus !== 'string') {
    return 'New';
  }
  const trimmed = rawStatus.trim();
  if (trimmed === 'Cancelled') {
    return 'Cancelled';
  }
  const match = FULFILLMENT_LIFECYCLE_STEPS.find((step) => step === trimmed);
  return match ?? 'New';
}

function getLifecycleStepIndex(status: CustomerOrderStatus): number {
  if (status === 'Cancelled') {
    return -1;
  }
  return FULFILLMENT_LIFECYCLE_STEPS.indexOf(status);
}

function mapOrderItemSnapshot(item: RawOrderItemRow): CustomerOrderItem {
  return {
    id: String(item.id),
    productId: item.product_id ? String(item.product_id) : null,
    productName: String(item.product_name || 'Product'),
    productPrice: roundCurrency(Number(item.product_price || 0)),
    quantity: Math.max(0, Math.trunc(Number(item.quantity || 0))),
    weight: item.weight ? String(item.weight) : null,
  };
}

function mapOrderSummary(row: RawOrderRow, items: RawOrderItemRow[]): CustomerOrderSummary {
  const status = normalizeStatus(row.status);
  const mappedItems = items.map(mapOrderItemSnapshot);
  const itemCount = mappedItems.reduce((sum, item) => sum + item.quantity, 0);

  return {
    id: String(row.id),
    orderNumber: String(row.order_number),
    status,
    isCancelled: status === 'Cancelled',
    paymentMethod: String(row.payment_method || ''),
    paymentStatus: String(row.payment_status || ''),
    subtotal: roundCurrency(Number(row.subtotal || 0)),
    shippingCost: roundCurrency(Number(row.shipping_cost || 0)),
    discountAmount: roundCurrency(Number(row.discount_amount || 0)),
    couponCode: row.coupon_code ? String(row.coupon_code) : null,
    totalAmount: roundCurrency(Number(row.total_amount || 0)),
    itemCount,
    items: mappedItems,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at || row.created_at),
  };
}

function mapOrderDetail(row: RawOrderRow, items: RawOrderItemRow[]): CustomerOrderDetail {
  const summary = mapOrderSummary(row, items);

  return {
    ...summary,
    customerName: String(row.customer_name || ''),
    customerPhone: String(row.customer_phone || ''),
    shippingAddress: String(row.shipping_address || ''),
    shippingCity: String(row.shipping_city || ''),
    shippingState: String(row.shipping_state || ''),
    shippingZipCode: String(row.shipping_zip_code || ''),
  };
}

function mapOrderTrackingView(row: RawOrderRow, items: RawOrderItemRow[]): OrderTrackingView {
  const status = normalizeStatus(row.status);
  const mappedItems: CustomerTrackingItem[] = items.map((item) => ({
    productName: String(item.product_name || 'Product'),
    productPrice: roundCurrency(Number(item.product_price || 0)),
    quantity: Math.max(0, Math.trunc(Number(item.quantity || 0))),
    weight: item.weight ? String(item.weight) : null,
  }));
  const itemCount = mappedItems.reduce((sum, item) => sum + item.quantity, 0);

  return {
    orderNumber: String(row.order_number),
    status,
    isCancelled: status === 'Cancelled',
    lifecycleSteps: FULFILLMENT_LIFECYCLE_STEPS,
    currentStepIndex: getLifecycleStepIndex(status),
    paymentMethod: String(row.payment_method || ''),
    paymentStatus: String(row.payment_status || ''),
    subtotal: roundCurrency(Number(row.subtotal || 0)),
    shippingCost: roundCurrency(Number(row.shipping_cost || 0)),
    discountAmount: roundCurrency(Number(row.discount_amount || 0)),
    couponCode: row.coupon_code ? String(row.coupon_code) : null,
    totalAmount: roundCurrency(Number(row.total_amount || 0)),
    itemCount,
    items: mappedItems,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at || row.created_at),
  };
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Validates and normalizes an order number (`RWB-...`).
 */
export function normalizeOrderNumber(
  rawOrderNumber: unknown
): { ok: true; orderNumber: string } | { ok: false; error: string } {
  if (typeof rawOrderNumber !== 'string') {
    return { ok: false, error: 'Order number is required.' };
  }

  const normalized = rawOrderNumber.trim().toUpperCase();
  if (!normalized || normalized.length > 40 || !ORDER_NUMBER_REGEX.test(normalized)) {
    return { ok: false, error: 'Invalid order number format.' };
  }

  return { ok: true, orderNumber: normalized };
}

/**
 * Validates pagination query parameters strictly and enforces bounds.
 */
export function parseCustomerOrdersPagination(params: {
  page?: string | number | null;
  pageSize?: string | number | null;
}):
  | { ok: true; page: number; pageSize: number }
  | { ok: false; error: string } {
  let page = DEFAULT_CUSTOMER_ORDERS_PAGE;
  let pageSize = DEFAULT_CUSTOMER_ORDERS_PAGE_SIZE;

  if (params.page !== undefined && params.page !== null && params.page !== '') {
    const rawPage = typeof params.page === 'number' ? String(params.page) : String(params.page).trim();
    if (!/^\d+$/.test(rawPage)) {
      return { ok: false, error: 'Invalid page parameter. Expected a positive integer.' };
    }
    const parsedPage = Number(rawPage);
    if (!Number.isSafeInteger(parsedPage) || parsedPage < 1 || parsedPage > 10_000) {
      return { ok: false, error: 'Page must be between 1 and 10000.' };
    }
    page = parsedPage;
  }

  if (params.pageSize !== undefined && params.pageSize !== null && params.pageSize !== '') {
    const rawSize =
      typeof params.pageSize === 'number' ? String(params.pageSize) : String(params.pageSize).trim();
    if (!/^\d+$/.test(rawSize)) {
      return { ok: false, error: 'Invalid pageSize parameter. Expected a positive integer.' };
    }
    const parsedSize = Number(rawSize);
    if (
      !Number.isSafeInteger(parsedSize) ||
      parsedSize < 1 ||
      parsedSize > MAX_CUSTOMER_ORDERS_PAGE_SIZE
    ) {
      return {
        ok: false,
        error: `Page size must be between 1 and ${MAX_CUSTOMER_ORDERS_PAGE_SIZE}.`,
      };
    }
    pageSize = parsedSize;
  }

  return { ok: true, page, pageSize };
}

/**
 * Fetches paginated order history strictly scoped to the verified authenticated user ID.
 * Never claims guest orders (`user_id IS NULL`) or returns internal/admin fields.
 */
export async function fetchCustomerOrders(
  supabase: SupabaseClient,
  verifiedUserId: string,
  options: { page: number; pageSize: number }
): Promise<
  | { ok: true; orders: CustomerOrderSummary[]; pagination: CustomerOrdersPagination }
  | { ok: false; status: number; error: string }
> {
  const from = (options.page - 1) * options.pageSize;
  const to = from + options.pageSize - 1;

  const { data, error, count } = await supabase
    .from('orders')
    .select(CUSTOMER_ORDER_SUMMARY_COLUMNS, { count: 'exact' })
    .eq('user_id', verifiedUserId)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .range(from, to);

  if (error) {
    return {
      ok: false,
      status: 500,
      error: 'Unable to load your order history right now.',
    };
  }

  // Defense-in-depth: strictly enforce exact user ownership even against client mocks
  const rows = ((data ?? []) as unknown as RawOrderRow[]).filter(
    (row) => typeof row.user_id === 'string' && row.user_id === verifiedUserId
  );

  const orderIds = rows.map((row) => String(row.id));
  const itemsByOrderId = new Map<string, RawOrderItemRow[]>();

  if (orderIds.length > 0) {
    const { data: itemRows, error: itemError } = await supabase
      .from('order_items')
      .select(ORDER_ITEM_SNAPSHOT_COLUMNS)
      .in('order_id', orderIds);

    if (itemError) {
      return {
        ok: false,
        status: 500,
        error: 'Unable to load order items right now.',
      };
    }

    for (const item of (itemRows ?? []) as unknown as RawOrderItemRow[]) {
      const key = String(item.order_id);
      const list = itemsByOrderId.get(key) ?? [];
      list.push(item);
      itemsByOrderId.set(key, list);
    }
  }

  const orders = rows.map((row) => mapOrderSummary(row, itemsByOrderId.get(String(row.id)) ?? []));
  const totalCount = typeof count === 'number' && count >= rows.length ? count : rows.length;
  const totalPages = totalCount === 0 ? 1 : Math.ceil(totalCount / options.pageSize);

  return {
    ok: true,
    orders,
    pagination: {
      page: options.page,
      pageSize: options.pageSize,
      totalCount,
      totalPages,
      hasNextPage: options.page < totalPages,
      hasPreviousPage: options.page > 1,
    },
  };
}

/**
 * Fetches full detail for a single order owned by the authenticated customer.
 * Returns uniform 404 for nonexistent, cross-user, or guest orders.
 */
export async function fetchCustomerOrderDetail(
  supabase: SupabaseClient,
  verifiedUserId: string,
  orderNumber: string
): Promise<
  | { ok: true; order: CustomerOrderDetail }
  | { ok: false; status: number; error: string }
> {
  const { data: orderRow, error: orderError } = await supabase
    .from('orders')
    .select(CUSTOMER_ORDER_DETAIL_COLUMNS)
    .eq('order_number', orderNumber)
    .eq('user_id', verifiedUserId)
    .maybeSingle();

  if (orderError) {
    return {
      ok: false,
      status: 500,
      error: 'Unable to load order details right now.',
    };
  }

  const typedRow = orderRow as unknown as RawOrderRow | null;
  if (!typedRow || typeof typedRow.user_id !== 'string' || typedRow.user_id !== verifiedUserId) {
    return {
      ok: false,
      status: 404,
      error: 'Order not found.',
    };
  }

  const { data: itemRows, error: itemError } = await supabase
    .from('order_items')
    .select(ORDER_ITEM_SNAPSHOT_COLUMNS)
    .eq('order_id', typedRow.id);

  if (itemError) {
    return {
      ok: false,
      status: 500,
      error: 'Unable to load order items right now.',
    };
  }

  return {
    ok: true,
    order: mapOrderDetail(typedRow, (itemRows ?? []) as unknown as RawOrderItemRow[]),
  };
}

/**
 * Authenticated owner tracking endpoint helper.
 * Strict ownership verification; returns privacy-minimized tracking view.
 */
export async function trackOrderForCustomer(
  supabase: SupabaseClient,
  verifiedUserId: string,
  orderNumber: string
): Promise<
  | { ok: true; tracking: OrderTrackingView }
  | { ok: false; status: number; error: string }
> {
  const { data: orderRow, error: orderError } = await supabase
    .from('orders')
    .select(CUSTOMER_ORDER_SUMMARY_COLUMNS)
    .eq('order_number', orderNumber)
    .eq('user_id', verifiedUserId)
    .maybeSingle();

  if (orderError) {
    return {
      ok: false,
      status: 500,
      error: 'Unable to check order status right now.',
    };
  }

  const typedRow = orderRow as unknown as RawOrderRow | null;
  if (!typedRow || typeof typedRow.user_id !== 'string' || typedRow.user_id !== verifiedUserId) {
    return {
      ok: false,
      status: 404,
      error: 'Order not found.',
    };
  }

  const { data: itemRows, error: itemError } = await supabase
    .from('order_items')
    .select(ORDER_ITEM_SNAPSHOT_COLUMNS)
    .eq('order_id', typedRow.id);

  if (itemError) {
    return {
      ok: false,
      status: 500,
      error: 'Unable to check order items right now.',
    };
  }

  return {
    ok: true,
    tracking: mapOrderTrackingView(typedRow, (itemRows ?? []) as unknown as RawOrderItemRow[]),
  };
}

/**
 * Guest credential-based tracking requires explicit enablement AND a durable distributed
 * rate limiter (e.g. Redis / Vercel KV / Upstash). Disabled by default without one.
 */
export function isPublicGuestTrackingEnabled(
  rateLimiter: DistributedRateLimiter | null | undefined,
  envFlag: string | undefined = process.env.ENABLE_PUBLIC_GUEST_TRACKING
): boolean {
  return envFlag === 'true' && Boolean(rateLimiter);
}

/**
 * Multi-factor guest order tracking helper (`orderNumber` + normalized `email` + normalized `phone`).
 * Strictly gated behind distributed rate limiting and returns generic 404 on any mismatch.
 */
export async function trackGuestOrderWithVerification(params: {
  getAdminClient: () => SupabaseClient;
  rateLimiter?: DistributedRateLimiter | null;
  guestTrackingEnabled?: boolean;
  clientIp?: string | null;
  orderNumber: unknown;
  email: unknown;
  phone: unknown;
}): Promise<CustomerRouteResponse> {
  const enabled =
    params.guestTrackingEnabled ??
    isPublicGuestTrackingEnabled(params.rateLimiter);

  if (!enabled || !params.rateLimiter) {
    return {
      status: 503,
      body: {
        code: 'GUEST_TRACKING_DISABLED',
        error:
          'Guest order tracking via email and phone is temporarily unavailable while distributed rate-limiting infrastructure is pending. Signed-in customers can track their orders normally.',
      },
    };
  }

  const orderNumCheck = normalizeOrderNumber(params.orderNumber);
  if (!orderNumCheck.ok) {
    return {
      status: 400,
      body: { error: orderNumCheck.error },
    };
  }

  const emailNormalized =
    typeof params.email === 'string' ? params.email.trim().toLowerCase() : '';
  if (emailNormalized.length < 5 || emailNormalized.length > 254 || !EMAIL_REGEX.test(emailNormalized)) {
    return {
      status: 400,
      body: { error: 'Please enter the valid email address used during checkout.' },
    };
  }

  const phoneCheck = normalizeIndianMobile(params.phone);
  if (!phoneCheck.ok) {
    return {
      status: 400,
      body: { error: 'Please enter the valid 10-digit Indian mobile number used during checkout.' },
    };
  }

  const rateLimitKey = `guest-track:${params.clientIp || 'unknown'}:${orderNumCheck.orderNumber}`;
  const rateResult = await params.rateLimiter.consume(rateLimitKey);
  if (!rateResult.allowed) {
    const retryAfter = String(Math.max(1, Math.ceil(rateResult.retryAfterSeconds ?? 60)));
    return {
      status: 429,
      headers: { 'Retry-After': retryAfter },
      body: {
        error: 'Too many tracking attempts. Please wait a few minutes and try again.',
      },
    };
  }

  const adminClient = params.getAdminClient();
  const { data: orderRow, error: orderError } = await adminClient
    .from('orders')
    .select(GUEST_TRACKING_ORDER_COLUMNS)
    .eq('order_number', orderNumCheck.orderNumber)
    .maybeSingle();

  if (orderError) {
    return {
      status: 500,
      body: { error: 'Unable to verify order tracking details right now.' },
    };
  }

  const typedRow = orderRow as unknown as RawOrderRow | null;
  const genericNotFound: CustomerRouteResponse = {
    status: 404,
    body: {
      error: 'No order matched the order number, email, and mobile number provided.',
    },
  };

  // Only allow unauthenticated guest tracking for true guest orders (`user_id === null`).
  if (!typedRow || typedRow.user_id !== null) {
    return genericNotFound;
  }

  const storedEmail = String(typedRow.customer_email || '').trim().toLowerCase();
  const storedPhoneResult = normalizeIndianMobile(typedRow.customer_phone ?? '');
  const storedPhone = storedPhoneResult.ok
    ? storedPhoneResult.data
    : String(typedRow.customer_phone || '').trim();

  const emailMatched = timingSafeStringEqual(storedEmail, emailNormalized);
  const phoneMatched = timingSafeStringEqual(storedPhone, phoneCheck.data);

  if (!emailMatched || !phoneMatched) {
    return genericNotFound;
  }

  const { data: itemRows, error: itemError } = await adminClient
    .from('order_items')
    .select(ORDER_ITEM_SNAPSHOT_COLUMNS)
    .eq('order_id', typedRow.id);

  if (itemError) {
    return {
      status: 500,
      body: { error: 'Unable to load tracked order items right now.' },
    };
  }

  return {
    status: 200,
    body: {
      mode: 'guest',
      tracking: mapOrderTrackingView(typedRow, (itemRows ?? []) as unknown as RawOrderItemRow[]),
    },
  };
}

/**
 * Route handler controller for GET /api/account/orders
 */
export async function handleCustomerOrdersGet(deps: {
  getVerifiedUserId: () => Promise<string | null>;
  getServerClient: () => Promise<SupabaseClient>;
  pageParam?: string | null;
  pageSizeParam?: string | null;
}): Promise<CustomerRouteResponse> {
  try {
    const userId = await deps.getVerifiedUserId();
    if (!userId) {
      return {
        status: 401,
        body: { error: 'Authentication required to view order history.' },
      };
    }

    const paginationCheck = parseCustomerOrdersPagination({
      page: deps.pageParam,
      pageSize: deps.pageSizeParam,
    });
    if (!paginationCheck.ok) {
      return {
        status: 400,
        body: { error: paginationCheck.error },
      };
    }

    const supabase = await deps.getServerClient();
    const result = await fetchCustomerOrders(supabase, userId, {
      page: paginationCheck.page,
      pageSize: paginationCheck.pageSize,
    });

    if (!result.ok) {
      return {
        status: result.status,
        body: { error: result.error },
      };
    }

    return {
      status: 200,
      body: {
        orders: result.orders,
        pagination: result.pagination,
      },
    };
  } catch {
    return {
      status: 500,
      body: { error: 'Unexpected error while loading orders.' },
    };
  }
}

/**
 * Route handler controller for GET /api/account/orders/[orderNumber]
 */
export async function handleCustomerOrderDetailGet(deps: {
  getVerifiedUserId: () => Promise<string | null>;
  getServerClient: () => Promise<SupabaseClient>;
  orderNumber: string;
}): Promise<CustomerRouteResponse> {
  try {
    const userId = await deps.getVerifiedUserId();
    if (!userId) {
      return {
        status: 401,
        body: { error: 'Authentication required to view order details.' },
      };
    }

    const orderNumCheck = normalizeOrderNumber(deps.orderNumber);
    if (!orderNumCheck.ok) {
      return {
        status: 400,
        body: { error: orderNumCheck.error },
      };
    }

    const supabase = await deps.getServerClient();
    const result = await fetchCustomerOrderDetail(supabase, userId, orderNumCheck.orderNumber);

    if (!result.ok) {
      return {
        status: result.status,
        body: { error: result.error },
      };
    }

    return {
      status: 200,
      body: {
        order: result.order,
      },
    };
  } catch {
    return {
      status: 500,
      body: { error: 'Unexpected error while loading order details.' },
    };
  }
}

/**
 * Route handler controller for POST /api/orders/track
 */
export async function handleOrderTrackPost(deps: {
  getVerifiedUserId: () => Promise<string | null>;
  getServerClient: () => Promise<SupabaseClient>;
  getAdminClient: () => SupabaseClient;
  rateLimiter?: DistributedRateLimiter | null;
  guestTrackingEnabled?: boolean;
  originHeader?: string | null;
  hostHeader?: string | null;
  secFetchSiteHeader?: string | null;
  clientIp?: string | null;
  body: unknown;
}): Promise<CustomerRouteResponse> {
  try {
    const originCheck = validateCheckoutOrigin({
      originHeader: deps.originHeader ?? null,
      hostHeader: deps.hostHeader ?? null,
      secFetchSiteHeader: deps.secFetchSiteHeader ?? null,
    });
    if (!originCheck.ok) {
      return {
        status: 403,
        body: { error: originCheck.error },
      };
    }

    if (!deps.body || typeof deps.body !== 'object' || Array.isArray(deps.body)) {
      return {
        status: 400,
        body: { error: 'Invalid tracking request payload.' },
      };
    }

    const payload = deps.body as Record<string, unknown>;
    const userId = await deps.getVerifiedUserId();

    if (userId) {
      const orderNumCheck = normalizeOrderNumber(payload.orderNumber);
      if (!orderNumCheck.ok) {
        return {
          status: 400,
          body: { error: orderNumCheck.error },
        };
      }

      const supabase = await deps.getServerClient();
      const result = await trackOrderForCustomer(supabase, userId, orderNumCheck.orderNumber);

      if (!result.ok) {
        return {
          status: result.status,
          body: { error: result.error },
        };
      }

      return {
        status: 200,
        body: {
          mode: 'authenticated',
          tracking: result.tracking,
        },
      };
    }

    return await trackGuestOrderWithVerification({
      getAdminClient: deps.getAdminClient,
      rateLimiter: deps.rateLimiter,
      guestTrackingEnabled: deps.guestTrackingEnabled,
      clientIp: deps.clientIp,
      orderNumber: payload.orderNumber,
      email: payload.email,
      phone: payload.phone,
    });
  } catch {
    return {
      status: 500,
      body: { error: 'Unexpected error while tracking order.' },
    };
  }
}
