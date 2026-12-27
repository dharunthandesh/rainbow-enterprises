import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AdminRouteResponsePayload } from '@/lib/admin/products';
import {
  isValidSkuUuid,
  roundCurrency,
  validateCheckoutRequestPayload,
  validateCheckoutWithClient,
  type CheckoutLineInput,
} from '@/lib/checkout/pricing';

export const GUEST_SESSION_COOKIE_NAME = 'rb_checkout_guest';
export const ORDER_CONFIRM_COOKIE_NAME = 'rb_order_confirm';
export const GUEST_SESSION_COOKIE_MAX_AGE = 60 * 60 * 24; // 24 hours
export const CONFIRMATION_TOKEN_TTL_SECONDS = 60 * 60 * 24; // 24 hours
export const MAX_ORDER_NUMBER_RETRIES = 3;
export const COD_ORDERS_ENABLED: boolean = false;
export const ONLINE_PAYMENTS_ENABLED: boolean = false;
export const COD_DISABLED_MESSAGE =
  'Cash on Delivery (COD) has been disabled. Rainbow Enterprises accepts online payments via Razorpay only, which will be enabled shortly.';
export const ONLINE_PAYMENT_UNAVAILABLE_MESSAGE =
  'Online payment via Razorpay is not yet enabled. Your cart has been preserved and no order was placed.';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const INDIAN_MOBILE_REGEX = /^[6-9]\d{9}$/;
const PIN_CODE_REGEX = /^\d{6}$/;

export interface CreateOrderCustomerInput {
  fullName: string;
  email: string;
  phone: string;
  address: string;
  city: string;
  state: string;
  zipCode: string;
}

export interface CreateOrderParsedPayload {
  requestId: string;
  paymentMethod: 'cod';
  customer: CreateOrderCustomerInput;
  items: CheckoutLineInput[];
  couponCode: string | null;
  notes: string | null;
}

export interface CreatedOrderItemSummary {
  id: string;
  productId: string | null;
  productName: string;
  productPrice: number;
  quantity: number;
  weight: string | null;
}

export interface CreatedOrderConfirmationSummary {
  id: string;
  orderNumber: string;
  status: string;
  paymentMethod: string;
  paymentStatus: string;
  subtotal: number;
  shippingCost: number;
  discountAmount: number;
  couponCode: string | null;
  totalAmount: number;
  createdAt: string;
  items: CreatedOrderItemSummary[];
}

export interface OrderReceiptDetail extends CreatedOrderConfirmationSummary {
  customerName?: string;
  customerEmail?: string;
  shippingAddress?: string;
  shippingCity?: string;
  shippingState?: string;
  shippingZipCode?: string;
  notes?: string | null;
}

export interface GuestCookieAttributes {
  httpOnly: true;
  sameSite: 'lax';
  secure: boolean;
  path: '/api/checkout';
  maxAge: number;
}

export interface ConfirmationCookieAttributes {
  httpOnly: true;
  sameSite: 'lax';
  secure: boolean;
  path: '/api/checkout/order-confirmation';
  maxAge: number;
}

export function getGuestCookieOptions(isProduction = process.env.NODE_ENV === 'production'): GuestCookieAttributes {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProduction,
    path: '/api/checkout',
    maxAge: GUEST_SESSION_COOKIE_MAX_AGE,
  };
}

export function getConfirmationCookieOptions(
  isProduction = process.env.NODE_ENV === 'production'
): ConfirmationCookieAttributes {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProduction,
    path: '/api/checkout/order-confirmation',
    maxAge: CONFIRMATION_TOKEN_TTL_SECONDS,
  };
}

/**
 * Retrieves the dedicated server-only retry/signing secret.
 * Never exposed to client bundles.
 */
export function getCheckoutRetrySecret(): string {
  if (typeof window !== 'undefined') {
    throw new Error('SECURITY VIOLATION: CHECKOUT_RETRY_SECRET cannot be accessed in browser.');
  }
  const secret = (process.env.CHECKOUT_RETRY_SECRET || '').trim();
  if (!secret || secret.length < 16) {
    throw new Error('CHECKOUT_CONFIG_ERROR: Checkout security secret is not configured.');
  }
  return secret;
}

export function hasCheckoutRetrySecretConfigured(): boolean {
  if (typeof window !== 'undefined') return false;
  const secret = (process.env.CHECKOUT_RETRY_SECRET || '').trim();
  return secret.length >= 16;
}

function hmacSha256Hex(secret: string, value: string): string {
  return crypto.createHmac('sha256', secret).update(value).digest('hex');
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (!/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b) || a.length !== b.length) {
    return false;
  }
  const bufA = Buffer.from(a.toLowerCase(), 'hex');
  const bufB = Buffer.from(b.toLowerCase(), 'hex');
  if (bufA.length === 0 || bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Generates a fresh CSPRNG guest session ID with an explicit server-enforced expiry timestamp,
 * signed using HMAC-SHA256.
 */
export function createSignedGuestCookieValue(
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): {
  guestSessionId: string;
  cookieValue: string;
  expiresAt: number;
} {
  const guestSessionId = crypto.randomUUID().toLowerCase();
  const expiresAt = Math.floor(nowSeconds) + GUEST_SESSION_COOKIE_MAX_AGE;
  const sig = hmacSha256Hex(secret, `guest-cookie:${guestSessionId}:${expiresAt}`);
  return {
    guestSessionId,
    cookieValue: `${guestSessionId}.${expiresAt}.${sig}`,
    expiresAt,
  };
}

/**
 * Verifies a signed rb_checkout_guest cookie using constant-time comparison and server-side expiry.
 */
export function verifySignedGuestCookieValue(
  rawCookieValue: string | undefined | null,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): string | null {
  if (!rawCookieValue || typeof rawCookieValue !== 'string') {
    return null;
  }
  const trimmed = rawCookieValue.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 3) {
    return null;
  }
  const [rawSessionId, rawExp, providedHex] = parts;
  const guestSessionId = rawSessionId.trim().toLowerCase();
  if (!UUID_REGEX.test(guestSessionId) || !/^\d{10,12}$/.test(rawExp) || providedHex.length !== 64) {
    return null;
  }

  const exp = Number(rawExp);
  if (!Number.isSafeInteger(exp) || exp <= nowSeconds) {
    return null;
  }

  const expectedHex = hmacSha256Hex(secret, `guest-cookie:${guestSessionId}:${exp}`);
  if (!constantTimeHexEqual(expectedHex, providedHex)) {
    return null;
  }
  return guestSessionId;
}

/**
 * Derives an opaque, non-reversible server-scoped identity tag for the verified checkout caller.
 * Contains zero PII, raw user IDs, or cookie secrets.
 */
export function deriveCallerIdentityTag(params: {
  secret: string;
  userId: string | null;
  guestSessionId: string | null;
}): string | null {
  if (params.userId) {
    return hmacSha256Hex(params.secret, `identity:auth:${params.userId}`).slice(0, 32);
  }
  if (params.guestSessionId) {
    return hmacSha256Hex(params.secret, `identity:guest:${params.guestSessionId}`).slice(0, 32);
  }
  return null;
}

export function resolveValidateGuestSession(params: {
  userId?: string | null;
  existingCookie: string | undefined | null;
  preserveGuestSessionOnly: boolean;
  secret: string;
  nowSeconds?: number;
}): {
  guestSessionValid: boolean;
  newGuestCookie: string | null;
  callerIdentityId: string | null;
} {
  if (params.userId) {
    return {
      guestSessionValid: true,
      newGuestCookie: null,
      callerIdentityId: deriveCallerIdentityTag({
        secret: params.secret,
        userId: params.userId,
        guestSessionId: null,
      }),
    };
  }

  const nowSeconds = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const validSessionId = verifySignedGuestCookieValue(
    params.existingCookie,
    params.secret,
    nowSeconds
  );
  if (validSessionId) {
    return {
      guestSessionValid: true,
      newGuestCookie: null,
      callerIdentityId: deriveCallerIdentityTag({
        secret: params.secret,
        userId: null,
        guestSessionId: validSessionId,
      }),
    };
  }
  if (!params.preserveGuestSessionOnly) {
    const { guestSessionId, cookieValue } = createSignedGuestCookieValue(params.secret, nowSeconds);
    return {
      guestSessionValid: true,
      newGuestCookie: cookieValue,
      callerIdentityId: deriveCallerIdentityTag({
        secret: params.secret,
        userId: null,
        guestSessionId,
      }),
    };
  }
  return { guestSessionValid: false, newGuestCookie: null, callerIdentityId: null };
}

/**
 * Deterministically converts an HMAC-SHA256 digest into a valid RFC-4122 v4-formatted UUID.
 */
export function deriveOrderUuidFromHmac(secret: string, scopeKey: string): string {
  const digest = crypto.createHmac('sha256', secret).update(scopeKey).digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-');
}

export function generateCollisionResistantOrderNumber(now: Date = new Date()): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  const randomSuffix = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `RWB-${y}${m}${d}-${randomSuffix}`;
}

export interface ConfirmationTokenPayload {
  orderId: string;
  orderNumber: string;
  userId: string | null;
  guestHash: string | null;
  exp: number;
}

/**
 * Creates a short-lived HMAC-signed confirmation token bound to the caller
 * (authenticated userId or sha256 of the guest's HttpOnly session cookie).
 */
export function createOrderConfirmationToken(
  params: {
    orderId: string;
    orderNumber: string;
    userId: string | null;
    guestSessionId: string | null;
    nowSeconds?: number;
  },
  secret: string
): string {
  const nowSeconds = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const payload: ConfirmationTokenPayload = {
    orderId: params.orderId,
    orderNumber: params.orderNumber,
    userId: params.userId,
    guestHash: params.userId ? null : params.guestSessionId ? sha256Hex(params.guestSessionId) : null,
    exp: nowSeconds + CONFIRMATION_TOKEN_TTL_SECONDS,
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = hmacSha256Hex(secret, `order-confirm:${encodedPayload}`);
  return `${encodedPayload}.${sig}`;
}

export function verifyOrderConfirmationToken(
  token: string | undefined | null,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): ConfirmationTokenPayload | null {
  if (!token || typeof token !== 'string') {
    return null;
  }
  const parts = token.trim().split('.');
  if (parts.length !== 2) {
    return null;
  }
  const [encodedPayload, providedHex] = parts;
  if (!encodedPayload || providedHex.length !== 64) {
    return null;
  }

  const expectedHex = hmacSha256Hex(secret, `order-confirm:${encodedPayload}`);
  if (!constantTimeHexEqual(expectedHex, providedHex)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encodedPayload, 'base64url').toString('utf8')
    ) as ConfirmationTokenPayload;

    if (
      !parsed ||
      typeof parsed.orderId !== 'string' ||
      !UUID_REGEX.test(parsed.orderId) ||
      typeof parsed.orderNumber !== 'string' ||
      typeof parsed.exp !== 'number' ||
      parsed.exp <= nowSeconds
    ) {
      return null;
    }

    return parsed;
  } catch {
    return null;
  }
}

/**
 * Validates Origin and Fetch Metadata headers to block cross-site CSRF on checkout mutations.
 * Never trusts x-forwarded-host headers.
 */
export function validateCheckoutOrigin(params: {
  originHeader: string | null;
  hostHeader: string | null;
  secFetchSiteHeader: string | null;
  siteUrlEnv?: string;
  isProduction?: boolean;
}): { ok: true } | { ok: false; error: string } {
  const secFetchSite = (params.secFetchSiteHeader || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    return { ok: false, error: 'Cross-site checkout requests are not allowed.' };
  }

  const originRaw = (params.originHeader || '').trim();
  if (!originRaw) {
    return { ok: true };
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originRaw);
  } catch {
    return { ok: false, error: 'Invalid request origin header.' };
  }

  const allowedOrigins = new Set<string>();
  const siteUrlRaw = (params.siteUrlEnv ?? process.env.NEXT_PUBLIC_SITE_URL ?? '').trim();
  if (siteUrlRaw) {
    try {
      const configuredUrl = new URL(siteUrlRaw);
      allowedOrigins.add(configuredUrl.origin);
      if (configuredUrl.hostname === 'localhost') {
        const portSuffix = configuredUrl.port ? `:${configuredUrl.port}` : '';
        allowedOrigins.add(`${configuredUrl.protocol}//127.0.0.1${portSuffix}`);
      } else if (configuredUrl.hostname === '127.0.0.1') {
        const portSuffix = configuredUrl.port ? `:${configuredUrl.port}` : '';
        allowedOrigins.add(`${configuredUrl.protocol}//localhost${portSuffix}`);
      }
    } catch {
      // Ignore invalid env URL
    }
  }

  const isProd = params.isProduction ?? process.env.NODE_ENV === 'production';
  const hostRaw = (params.hostHeader || '').trim();
  if (hostRaw && /^[a-z0-9.-]+(?::\d{1,5})?$/i.test(hostRaw)) {
    const hostnameOnly = hostRaw.split(':')[0].toLowerCase();
    if (!isProd && (hostnameOnly === 'localhost' || hostnameOnly === '127.0.0.1')) {
      allowedOrigins.add(`http://${hostRaw}`);
    } else if (isProd) {
      allowedOrigins.add(`https://${hostRaw}`);
    }
  }

  if (allowedOrigins.size > 0 && !allowedOrigins.has(parsedOrigin.origin)) {
    return { ok: false, error: 'Request origin is not authorized for checkout.' };
  }

  return { ok: true };
}

/**
 * Strictly validates customer, address, paymentMethod (COD only), items, coupon, and requestId.
 */
export function validateCreateOrderPayload(
  rawInput: unknown
): { ok: true; data: CreateOrderParsedPayload } | { ok: false; error: string } {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return { ok: false, error: 'Invalid checkout submission payload.' };
  }

  const input = rawInput as Record<string, unknown>;

  if (typeof input.requestId !== 'string' || !isValidSkuUuid(input.requestId)) {
    return { ok: false, error: 'A valid checkout requestId UUID is required.' };
  }

  const rawPaymentMethod =
    typeof input.paymentMethod === 'string' ? input.paymentMethod.trim().toLowerCase() : '';
  if (rawPaymentMethod === 'cod' && !COD_ORDERS_ENABLED) {
    return {
      ok: false,
      error: COD_DISABLED_MESSAGE,
    };
  }
  if (rawPaymentMethod !== 'cod' && !ONLINE_PAYMENTS_ENABLED) {
    return {
      ok: false,
      error: ONLINE_PAYMENT_UNAVAILABLE_MESSAGE,
    };
  }
  if (rawPaymentMethod !== 'cod') {
    return {
      ok: false,
      error: ONLINE_PAYMENT_UNAVAILABLE_MESSAGE,
    };
  }

  const fullName = typeof input.fullName === 'string' ? input.fullName.trim() : '';
  if (fullName.length < 3 || fullName.length > 120) {
    return { ok: false, error: 'Full name must be between 3 and 120 characters.' };
  }

  const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
  if (email.length < 5 || email.length > 254 || !EMAIL_REGEX.test(email)) {
    return { ok: false, error: 'Please enter a valid email address.' };
  }

  const phone = typeof input.phone === 'string' ? input.phone.trim() : '';
  if (!INDIAN_MOBILE_REGEX.test(phone)) {
    return { ok: false, error: 'Please enter a valid 10-digit Indian mobile number.' };
  }

  const address = typeof input.address === 'string' ? input.address.trim() : '';
  if (address.length < 10 || address.length > 500) {
    return { ok: false, error: 'Street address must be between 10 and 500 characters.' };
  }

  const city = typeof input.city === 'string' ? input.city.trim() : '';
  if (city.length < 2 || city.length > 100) {
    return { ok: false, error: 'City must be between 2 and 100 characters.' };
  }

  const state = typeof input.state === 'string' ? input.state.trim() : '';
  if (state.length < 2 || state.length > 100) {
    return { ok: false, error: 'State must be between 2 and 100 characters.' };
  }

  const zipCode = typeof input.zipCode === 'string' ? input.zipCode.trim() : '';
  if (!PIN_CODE_REGEX.test(zipCode)) {
    return { ok: false, error: 'Postal PIN code must be exactly 6 digits.' };
  }

  let notes: string | null = null;
  if (input.notes !== undefined && input.notes !== null) {
    if (typeof input.notes !== 'string') {
      return { ok: false, error: 'Order notes must be text.' };
    }
    const trimmedNotes = input.notes.trim();
    if (trimmedNotes.length > 500) {
      return { ok: false, error: 'Order notes must be 500 characters or fewer.' };
    }
    notes = trimmedNotes || null;
  }

  const lineValidation = validateCheckoutRequestPayload({
    items: input.items,
    couponCode: input.couponCode,
  });
  if (!lineValidation.ok) {
    return lineValidation;
  }

  return {
    ok: true,
    data: {
      requestId: input.requestId.trim().toLowerCase(),
      paymentMethod: 'cod',
      customer: {
        fullName,
        email,
        phone,
        address,
        city,
        state,
        zipCode,
      },
      items: lineValidation.items,
      couponCode: lineValidation.couponCode,
      notes,
    },
  };
}

export function buildCanonicalOrderSignature(params: {
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  shippingAddress: string;
  shippingCity: string;
  shippingState: string;
  shippingZipCode: string;
  couponCode: string | null;
  notes?: string | null;
  items: Array<{ productId: string | null; quantity: number }>;
}): string {
  const aggregated = new Map<string, number>();
  for (const item of params.items) {
    if (!item.productId) continue;
    aggregated.set(
      item.productId,
      (aggregated.get(item.productId) ?? 0) + Math.floor(Number(item.quantity || 0))
    );
  }
  const sortedItems = Array.from(aggregated.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([product_id, quantity]) => ({ product_id, quantity }));

  return JSON.stringify({
    customer_name: params.customerName.trim(),
    customer_email: params.customerEmail.trim().toLowerCase(),
    customer_phone: params.customerPhone.trim(),
    shipping_address: params.shippingAddress.trim(),
    shipping_city: params.shippingCity.trim(),
    shipping_state: params.shippingState.trim(),
    shipping_zip_code: params.shippingZipCode.trim(),
    coupon_code: params.couponCode ? params.couponCode.trim().toUpperCase() : null,
    notes: params.notes ? params.notes.trim() || null : null,
    items: sortedItems,
  });
}

function normalizeCreatedOrderResponse(rpcPayload: Record<string, unknown>): {
  deduplicated: boolean;
  order: CreatedOrderConfirmationSummary;
} {
  const rawOrder = (rpcPayload.order || {}) as Record<string, unknown>;
  const rawItems = Array.isArray(rpcPayload.items) ? rpcPayload.items : [];

  const items: CreatedOrderItemSummary[] = rawItems.map((raw) => {
    const row = raw as Record<string, unknown>;
    return {
      id: String(row.id || ''),
      productId: row.product_id != null ? String(row.product_id) : null,
      productName: String(row.product_name || ''),
      productPrice: roundCurrency(Number(row.product_price ?? 0)),
      quantity: Math.floor(Number(row.quantity ?? 0)),
      weight: row.weight != null ? String(row.weight) : null,
    };
  });

  return {
    deduplicated: Boolean(rpcPayload.deduplicated),
    order: {
      id: String(rawOrder.id || ''),
      orderNumber: String(rawOrder.order_number || ''),
      status: String(rawOrder.status || 'New'),
      paymentMethod: String(rawOrder.payment_method || 'cod'),
      paymentStatus: String(rawOrder.payment_status || 'pending'),
      subtotal: roundCurrency(Number(rawOrder.subtotal ?? 0)),
      shippingCost: roundCurrency(Number(rawOrder.shipping_cost ?? 0)),
      discountAmount: roundCurrency(Number(rawOrder.discount_amount ?? 0)),
      couponCode: rawOrder.coupon_code != null ? String(rawOrder.coupon_code) : null,
      totalAmount: roundCurrency(Number(rawOrder.total_amount ?? 0)),
      createdAt: String(rawOrder.created_at || new Date().toISOString()),
      items,
    },
  };
}

function mapRpcErrorToHttpResponse(message: string): AdminRouteResponsePayload | null {
  const prefixes: Array<{ prefix: string; status: number }> = [
    { prefix: 'CHECKOUT_VALIDATION:', status: 400 },
    { prefix: 'COUPON_INVALID:', status: 400 },
    { prefix: 'PRODUCT_NOT_FOUND:', status: 409 },
    { prefix: 'PRODUCT_INACTIVE:', status: 409 },
    { prefix: 'INSUFFICIENT_STOCK:', status: 409 },
    { prefix: 'CHECKOUT_CONFLICT:', status: 409 },
  ];

  for (const { prefix, status } of prefixes) {
    if (message.startsWith(prefix)) {
      return {
        status,
        body: { error: message.slice(prefix.length).trim() },
      };
    }
  }

  return null;
}

export interface CreateOrderRouteDeps {
  getAdminClient: () => SupabaseClient;
  getAuthenticatedUserId: () => Promise<string | null>;
  rawGuestCookie?: string | null;
  originHeader?: string | null;
  hostHeader?: string | null;
  secFetchSiteHeader?: string | null;
  siteUrlEnv?: string;
  isProduction?: boolean;
  secretOverride?: string;
  generateOrderNumber?: () => string;
  now?: Date;
}

export interface CreateOrderRouteResult extends AdminRouteResponsePayload {
  setConfirmationCookieValue?: string;
}

/**
 * Full server-side COD order creation handler:
 * 1. Validates CSRF Origin & Fetch Metadata.
 * 2. Strictly validates customer, address, SKU, quantity, coupon & COD payment method.
 * 3. Resolves caller identity exclusively via server session or valid signed HttpOnly guest cookie.
 *    (Rejects missing/forged/expired guest cookies with 401 without calling the order RPC.)
 * 4. Revalidates live prices, stock, and coupon via Stage 4.2 pricing engine.
 * 5. Calls create_cod_order_atomic RPC (retrying order_number collisions up to 3 times).
 */
export async function handleCheckoutCreateOrderPost(
  rawBody: unknown,
  deps: CreateOrderRouteDeps
): Promise<CreateOrderRouteResult> {
  try {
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

    const rawPaymentMethod =
      rawBody &&
      typeof rawBody === 'object' &&
      !Array.isArray(rawBody) &&
      typeof (rawBody as Record<string, unknown>).paymentMethod === 'string'
        ? String((rawBody as Record<string, unknown>).paymentMethod).trim().toLowerCase()
        : '';

    if (!COD_ORDERS_ENABLED && (rawPaymentMethod === 'cod' || rawPaymentMethod === '')) {
      return {
        status: 503,
        body: {
          code: 'COD_DISABLED_ONLINE_ONLY',
          error: COD_DISABLED_MESSAGE,
        },
      };
    }

    if (!ONLINE_PAYMENTS_ENABLED) {
      return {
        status: 503,
        body: {
          code: 'ONLINE_PAYMENT_UNAVAILABLE',
          error: ONLINE_PAYMENT_UNAVAILABLE_MESSAGE,
        },
      };
    }

    const parsed = validateCreateOrderPayload(rawBody);
    if (!parsed.ok) {
      return { status: 400, body: { error: parsed.error } };
    }

    const rawExpectedIdentityTag =
      rawBody &&
      typeof rawBody === 'object' &&
      typeof (rawBody as Record<string, unknown>).expectedIdentityTag === 'string'
        ? String((rawBody as Record<string, unknown>).expectedIdentityTag).trim()
        : null;

    const secret = deps.secretOverride || getCheckoutRetrySecret();
    const userId = await deps.getAuthenticatedUserId();

    let guestSessionId: string | null = null;
    let derivedOrderId: string;

    if (userId) {
      derivedOrderId = deriveOrderUuidFromHmac(
        secret,
        `auth:${userId}:${parsed.data.requestId}`
      );
    } else {
      const nowSeconds = Math.floor((deps.now || new Date()).getTime() / 1000);
      guestSessionId = verifySignedGuestCookieValue(deps.rawGuestCookie, secret, nowSeconds);
      if (!guestSessionId) {
        return {
          status: 401,
          body: {
            code: 'GUEST_SESSION_REQUIRED',
            error:
              'Your guest checkout session is missing or expired. Please contact store support to confirm whether a previous order was placed.',
          },
        };
      }
      derivedOrderId = deriveOrderUuidFromHmac(
        secret,
        `guest:${guestSessionId}:${parsed.data.requestId}`
      );
    }

    if (rawExpectedIdentityTag) {
      const actualIdentityTag = deriveCallerIdentityTag({
        secret,
        userId,
        guestSessionId,
      });
      if (!actualIdentityTag || !constantTimeHexEqual(actualIdentityTag, rawExpectedIdentityTag)) {
        return {
          status: 409,
          body: {
            code: 'IDENTITY_CHANGED_UNRESOLVED_ATTEMPT',
            error:
              'Your verified checkout identity changed while an unresolved order attempt was pending. To prevent duplicate orders, please restore your original session or contact store support.',
          },
        };
      }
    }

    const adminClient = deps.getAdminClient();

    // Idempotent recovery BEFORE live stock/coupon checks so already-committed orders can still
    // be recovered cleanly even if stock dropped to 0 or the coupon hit its limit afterward.
    const { data: existingOrder, error: existingOrderError } = await adminClient
      .from('orders')
      .select(
        'id, order_number, user_id, customer_name, customer_email, customer_phone, shipping_address, shipping_city, shipping_state, shipping_zip_code, payment_method, payment_status, status, subtotal, shipping_cost, discount_amount, coupon_code, notes, total_amount, created_at'
      )
      .eq('id', derivedOrderId)
      .maybeSingle();

    if (existingOrderError) {
      console.error('[POST /api/checkout/create-order lookup error]:', existingOrderError.message);
      return {
        status: 500,
        body: { error: 'Unable to verify existing order status. Please try again.' },
      };
    }

    if (existingOrder) {
      const existingOwnerId = existingOrder.user_id ? String(existingOrder.user_id) : null;
      if ((userId ?? null) !== existingOwnerId) {
        return {
          status: 409,
          body: { error: 'Order request conflict for this checkout session.' },
        };
      }

      const { data: existingItems, error: existingItemsError } = await adminClient
        .from('order_items')
        .select('id, product_id, product_name, product_price, quantity, weight')
        .eq('order_id', derivedOrderId)
        .order('created_at', { ascending: true });

      if (existingItemsError) {
        console.error(
          '[POST /api/checkout/create-order items lookup error]:',
          existingItemsError.message
        );
        return {
          status: 500,
          body: { error: 'Unable to verify existing order items. Please try again.' },
        };
      }

      const storedItemsList = (existingItems || []).map((row) => ({
        productId: row.product_id != null ? String(row.product_id) : null,
        quantity: Number(row.quantity ?? 0),
      }));

      const existingSig = buildCanonicalOrderSignature({
        customerName: String(existingOrder.customer_name || ''),
        customerEmail: String(existingOrder.customer_email || ''),
        customerPhone: String(existingOrder.customer_phone || ''),
        shippingAddress: String(existingOrder.shipping_address || ''),
        shippingCity: String(existingOrder.shipping_city || ''),
        shippingState: String(existingOrder.shipping_state || ''),
        shippingZipCode: String(existingOrder.shipping_zip_code || ''),
        couponCode: existingOrder.coupon_code != null ? String(existingOrder.coupon_code) : null,
        notes: existingOrder.notes != null ? String(existingOrder.notes) : null,
        items: storedItemsList,
      });

      const requestedSig = buildCanonicalOrderSignature({
        customerName: parsed.data.customer.fullName,
        customerEmail: parsed.data.customer.email,
        customerPhone: parsed.data.customer.phone,
        shippingAddress: parsed.data.customer.address,
        shippingCity: parsed.data.customer.city,
        shippingState: parsed.data.customer.state,
        shippingZipCode: parsed.data.customer.zipCode,
        couponCode: parsed.data.couponCode,
        notes: parsed.data.notes,
        items: parsed.data.items,
      });

      if (existingSig !== requestedSig) {
        return {
          status: 409,
          body: {
            error: 'This checkout request ID was already used with different order details.',
          },
        };
      }

      const normalized = normalizeCreatedOrderResponse({
        deduplicated: true,
        order: existingOrder,
        items: existingItems || [],
      });
      const confirmationToken = createOrderConfirmationToken(
        {
          orderId: normalized.order.id,
          orderNumber: normalized.order.orderNumber,
          userId,
          guestSessionId: userId ? null : guestSessionId,
        },
        secret
      );

      return {
        status: 200,
        body: {
          deduplicated: true,
          order: normalized.order,
        },
        setConfirmationCookieValue: userId ? undefined : confirmationToken,
      };
    }

    // Pre-check via Stage 4.2 pricing engine before RPC so itemErrors & couponError are structured clearly
    const pricingCheck = await validateCheckoutWithClient(
      adminClient,
      parsed.data.items,
      parsed.data.couponCode,
      deps.now
    );

    if (pricingCheck.itemErrors.length > 0) {
      return {
        status: 409,
        body: {
          error: pricingCheck.itemErrors[0].message,
          itemErrors: pricingCheck.itemErrors,
        },
      };
    }

    if (pricingCheck.couponError) {
      return {
        status: 400,
        body: {
          error: pricingCheck.couponError,
          couponError: pricingCheck.couponError,
        },
      };
    }

    const orderNumGen =
      deps.generateOrderNumber || (() => generateCollisionResistantOrderNumber(deps.now));

    const rpcItems = parsed.data.items.map((item) => ({
      product_id: item.productId,
      quantity: item.quantity,
    }));

    for (let attempt = 0; attempt < MAX_ORDER_NUMBER_RETRIES; attempt++) {
      const candidateOrderNumber = orderNumGen();

      const { data: rpcData, error: rpcError } = await adminClient.rpc(
        'create_cod_order_atomic',
        {
          p_order_id: derivedOrderId,
          p_order_number: candidateOrderNumber,
          p_user_id: userId,
          p_customer_name: parsed.data.customer.fullName,
          p_customer_email: parsed.data.customer.email,
          p_customer_phone: parsed.data.customer.phone,
          p_shipping_address: parsed.data.customer.address,
          p_shipping_city: parsed.data.customer.city,
          p_shipping_state: parsed.data.customer.state,
          p_shipping_zip_code: parsed.data.customer.zipCode,
          p_coupon_code: parsed.data.couponCode,
          p_notes: parsed.data.notes,
          p_items: rpcItems,
        }
      );

      if (!rpcError && rpcData && typeof rpcData === 'object') {
        const normalized = normalizeCreatedOrderResponse(rpcData as Record<string, unknown>);
        const confirmationToken = createOrderConfirmationToken(
          {
            orderId: normalized.order.id,
            orderNumber: normalized.order.orderNumber,
            userId,
            guestSessionId: userId ? null : guestSessionId,
          },
          secret
        );

        return {
          status: normalized.deduplicated ? 200 : 201,
          body: {
            deduplicated: normalized.deduplicated,
            order: normalized.order,
          },
          setConfirmationCookieValue: userId ? undefined : confirmationToken,
        };
      }

      const errMsg = rpcError?.message || '';
      if (errMsg.startsWith('ORDER_NUMBER_CONFLICT:')) {
        continue;
      }

      const mapped = mapRpcErrorToHttpResponse(errMsg);
      if (mapped) {
        return mapped;
      }

      console.error('[create_cod_order_atomic RPC error]:', errMsg);
      return {
        status: 500,
        body: { error: 'Unable to complete your order right now. Your cart has been preserved.' },
      };
    }

    return {
      status: 503,
      body: { error: 'Could not allocate a unique order number. Please retry your order.' },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Checkout processing failed.';
    if (message.startsWith('CHECKOUT_CONFIG_ERROR:')) {
      console.error('[POST /api/checkout/create-order config error]:', message);
      return {
        status: 500,
        body: { error: 'Order service configuration is incomplete. Please try again later.' },
      };
    }
    console.error('[POST /api/checkout/create-order error]:', message);
    return {
      status: 500,
      body: { error: 'Unable to process your order right now. Your cart has been preserved.' },
    };
  }
}

export interface OrderConfirmationRouteDeps {
  getAdminClient: () => SupabaseClient;
  getCallerSession: () => Promise<{ userId: string | null; isAdmin: boolean }>;
  orderNumber: string | null;
  rawConfirmCookie?: string | null;
  rawGuestCookie?: string | null;
  secretOverride?: string;
}

/**
 * Fetches an order receipt strictly for:
 * 1. Verified admin users (for invoice printing), OR
 * 2. Authenticated order owners matching user_id === session.userId, OR
 * 3. Guest callers holding BOTH a valid HttpOnly rb_order_confirm cookie AND matching HttpOnly rb_checkout_guest cookie.
 */
export async function handleOrderConfirmationGet(
  deps: OrderConfirmationRouteDeps
): Promise<AdminRouteResponsePayload> {
  try {
    const normalizedOrderNum = (deps.orderNumber || '').trim();
    if (!normalizedOrderNum || normalizedOrderNum.length > 40) {
      return { status: 400, body: { error: 'A valid orderNumber query parameter is required.' } };
    }

    const session = await deps.getCallerSession();
    const adminClient = deps.getAdminClient();

    let authorizedVia: 'admin' | 'user' | 'guest_cookie' | null = null;
    let tokenOrderId: string | null = null;

    if (session.isAdmin) {
      authorizedVia = 'admin';
    } else if (session.userId) {
      authorizedVia = 'user';
    } else if (deps.rawConfirmCookie && deps.rawGuestCookie) {
      const secret = deps.secretOverride || getCheckoutRetrySecret();
      const verifiedToken = verifyOrderConfirmationToken(deps.rawConfirmCookie, secret);
      const guestSessionId = verifySignedGuestCookieValue(deps.rawGuestCookie, secret);

      if (
        verifiedToken &&
        verifiedToken.orderNumber === normalizedOrderNum &&
        verifiedToken.userId === null &&
        verifiedToken.guestHash &&
        guestSessionId &&
        constantTimeHexEqual(verifiedToken.guestHash, sha256Hex(guestSessionId))
      ) {
        authorizedVia = 'guest_cookie';
        tokenOrderId = verifiedToken.orderId;
      }
    }

    if (!authorizedVia) {
      return {
        status: 401,
        body: { error: 'Authorization required to view this order confirmation.' },
      };
    }

    let orderQuery = adminClient
      .from('orders')
      .select(
        'id, order_number, user_id, customer_name, customer_email, shipping_address, shipping_city, shipping_state, shipping_zip_code, payment_method, payment_status, status, subtotal, shipping_cost, discount_amount, coupon_code, total_amount, notes, created_at'
      )
      .eq('order_number', normalizedOrderNum);

    if (authorizedVia === 'user' && session.userId) {
      orderQuery = orderQuery.eq('user_id', session.userId);
    } else if (authorizedVia === 'guest_cookie' && tokenOrderId) {
      orderQuery = orderQuery.eq('id', tokenOrderId);
    }

    const { data: orderRow, error: orderError } = await orderQuery.maybeSingle();
    if (orderError) {
      console.error('[GET /api/checkout/order-confirmation error]:', orderError.message);
      return { status: 500, body: { error: 'Unable to load order confirmation.' } };
    }

    if (!orderRow) {
      return { status: 404, body: { error: 'Order confirmation not found.' } };
    }

    const { data: itemRows, error: itemsError } = await adminClient
      .from('order_items')
      .select('id, product_id, product_name, product_price, quantity, weight')
      .eq('order_id', orderRow.id)
      .order('created_at', { ascending: true });

    if (itemsError) {
      console.error('[GET /api/checkout/order-confirmation items error]:', itemsError.message);
      return { status: 500, body: { error: 'Unable to load order items.' } };
    }

    const items: CreatedOrderItemSummary[] = (itemRows || []).map((row) => ({
      id: String(row.id),
      productId: row.product_id != null ? String(row.product_id) : null,
      productName: String(row.product_name),
      productPrice: roundCurrency(Number(row.product_price ?? 0)),
      quantity: Math.floor(Number(row.quantity ?? 0)),
      weight: row.weight != null ? String(row.weight) : null,
    }));

    const receipt: OrderReceiptDetail = {
      id: String(orderRow.id),
      orderNumber: String(orderRow.order_number),
      status: String(orderRow.status),
      paymentMethod: String(orderRow.payment_method),
      paymentStatus: String(orderRow.payment_status),
      subtotal: roundCurrency(Number(orderRow.subtotal ?? 0)),
      shippingCost: roundCurrency(Number(orderRow.shipping_cost ?? 0)),
      discountAmount: roundCurrency(Number(orderRow.discount_amount ?? 0)),
      couponCode: orderRow.coupon_code != null ? String(orderRow.coupon_code) : null,
      totalAmount: roundCurrency(Number(orderRow.total_amount ?? 0)),
      createdAt: String(orderRow.created_at),
      items,
      customerName: String(orderRow.customer_name || ''),
      customerEmail: String(orderRow.customer_email || ''),
      shippingAddress: String(orderRow.shipping_address || ''),
      shippingCity: String(orderRow.shipping_city || ''),
      shippingState: String(orderRow.shipping_state || ''),
      shippingZipCode: String(orderRow.shipping_zip_code || ''),
      notes: orderRow.notes != null ? String(orderRow.notes) : null,
    };

    return { status: 200, body: { order: receipt } };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unable to load order confirmation.';
    console.error('[GET /api/checkout/order-confirmation error]:', message);
    return { status: 500, body: { error: 'Unable to load order confirmation.' } };
  }
}
