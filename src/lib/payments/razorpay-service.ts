import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AdminRouteResponsePayload } from '@/lib/admin/products';
import { isValidSkuUuid, roundCurrency, validateCheckoutRequestPayload, type CheckoutLineInput } from '@/lib/checkout/pricing';
import {
  COD_DISABLED_MESSAGE,
  COD_ORDERS_ENABLED,
  MAX_ORDER_NUMBER_RETRIES,
  ONLINE_PAYMENT_UNAVAILABLE_MESSAGE,
  createOrderConfirmationToken,
  deriveCallerIdentityTag,
  deriveOrderUuidFromHmac,
  generateCollisionResistantOrderNumber,
  getCheckoutRetrySecret,
  validateCheckoutOrigin,
  verifySignedGuestCookieValue,
  type CreatedOrderConfirmationSummary,
  type CreatedOrderItemSummary,
  type CreateOrderCustomerInput,
} from '@/lib/checkout/orders';
import {
  RazorpayApiError,
  constantTimeHexEqual,
  getRazorpayCredentials,
  hasRazorpayCredentialsConfigured,
  isLiveProductionEnvironment,
  isOnlinePaymentsEnabled,
  isRazorpayLiveKeyId,
  isValidRazorpayOrderId,
  isValidRazorpayPaymentId,
  verifyRazorpayCheckoutSignature,
  type RazorpayClient,
  type RazorpayOrderEntity,
} from '@/lib/payments/razorpay-client';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const INDIAN_MOBILE_REGEX = /^[6-9]\d{9}$/;
const PIN_CODE_REGEX = /^\d{6}$/;

export interface RazorpayInitParsedPayload {
  requestId: string;
  paymentMethod: 'razorpay';
  customer: CreateOrderCustomerInput;
  items: CheckoutLineInput[];
  couponCode: string | null;
  notes: string | null;
}

export interface RazorpayVerifyParsedPayload {
  razorpayOrderId: string;
  razorpayPaymentId: string;
  razorpaySignature: string;
  orderNumber: string | null;
}

export interface RazorpayCheckoutInitResult extends AdminRouteResponsePayload {
  setConfirmationCookieValue?: string;
}

export interface RazorpayVerifyResult extends AdminRouteResponsePayload {
  setConfirmationCookieValue?: string;
}

export function deriveGuestSessionBindingHash(guestSessionId: string): string {
  return crypto.createHash('sha256').update(guestSessionId).digest('hex');
}

export function validateRazorpayCreateOrderPayload(
  rawInput: unknown,
  options?: { requireOnlineEnabled?: boolean; env?: Record<string, string | undefined> }
): { ok: true; data: RazorpayInitParsedPayload } | { ok: false; error: string } {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return { ok: false, error: 'Invalid checkout submission payload.' };
  }

  const input = rawInput as Record<string, unknown>;

  if (typeof input.requestId !== 'string' || !isValidSkuUuid(input.requestId)) {
    return { ok: false, error: 'A valid checkout requestId UUID is required.' };
  }

  const rawMethod =
    typeof input.paymentMethod === 'string' ? input.paymentMethod.trim().toLowerCase() : '';
  if (rawMethod === 'cod' || (!COD_ORDERS_ENABLED && rawMethod === '')) {
    return { ok: false, error: COD_DISABLED_MESSAGE };
  }
  if (rawMethod !== 'razorpay') {
    return {
      ok: false,
      error: 'Unsupported payment method. Rainbow Enterprises accepts Razorpay online payments only.',
    };
  }
  if (options?.requireOnlineEnabled && !isOnlinePaymentsEnabled(options.env)) {
    return { ok: false, error: ONLINE_PAYMENT_UNAVAILABLE_MESSAGE };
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
      paymentMethod: 'razorpay',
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

export function validateRazorpayVerifyPayload(
  rawInput: unknown
): { ok: true; data: RazorpayVerifyParsedPayload } | { ok: false; error: string } {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return { ok: false, error: 'Invalid payment verification payload.' };
  }

  const input = rawInput as Record<string, unknown>;
  const razorpayOrderId =
    typeof input.razorpay_order_id === 'string' ? input.razorpay_order_id.trim() : '';
  const razorpayPaymentId =
    typeof input.razorpay_payment_id === 'string' ? input.razorpay_payment_id.trim() : '';
  const razorpaySignature =
    typeof input.razorpay_signature === 'string' ? input.razorpay_signature.trim() : '';

  if (!isValidRazorpayOrderId(razorpayOrderId)) {
    return { ok: false, error: 'A valid razorpay_order_id is required.' };
  }
  if (!isValidRazorpayPaymentId(razorpayPaymentId)) {
    return { ok: false, error: 'A valid razorpay_payment_id is required.' };
  }
  if (!/^[0-9a-f]{64}$/i.test(razorpaySignature)) {
    return { ok: false, error: 'A valid razorpay_signature is required.' };
  }

  let orderNumber: string | null = null;
  if (typeof input.orderNumber === 'string' && input.orderNumber.trim()) {
    const clean = input.orderNumber.trim();
    if (clean.length > 40) {
      return { ok: false, error: 'Invalid orderNumber parameter.' };
    }
    orderNumber = clean;
  }

  return {
    ok: true,
    data: {
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature: razorpaySignature.toLowerCase(),
      orderNumber,
    },
  };
}

function normalizeRpcOrderSummary(rpcPayload: Record<string, unknown>): {
  deduplicated: boolean;
  alreadyPaid: boolean;
  order: CreatedOrderConfirmationSummary;
  amountPaise: number;
  currency: string;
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

  const totalAmount = roundCurrency(Number(rawOrder.total_amount ?? 0));
  const rawAmountPaise = Number(rawOrder.amount_paise ?? Math.round(totalAmount * 100));

  return {
    deduplicated: Boolean(rpcPayload.deduplicated),
    alreadyPaid: Boolean(rpcPayload.alreadyPaid),
    amountPaise: Number.isSafeInteger(rawAmountPaise) ? rawAmountPaise : Math.round(totalAmount * 100),
    currency: String(rawOrder.currency || 'INR'),
    order: {
      id: String(rawOrder.id || ''),
      orderNumber: String(rawOrder.order_number || ''),
      status: String(rawOrder.status || 'New'),
      paymentMethod: String(rawOrder.payment_method || 'razorpay'),
      paymentStatus: String(rawOrder.payment_status || 'pending'),
      subtotal: roundCurrency(Number(rawOrder.subtotal ?? 0)),
      shippingCost: roundCurrency(Number(rawOrder.shipping_cost ?? 0)),
      discountAmount: roundCurrency(Number(rawOrder.discount_amount ?? 0)),
      couponCode: rawOrder.coupon_code != null ? String(rawOrder.coupon_code) : null,
      totalAmount,
      createdAt: String(rawOrder.created_at || new Date().toISOString()),
      items,
    },
  };
}

function mapRazorpayLifecycleRpcError(message: string): AdminRouteResponsePayload | null {
  const mapping: Array<{ prefix: string; status: number; code?: string }> = [
    { prefix: 'CHECKOUT_VALIDATION:', status: 400, code: 'CHECKOUT_VALIDATION' },
    { prefix: 'CHECKOUT_AUTH_REQUIRED:', status: 401, code: 'GUEST_SESSION_REQUIRED' },
    { prefix: 'COUPON_INVALID:', status: 400, code: 'COUPON_INVALID' },
    { prefix: 'PRODUCT_NOT_FOUND:', status: 409, code: 'PRODUCT_NOT_FOUND' },
    { prefix: 'PRODUCT_INACTIVE:', status: 409, code: 'PRODUCT_INACTIVE' },
    { prefix: 'INSUFFICIENT_STOCK:', status: 409, code: 'INSUFFICIENT_STOCK' },
    { prefix: 'CHECKOUT_CONFLICT:', status: 409, code: 'CHECKOUT_CONFLICT' },
    { prefix: 'ORDER_FORBIDDEN:', status: 403, code: 'ORDER_FORBIDDEN' },
    { prefix: 'ORDER_RESERVATION_CLOSED:', status: 409, code: 'ORDER_RESERVATION_CLOSED' },
    { prefix: 'ORDER_RESERVATION_EXPIRED:', status: 409, code: 'ORDER_RESERVATION_EXPIRED' },
    { prefix: 'LEASE_CONFLICT:', status: 409, code: 'LEASE_CONFLICT' },
    { prefix: 'LEASE_EXPIRED:', status: 409, code: 'LEASE_EXPIRED' },
    { prefix: 'PAYMENT_SECURITY:', status: 400, code: 'PAYMENT_SECURITY' },
    { prefix: 'PAYMENT_AMOUNT_MISMATCH:', status: 409, code: 'PAYMENT_AMOUNT_MISMATCH' },
    { prefix: 'PAYMENT_CURRENCY_MISMATCH:', status: 409, code: 'PAYMENT_CURRENCY_MISMATCH' },
    { prefix: 'PAYMENT_MISMATCH:', status: 409, code: 'PAYMENT_MISMATCH' },
    { prefix: 'PAYMENT_VALIDATION:', status: 400, code: 'PAYMENT_VALIDATION' },
  ];

  for (const entry of mapping) {
    if (message.startsWith(entry.prefix)) {
      return {
        status: entry.status,
        body: {
          code: entry.code,
          error: message.slice(entry.prefix.length).trim(),
        },
      };
    }
  }

  return null;
}

export interface RazorpayInitDeps {
  getAdminClient: () => SupabaseClient;
  getAuthenticatedUserId: () => Promise<string | null>;
  getRazorpayClient: () => RazorpayClient;
  rawGuestCookie?: string | null;
  originHeader?: string | null;
  hostHeader?: string | null;
  secFetchSiteHeader?: string | null;
  siteUrlEnv?: string;
  isProduction?: boolean;
  env?: Record<string, string | undefined>;
  secretOverride?: string;
  generateOrderNumber?: () => string;
  now?: Date;
  reservationTtlSeconds?: number;
  leaseTtlSeconds?: number;
}

/**
 * Initiates or safely resumes a server-verified Razorpay checkout order:
 * 1. Fails closed BEFORE any DB write if ONLINE_PAYMENTS_ENABLED !== 'true' or Razorpay keys are unset.
 * 2. Validates CSRF, caller session/guest cookie, shipping fields, SKUs, quantities & coupon.
 * 3. Reserves stock & creates idempotent pending order via create_pending_razorpay_order_atomic.
 * 4. Acquires leased gateway attempt via claim_razorpay_order_lease_atomic.
 * 5. Calls POST /v1/orders ONLY for CREATE_AT_GATEWAY; reconciles ambiguous attempts via GET /v1/orders?receipt=...
 */
export async function handleRazorpayOrderInitPost(
  rawBody: unknown,
  deps: RazorpayInitDeps
): Promise<RazorpayCheckoutInitResult> {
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

    const rawMethod =
      rawBody &&
      typeof rawBody === 'object' &&
      !Array.isArray(rawBody) &&
      typeof (rawBody as Record<string, unknown>).paymentMethod === 'string'
        ? String((rawBody as Record<string, unknown>).paymentMethod).trim().toLowerCase()
        : '';

    if (!COD_ORDERS_ENABLED && rawMethod === 'cod') {
      return {
        status: 503,
        body: { code: 'COD_DISABLED_ONLINE_ONLY', error: COD_DISABLED_MESSAGE },
      };
    }

    const runtimeEnv = deps.env ?? process.env;
    if (!isOnlinePaymentsEnabled(runtimeEnv)) {
      return {
        status: 503,
        body: {
          code: 'ONLINE_PAYMENT_UNAVAILABLE',
          error: ONLINE_PAYMENT_UNAVAILABLE_MESSAGE,
        },
      };
    }

    if (!COD_ORDERS_ENABLED && rawMethod === '') {
      return {
        status: 400,
        body: {
          code: 'INVALID_PAYMENT_METHOD',
          error: 'Unsupported payment method. Rainbow Enterprises accepts Razorpay online payments only.',
        },
      };
    }

    let razorpayClient: RazorpayClient;
    try {
      razorpayClient = deps.getRazorpayClient();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      const isTestBlocked = msg.includes('RAZORPAY_TEST_CREDENTIALS_BLOCKED_IN_PRODUCTION');
      return {
        status: 503,
        body: {
          code: isTestBlocked
            ? 'RAZORPAY_TEST_CREDENTIALS_BLOCKED_IN_PRODUCTION'
            : 'RAZORPAY_CREDENTIALS_MISSING',
          error: isTestBlocked
            ? 'Test-mode Razorpay credentials cannot be used in live production checkout.'
            : 'Online payment gateway credentials are not yet configured.',
        },
      };
    }

    if (isLiveProductionEnvironment(runtimeEnv) && !isRazorpayLiveKeyId(razorpayClient.keyId)) {
      return {
        status: 503,
        body: {
          code: 'RAZORPAY_TEST_CREDENTIALS_BLOCKED_IN_PRODUCTION',
          error: 'Test-mode Razorpay credentials cannot be used in live production checkout.',
        },
      };
    }

    const parsed = validateRazorpayCreateOrderPayload(rawBody);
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
    let guestSessionHash: string | null = null;
    let derivedOrderId: string;

    if (userId) {
      derivedOrderId = deriveOrderUuidFromHmac(secret, `auth:${userId}:${parsed.data.requestId}`);
    } else {
      const nowSeconds = Math.floor((deps.now || new Date()).getTime() / 1000);
      guestSessionId = verifySignedGuestCookieValue(deps.rawGuestCookie, secret, nowSeconds);
      if (!guestSessionId) {
        return {
          status: 401,
          body: {
            code: 'GUEST_SESSION_REQUIRED',
            error:
              'Your guest checkout session is missing or expired. Please refresh checkout or contact store support if a previous payment was attempted.',
          },
        };
      }
      guestSessionHash = deriveGuestSessionBindingHash(guestSessionId);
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
              'Your verified checkout identity changed while an unresolved order attempt was pending. Restore your original session or contact store support.',
          },
        };
      }
    }

    const adminClient = deps.getAdminClient();
    const orderNumGen =
      deps.generateOrderNumber || (() => generateCollisionResistantOrderNumber(deps.now));
    const rpcItems = parsed.data.items.map((item) => ({
      product_id: item.productId,
      quantity: item.quantity,
    }));
    const reservationTtl = deps.reservationTtlSeconds ?? 900;

    let createdSummary: ReturnType<typeof normalizeRpcOrderSummary> | null = null;
    for (let attempt = 0; attempt < MAX_ORDER_NUMBER_RETRIES; attempt++) {
      const candidateOrderNumber = orderNumGen();
      const { data, error } = await adminClient.rpc('create_pending_razorpay_order_atomic', {
        p_order_id: derivedOrderId,
        p_order_number: candidateOrderNumber,
        p_user_id: userId,
        p_guest_session_hash: guestSessionHash,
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
        p_reservation_ttl_seconds: reservationTtl,
      });

      if (!error && data && typeof data === 'object') {
        createdSummary = normalizeRpcOrderSummary(data as Record<string, unknown>);
        break;
      }

      const errMsg = error?.message || '';
      if (errMsg.startsWith('ORDER_NUMBER_CONFLICT:')) {
        continue;
      }

      const mapped = mapRazorpayLifecycleRpcError(errMsg);
      if (mapped) {
        return mapped;
      }
      console.error('[create_pending_razorpay_order_atomic error]:', errMsg);
      return {
        status: 500,
        body: { error: 'Unable to initialize your order right now. Your cart has been preserved.' },
      };
    }

    if (!createdSummary) {
      return {
        status: 503,
        body: { error: 'Could not allocate a unique order number. Please retry.' },
      };
    }

    if (createdSummary.alreadyPaid) {
      const confirmToken = createOrderConfirmationToken(
        {
          orderId: createdSummary.order.id,
          orderNumber: createdSummary.order.orderNumber,
          userId,
          guestSessionId: userId ? null : guestSessionId,
        },
        secret
      );
      return {
        status: 200,
        body: {
          alreadyPaid: true,
          deduplicated: true,
          order: createdSummary.order,
        },
        setConfirmationCookieValue: userId ? undefined : confirmToken,
      };
    }

    // Claim or reconcile Razorpay gateway creation lease
    const { data: leaseRaw, error: leaseErr } = await adminClient.rpc(
      'claim_razorpay_order_lease_atomic',
      {
        p_order_id: createdSummary.order.id,
        p_user_id: userId,
        p_guest_session_hash: guestSessionHash,
        p_lease_ttl_seconds: deps.leaseTtlSeconds ?? 25,
      }
    );

    if (leaseErr || !leaseRaw || typeof leaseRaw !== 'object') {
      const mapped = mapRazorpayLifecycleRpcError(leaseErr?.message || '');
      if (mapped) return mapped;
      console.error('[claim_razorpay_order_lease_atomic error]:', leaseErr?.message);
      return {
        status: 500,
        body: { error: 'Unable to initialize payment gateway session. Please retry.' },
      };
    }

    const lease = leaseRaw as Record<string, unknown>;
    const action = String(lease.action || '');

    if (action === 'ALREADY_PAID') {
      const confirmToken = createOrderConfirmationToken(
        {
          orderId: createdSummary.order.id,
          orderNumber: createdSummary.order.orderNumber,
          userId,
          guestSessionId: userId ? null : guestSessionId,
        },
        secret
      );
      return {
        status: 200,
        body: {
          alreadyPaid: true,
          deduplicated: true,
          order: createdSummary.order,
        },
        setConfirmationCookieValue: userId ? undefined : confirmToken,
      };
    }

    if (action === 'REUSE_CREATED') {
      return {
        status: 200,
        body: {
          deduplicated: true,
          alreadyPaid: false,
          order: createdSummary.order,
          razorpay: {
            keyId: razorpayClient.keyId,
            orderId: String(lease.razorpayOrderId || ''),
            amountPaise: Number(lease.amountPaise ?? createdSummary.amountPaise),
            currency: String(lease.currency || 'INR'),
            receipt: String(lease.receipt || createdSummary.order.orderNumber),
            reservationExpiresAt: lease.reservationExpiresAt ?? null,
          },
        },
      };
    }

    if (action === 'IN_FLIGHT') {
      return {
        status: 409,
        body: {
          code: 'GATEWAY_ATTEMPT_IN_PROGRESS',
          retryAfterSeconds: Number(lease.retryAfterSeconds ?? 5),
          error: 'Payment gateway initialization is already in progress. Please retry in a moment.',
        },
      };
    }

    if (action === 'RECONCILE_COOLDOWN') {
      return {
        status: 409,
        body: {
          code: 'GATEWAY_RECONCILE_COOLDOWN',
          retryAfterSeconds: Number(lease.retryAfterSeconds ?? 15),
          error:
            'Reconciliation cooldown active for an unresolved payment attempt. Please wait before retrying.',
        },
      };
    }

    const attemptId = String(lease.attemptId || '');
    const fencingToken = Number(lease.fencingToken ?? 0);
    const leaseToken = String(lease.leaseToken || '');
    const receipt = String(lease.receipt || createdSummary.order.orderNumber);
    const expectedPaise = Number(lease.amountPaise ?? createdSummary.amountPaise);

    if (action === 'RECONCILE_AT_GATEWAY') {
      return await reconcileGatewayOrderLease({
        adminClient,
        razorpayClient,
        orderSummary: createdSummary.order,
        attemptId,
        fencingToken,
        leaseToken,
        receipt,
        expectedPaise,
      });
    }

    if (action === 'CREATE_AT_GATEWAY') {
      let gwOrder: RazorpayOrderEntity;
      try {
        gwOrder = await razorpayClient.createOrder({
          amountPaise: expectedPaise,
          currency: 'INR',
          receipt,
          notes: {
            internal_order_id: createdSummary.order.id,
            order_number: createdSummary.order.orderNumber,
          },
        });
      } catch (err) {
        const apiErr = err instanceof RazorpayApiError ? err : null;
        const outcome = apiErr?.isDefinitiveRejection ? 'failed_terminal' : 'ambiguous';
        await adminClient.rpc('complete_razorpay_order_lease_atomic', {
          p_order_id: createdSummary.order.id,
          p_attempt_id: attemptId,
          p_fencing_token: fencingToken,
          p_lease_token: leaseToken,
          p_outcome: outcome,
          p_error_code: apiErr?.gatewayCode ?? apiErr?.kind ?? 'GATEWAY_ERROR',
          p_error_description: apiErr?.message ?? 'Razorpay order creation failed.',
        });

        return {
          status: outcome === 'failed_terminal' ? 502 : 503,
          body: {
            code: outcome === 'failed_terminal' ? 'GATEWAY_ORDER_REJECTED' : 'GATEWAY_ORDER_AMBIGUOUS',
            error:
              outcome === 'failed_terminal'
                ? 'Payment gateway rejected checkout initialization. Your cart has been preserved.'
                : 'Payment gateway response was interrupted. Please wait a moment and retry safely without placing a duplicate order.',
          },
        };
      }

      if (gwOrder.currency !== 'INR' || !Number.isInteger(gwOrder.amount) || gwOrder.amount !== expectedPaise) {
        await adminClient.rpc('complete_razorpay_order_lease_atomic', {
          p_order_id: createdSummary.order.id,
          p_attempt_id: attemptId,
          p_fencing_token: fencingToken,
          p_lease_token: leaseToken,
          p_outcome: 'ambiguous',
          p_error_code: 'GATEWAY_AMOUNT_MISMATCH',
          p_error_description: 'Gateway returned mismatched amount or currency.',
          p_gateway_response: gwOrder,
        });
        return {
          status: 502,
          body: {
            code: 'GATEWAY_ORDER_MISMATCH',
            error: 'Gateway returned mismatched payment order parameters.',
          },
        };
      }

      const { error: completeErr } = await adminClient.rpc('complete_razorpay_order_lease_atomic', {
        p_order_id: createdSummary.order.id,
        p_attempt_id: attemptId,
        p_fencing_token: fencingToken,
        p_lease_token: leaseToken,
        p_outcome: 'created',
        p_razorpay_order_id: gwOrder.id,
        p_amount_paise: gwOrder.amount,
        p_currency: gwOrder.currency,
        p_gateway_response: gwOrder,
      });

      if (completeErr) {
        console.error('[complete_razorpay_order_lease_atomic created error]:', completeErr.message);
        return {
          status: 503,
          body: {
            code: 'GATEWAY_PERSISTENCE_AMBIGUOUS',
            error: 'Payment session state could not be confirmed. Please retry shortly.',
          },
        };
      }

      return {
        status: createdSummary.deduplicated ? 200 : 201,
        body: {
          deduplicated: createdSummary.deduplicated,
          alreadyPaid: false,
          order: createdSummary.order,
          razorpay: {
            keyId: razorpayClient.keyId,
            orderId: gwOrder.id,
            amountPaise: gwOrder.amount,
            currency: gwOrder.currency,
            receipt,
          },
        },
      };
    }

    return {
      status: 500,
      body: { error: 'Unexpected payment gateway lease state.' },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to initialize Razorpay order.';
    console.error('[POST /api/checkout/razorpay/create-order error]:', msg);
    return {
      status: 500,
      body: { error: 'Unable to initialize checkout payment right now. Your cart has been preserved.' },
    };
  }
}

async function reconcileGatewayOrderLease(params: {
  adminClient: SupabaseClient;
  razorpayClient: RazorpayClient;
  orderSummary: CreatedOrderConfirmationSummary;
  attemptId: string;
  fencingToken: number;
  leaseToken: string;
  receipt: string;
  expectedPaise: number;
}): Promise<RazorpayCheckoutInitResult> {
  let ordersForReceipt: RazorpayOrderEntity[];
  try {
    ordersForReceipt = await params.razorpayClient.fetchOrdersByReceipt(params.receipt);
  } catch (err) {
    const apiErr = err instanceof RazorpayApiError ? err : null;
    await params.adminClient.rpc('complete_razorpay_order_lease_atomic', {
      p_order_id: params.orderSummary.id,
      p_attempt_id: params.attemptId,
      p_fencing_token: params.fencingToken,
      p_lease_token: params.leaseToken,
      p_outcome: 'ambiguous',
      p_error_code: apiErr?.gatewayCode ?? apiErr?.kind ?? 'RECONCILE_FETCH_FAILED',
      p_error_description: apiErr?.message ?? 'Failed to reconcile Razorpay order by receipt.',
    });
    return {
      status: 503,
      body: {
        code: 'GATEWAY_ORDER_AMBIGUOUS',
        error: 'Unable to confirm prior payment initialization with Razorpay. Please retry shortly.',
      },
    };
  }

  const matched = ordersForReceipt.find(
    (o) =>
      isValidRazorpayOrderId(o.id) &&
      (o.receipt ?? '').trim() === params.receipt &&
      o.currency === 'INR' &&
      Number.isInteger(o.amount) &&
      o.amount === params.expectedPaise
  );

  if (matched) {
    const { error: completeErr } = await params.adminClient.rpc(
      'complete_razorpay_order_lease_atomic',
      {
        p_order_id: params.orderSummary.id,
        p_attempt_id: params.attemptId,
        p_fencing_token: params.fencingToken,
        p_lease_token: params.leaseToken,
        p_outcome: 'created',
        p_razorpay_order_id: matched.id,
        p_amount_paise: matched.amount,
        p_currency: matched.currency,
        p_gateway_response: matched,
      }
    );

    if (completeErr) {
      return {
        status: 503,
        body: {
          code: 'GATEWAY_PERSISTENCE_AMBIGUOUS',
          error: 'Reconciled payment session could not be saved cleanly. Please retry.',
        },
      };
    }

    return {
      status: 200,
      body: {
        deduplicated: true,
        alreadyPaid: false,
        order: params.orderSummary,
        razorpay: {
          keyId: params.razorpayClient.keyId,
          orderId: matched.id,
          amountPaise: matched.amount,
          currency: matched.currency,
          receipt: params.receipt,
        },
      },
    };
  }

  if (ordersForReceipt.length === 0) {
    await params.adminClient.rpc('complete_razorpay_order_lease_atomic', {
      p_order_id: params.orderSummary.id,
      p_attempt_id: params.attemptId,
      p_fencing_token: params.fencingToken,
      p_lease_token: params.leaseToken,
      p_outcome: 'reconciled_absent',
      p_error_code: 'RECEIPT_ABSENT_AT_GATEWAY',
      p_error_description: 'Receipt lookup returned zero gateway orders; preserving safety guard.',
    });

    return {
      status: 409,
      body: {
        code: 'GATEWAY_RECONCILED_ABSENT',
        retryAfterSeconds: 15,
        error:
          'No confirmed Razorpay order was found for this checkout attempt. To avoid duplicate payment attempts, please retry reconciliation in 15 seconds or contact store support.',
      },
    };
  }

  // Receipt returned mismatched amount/currency entries -> keep ambiguous for inspection
  await params.adminClient.rpc('complete_razorpay_order_lease_atomic', {
    p_order_id: params.orderSummary.id,
    p_attempt_id: params.attemptId,
    p_fencing_token: params.fencingToken,
    p_lease_token: params.leaseToken,
    p_outcome: 'ambiguous',
    p_error_code: 'RECONCILE_MISMATCH',
    p_error_description: 'Gateway receipt lookup returned mismatched order parameters.',
  });

  return {
    status: 502,
    body: {
      code: 'GATEWAY_ORDER_MISMATCH',
      error: 'Reconciled gateway order parameters did not match the server order total.',
    },
  };
}

export interface RazorpayVerifyDeps {
  getAdminClient: () => SupabaseClient;
  getAuthenticatedUserId: () => Promise<string | null>;
  getRazorpayClient: () => RazorpayClient;
  getRazorpayKeySecret?: () => string;
  rawGuestCookie?: string | null;
  originHeader?: string | null;
  hostHeader?: string | null;
  secFetchSiteHeader?: string | null;
  siteUrlEnv?: string;
  isProduction?: boolean;
  env?: Record<string, string | undefined>;
  secretOverride?: string;
  now?: Date;
}

/**
 * Verifies a browser Razorpay callback:
 * 1. Validates CSRF & payload formats.
 * 2. Fails closed if Razorpay API credentials are missing (does NOT skip existing-order settlement just because new payments were turned off).
 * 3. Verifies caller owns the order via auth userId or valid signed HttpOnly guest cookie.
 * 4. Verifies timing-safe checkout HMAC signature using RAZORPAY_KEY_SECRET.
 * 5. Fetches live payment directly from Razorpay GET /v1/payments/:id and checks order_id, amount, currency & status.
 * 6. Calls finalize_razorpay_payment_atomic and never marks paid from browser input alone.
 */
export async function handleRazorpayVerifyPaymentPost(
  rawBody: unknown,
  deps: RazorpayVerifyDeps
): Promise<RazorpayVerifyResult> {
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

    const runtimeEnv = deps.env ?? process.env;
    let razorpayClient: RazorpayClient;
    let keySecret: string;
    try {
      if (deps.getRazorpayKeySecret) {
        keySecret = deps.getRazorpayKeySecret();
      } else {
        if (!hasRazorpayCredentialsConfigured(runtimeEnv)) {
          throw new Error('RAZORPAY_CREDENTIALS_MISSING');
        }
        keySecret = getRazorpayCredentials(runtimeEnv).keySecret;
      }
      razorpayClient = deps.getRazorpayClient();
    } catch {
      return {
        status: 503,
        body: {
          code: 'RAZORPAY_CREDENTIALS_MISSING',
          error: 'Razorpay payment verification credentials are not configured on the server.',
        },
      };
    }

    const parsed = validateRazorpayVerifyPayload(rawBody);
    if (!parsed.ok) {
      return { status: 400, body: { error: parsed.error } };
    }

    const secret = deps.secretOverride || getCheckoutRetrySecret();
    const userId = await deps.getAuthenticatedUserId();
    const nowSeconds = Math.floor((deps.now || new Date()).getTime() / 1000);
    const guestSessionId = userId
      ? null
      : verifySignedGuestCookieValue(deps.rawGuestCookie, secret, nowSeconds);

    if (!userId && !guestSessionId) {
      return {
        status: 401,
        body: {
          code: 'ORDER_AUTH_REQUIRED',
          error: 'Authentication or a valid checkout session is required to verify payment.',
        },
      };
    }

    // Timing-safe HMAC-SHA256 verification BEFORE touching external API
    const sigValid = verifyRazorpayCheckoutSignature({
      razorpayOrderId: parsed.data.razorpayOrderId,
      razorpayPaymentId: parsed.data.razorpayPaymentId,
      razorpaySignature: parsed.data.razorpaySignature,
      keySecret,
    });

    if (!sigValid) {
      return {
        status: 400,
        body: {
          code: 'INVALID_PAYMENT_SIGNATURE',
          error: 'Invalid Razorpay payment signature.',
        },
      };
    }

    const adminClient = deps.getAdminClient();
    const guestSessionHash = guestSessionId ? deriveGuestSessionBindingHash(guestSessionId) : null;

    // Resolve internal order via razorpay_order_attempts or active_razorpay_order_id
    let targetOrderId: string | null = null;
    const { data: attemptRow, error: attemptErr } = await adminClient
      .from('razorpay_order_attempts')
      .select('order_id')
      .eq('razorpay_order_id', parsed.data.razorpayOrderId)
      .maybeSingle();

    if (attemptErr) {
      console.error('[verify attempt lookup error]:', attemptErr.message);
      return { status: 500, body: { error: 'Unable to resolve payment order record.' } };
    }

    if (attemptRow?.order_id) {
      targetOrderId = String(attemptRow.order_id);
    } else {
      const { data: byActiveOrd, error: ordErr } = await adminClient
        .from('orders')
        .select('id')
        .eq('active_razorpay_order_id', parsed.data.razorpayOrderId)
        .maybeSingle();

      if (ordErr) {
        console.error('[verify order lookup error]:', ordErr.message);
        return { status: 500, body: { error: 'Unable to resolve order for verification.' } };
      }
      if (byActiveOrd?.id) {
        targetOrderId = String(byActiveOrd.id);
      }
    }

    if (!targetOrderId) {
      return {
        status: 404,
        body: { code: 'ORDER_NOT_FOUND', error: 'Order was not found for this payment.' },
      };
    }

    const { data: orderRow, error: orderLoadErr } = await adminClient
      .from('orders')
      .select(
        'id, order_number, user_id, guest_session_hash, amount_paise, currency, payment_status, status, subtotal, shipping_cost, discount_amount, coupon_code, total_amount, created_at'
      )
      .eq('id', targetOrderId)
      .maybeSingle();

    if (orderLoadErr) {
      console.error('[verify order detail load error]:', orderLoadErr.message);
      return { status: 500, body: { error: 'Unable to verify order ownership.' } };
    }
    if (!orderRow) {
      return { status: 404, body: { code: 'ORDER_NOT_FOUND', error: 'Order was not found.' } };
    }

    // Strict ownership validation: no cross-user / cross-guest settlement
    const ownerUserId = orderRow.user_id ? String(orderRow.user_id) : null;
    const ownerGuestHash = orderRow.guest_session_hash
      ? String(orderRow.guest_session_hash).toLowerCase()
      : null;

    if (userId) {
      if (ownerUserId !== userId) {
        return { status: 404, body: { code: 'ORDER_NOT_FOUND', error: 'Order was not found.' } };
      }
    } else if (
      ownerUserId !== null ||
      !guestSessionHash ||
      !ownerGuestHash ||
      !constantTimeHexEqual(ownerGuestHash, guestSessionHash)
    ) {
      return { status: 404, body: { code: 'ORDER_NOT_FOUND', error: 'Order was not found.' } };
    }

    if (parsed.data.orderNumber && String(orderRow.order_number) !== parsed.data.orderNumber) {
      return {
        status: 409,
        body: {
          code: 'PAYMENT_ORDER_MISMATCH',
          error: 'Submitted order number does not match the payment order.',
        },
      };
    }

    // Fetch authoritative live payment state from Razorpay API
    let gatewayPayment;
    try {
      gatewayPayment = await razorpayClient.fetchPayment(parsed.data.razorpayPaymentId);
    } catch (err) {
      const apiErr = err instanceof RazorpayApiError ? err : null;
      return {
        status: 503,
        body: {
          code: 'GATEWAY_VERIFICATION_UNAVAILABLE',
          error:
            apiErr?.message ||
            'Unable to confirm payment directly with Razorpay right now. Your order state will sync via webhook.',
        },
      };
    }

    const expectedAmountPaise = Number(orderRow.amount_paise ?? Math.round(Number(orderRow.total_amount) * 100));
    if (
      gatewayPayment.id !== parsed.data.razorpayPaymentId ||
      gatewayPayment.order_id !== parsed.data.razorpayOrderId ||
      gatewayPayment.currency !== 'INR' ||
      !Number.isInteger(gatewayPayment.amount) ||
      gatewayPayment.amount !== expectedAmountPaise
    ) {
      return {
        status: 409,
        body: {
          code: 'PAYMENT_VERIFICATION_MISMATCH',
          error:
            'Gateway payment amount, currency, or order ID did not match the server order record.',
        },
      };
    }

    const rawStatus = String(gatewayPayment.status || '').toLowerCase();
    if (rawStatus !== 'captured' && rawStatus !== 'authorized' && rawStatus !== 'failed') {
      return {
        status: 202,
        body: {
          verified: false,
          paymentStatus: rawStatus,
          code: 'PAYMENT_PENDING_AT_GATEWAY',
          message: 'Payment is still processing at Razorpay. Please wait for confirmation.',
        },
      };
    }

    const { data: finalizeData, error: finalizeErr } = await adminClient.rpc(
      'finalize_razorpay_payment_atomic',
      {
        p_order_id: String(orderRow.id),
        p_receipt: String(orderRow.order_number),
        p_razorpay_order_id: parsed.data.razorpayOrderId,
        p_razorpay_payment_id: parsed.data.razorpayPaymentId,
        p_razorpay_signature: parsed.data.razorpaySignature,
        p_amount_paise: gatewayPayment.amount,
        p_currency: 'INR',
        p_gateway_status: rawStatus,
        p_payment_method: gatewayPayment.method ? String(gatewayPayment.method) : null,
        p_verification_source: 'checkout_verify',
        p_signature_verified: true,
        p_error_code: gatewayPayment.error_code ?? null,
        p_error_description: gatewayPayment.error_description ?? null,
        p_gateway_response: gatewayPayment,
      }
    );

    if (finalizeErr || !finalizeData || typeof finalizeData !== 'object') {
      const mapped = mapRazorpayLifecycleRpcError(finalizeErr?.message || '');
      if (mapped) return mapped;
      console.error('[finalize_razorpay_payment_atomic error]:', finalizeErr?.message);
      return {
        status: 500,
        body: { error: 'Unable to record payment verification result right now.' },
      };
    }

    const finalizeOutcome = String((finalizeData as Record<string, unknown>).outcome || '');

    if (rawStatus === 'failed') {
      return {
        status: 402,
        body: {
          verified: false,
          code: 'PAYMENT_FAILED',
          error:
            gatewayPayment.error_description ||
            'Payment failed at the gateway. Your items remain reserved while checkout is open.',
        },
      };
    }

    if (rawStatus === 'authorized') {
      return {
        status: 202,
        body: {
          verified: false,
          code: 'PAYMENT_AUTHORIZED_AWAITING_CAPTURE',
          message: 'Payment was authorized and is awaiting capture by the gateway.',
        },
      };
    }

    if (
      finalizeOutcome === 'LATE_CAPTURE_INSUFFICIENT_STOCK' ||
      finalizeOutcome === 'CAPTURED_AFTER_EXPLICIT_CANCELLATION'
    ) {
      return {
        status: 409,
        body: {
          verified: true,
          requiresRefundReview: true,
          code: finalizeOutcome,
          orderNumber: String(orderRow.order_number),
          error:
            'Your payment was captured after the reservation expired or the order was cancelled. Our team has logged this for priority automatic refund reconciliation.',
        },
      };
    }

    // Paid cleanly (CAPTURED or ALREADY_CAPTURED): return confirmed order summary & guest receipt cookie
    const { data: itemRows } = await adminClient
      .from('order_items')
      .select('id, product_id, product_name, product_price, quantity, weight')
      .eq('order_id', String(orderRow.id))
      .order('created_at', { ascending: true });

    const { data: refreshedOrder } = await adminClient
      .from('orders')
      .select(
        'id, order_number, status, payment_method, payment_status, subtotal, shipping_cost, discount_amount, coupon_code, total_amount, created_at'
      )
      .eq('id', String(orderRow.id))
      .maybeSingle();

    const finalOrder = (refreshedOrder ?? orderRow) as Record<string, unknown>;
    const summary = normalizeRpcOrderSummary({
      deduplicated: finalizeOutcome === 'ALREADY_CAPTURED',
      order: finalOrder,
      items: itemRows || [],
    });

    const confirmationToken = createOrderConfirmationToken(
      {
        orderId: summary.order.id,
        orderNumber: summary.order.orderNumber,
        userId,
        guestSessionId: userId ? null : guestSessionId,
      },
      secret
    );

    return {
      status: 200,
      body: {
        verified: true,
        deduplicated: finalizeOutcome === 'ALREADY_CAPTURED',
        outcome: finalizeOutcome,
        order: summary.order,
      },
      setConfirmationCookieValue: userId ? undefined : confirmationToken,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Payment verification failed.';
    console.error('[POST /api/checkout/razorpay/verify error]:', msg);
    return {
      status: 500,
      body: { error: 'Unable to verify payment right now.' },
    };
  }
}

export { UUID_REGEX };

export interface RazorpayStatusOrCancelDeps {
  getAdminClient: () => SupabaseClient;
  getAuthenticatedUserId: () => Promise<string | null>;
  getRazorpayClient?: () => RazorpayClient | null;
  rawGuestCookie?: string | null;
  originHeader?: string | null;
  hostHeader?: string | null;
  secFetchSiteHeader?: string | null;
  siteUrlEnv?: string;
  isProduction?: boolean;
  secretOverride?: string;
  now?: Date;
}

export interface RazorpayPaymentStatusResult extends AdminRouteResponsePayload {
  setConfirmationCookieValue?: string;
}

function resolveVerifiedRequestOrderIdentity(
  rawBody: unknown,
  deps: Pick<
    RazorpayStatusOrCancelDeps,
    'rawGuestCookie' | 'secretOverride' | 'now' | 'originHeader' | 'hostHeader' | 'secFetchSiteHeader' | 'siteUrlEnv' | 'isProduction'
  >,
  userId: string | null
):
  | { ok: true; requestId: string; orderId: string; guestSessionId: string | null; guestSessionHash: string | null; secret: string }
  | { ok: false; status: number; body: Record<string, unknown> } {
  const originCheck = validateCheckoutOrigin({
    originHeader: deps.originHeader ?? null,
    hostHeader: deps.hostHeader ?? null,
    secFetchSiteHeader: deps.secFetchSiteHeader ?? null,
    siteUrlEnv: deps.siteUrlEnv,
    isProduction: deps.isProduction,
  });
  if (!originCheck.ok) {
    return { ok: false, status: 403, body: { error: originCheck.error } };
  }

  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return { ok: false, status: 400, body: { error: 'Invalid request payload.' } };
  }

  const requestIdRaw = (rawBody as Record<string, unknown>).requestId;
  if (typeof requestIdRaw !== 'string' || !isValidSkuUuid(requestIdRaw)) {
    return { ok: false, status: 400, body: { error: 'A valid checkout requestId UUID is required.' } };
  }
  const requestId = requestIdRaw.trim().toLowerCase();

  const rawExpectedIdentityTag =
    typeof (rawBody as Record<string, unknown>).expectedIdentityTag === 'string'
      ? String((rawBody as Record<string, unknown>).expectedIdentityTag).trim()
      : null;

  const secret = deps.secretOverride || getCheckoutRetrySecret();
  const nowSeconds = Math.floor((deps.now || new Date()).getTime() / 1000);
  const guestSessionId = userId
    ? null
    : verifySignedGuestCookieValue(deps.rawGuestCookie, secret, nowSeconds);

  if (!userId && !guestSessionId) {
    return {
      ok: false,
      status: 401,
      body: {
        code: 'ORDER_AUTH_REQUIRED',
        error: 'Authentication or a valid checkout session is required.',
      },
    };
  }

  if (rawExpectedIdentityTag) {
    const actualTag = deriveCallerIdentityTag({ secret, userId, guestSessionId });
    if (!actualTag || !constantTimeHexEqual(actualTag, rawExpectedIdentityTag)) {
      return {
        ok: false,
        status: 409,
        body: {
          code: 'IDENTITY_CHANGED_UNRESOLVED_ATTEMPT',
          error: 'Checkout identity changed during an unresolved order attempt.',
        },
      };
    }
  }

  const guestSessionHash = guestSessionId ? deriveGuestSessionBindingHash(guestSessionId) : null;
  const orderId = userId
    ? deriveOrderUuidFromHmac(secret, `auth:${userId}:${requestId}`)
    : deriveOrderUuidFromHmac(secret, `guest:${guestSessionId}:${requestId}`);

  return { ok: true, requestId, orderId, guestSessionId, guestSessionHash, secret };
}

/**
 * Safely checks whether a checkout requestId corresponds to an existing order and reconciles
 * any captured gateway payment before surfacing resume/cancel/expired status.
 */
export async function handleRazorpayPaymentStatusPost(
  rawBody: unknown,
  deps: RazorpayStatusOrCancelDeps
): Promise<RazorpayPaymentStatusResult> {
  try {
    const userId = await deps.getAuthenticatedUserId();
    const identity = resolveVerifiedRequestOrderIdentity(rawBody, deps, userId);
    if (!identity.ok) {
      return { status: identity.status, body: identity.body };
    }

    const adminClient = deps.getAdminClient();
    const { data: orderRow, error: orderErr } = await adminClient
      .from('orders')
      .select(
        'id, order_number, user_id, guest_session_hash, payment_method, payment_status, status, reservation_status, reservation_expires_at, active_razorpay_order_id, gateway_order_state, amount_paise, currency, subtotal, shipping_cost, discount_amount, coupon_code, total_amount, created_at'
      )
      .eq('id', identity.orderId)
      .maybeSingle();

    if (orderErr) {
      console.error('[POST /api/checkout/razorpay/status error]:', orderErr.message);
      return { status: 500, body: { error: 'Unable to check payment status.' } };
    }

    if (!orderRow) {
      return { status: 200, body: { exists: false, state: 'NOT_CREATED' } };
    }

    const ownerUserId = orderRow.user_id ? String(orderRow.user_id) : null;
    const ownerGuestHash = orderRow.guest_session_hash
      ? String(orderRow.guest_session_hash).toLowerCase()
      : null;

    if (userId) {
      if (ownerUserId !== userId) {
        return { status: 404, body: { code: 'ORDER_NOT_FOUND', error: 'Order was not found.' } };
      }
    } else if (
      ownerUserId !== null ||
      !identity.guestSessionHash ||
      !ownerGuestHash ||
      !constantTimeHexEqual(ownerGuestHash, identity.guestSessionHash)
    ) {
      return { status: 404, body: { code: 'ORDER_NOT_FOUND', error: 'Order was not found.' } };
    }

    const loadSummary = async (deduplicated = true) => {
      const { data: itemRows } = await adminClient
        .from('order_items')
        .select('id, product_id, product_name, product_price, quantity, weight')
        .eq('order_id', String(orderRow.id))
        .order('created_at', { ascending: true });
      return normalizeRpcOrderSummary({
        deduplicated,
        alreadyPaid: String(orderRow.payment_status) === 'paid',
        order: orderRow,
        items: itemRows || [],
      });
    };

    const paymentStatus = String(orderRow.payment_status || 'pending');
    const orderStatus = String(orderRow.status || 'New');
    const reservationStatus = String(orderRow.reservation_status || 'none');

    if (paymentStatus === 'paid' || paymentStatus === 'partially_refunded' || paymentStatus === 'refunded') {
      const summary = await loadSummary(true);
      const confirmationToken = createOrderConfirmationToken(
        {
          orderId: summary.order.id,
          orderNumber: summary.order.orderNumber,
          userId,
          guestSessionId: userId ? null : identity.guestSessionId,
        },
        identity.secret
      );
      return {
        status: 200,
        body: {
          exists: true,
          state: 'PAID',
          order: summary.order,
        },
        setConfirmationCookieValue: userId ? undefined : confirmationToken,
      };
    }

    // Before declaring pending or cancelled, check Razorpay payments if an active gateway order exists
    const activeRzpOrderId = orderRow.active_razorpay_order_id
      ? String(orderRow.active_razorpay_order_id)
      : null;
    const rzpClient = deps.getRazorpayClient?.() ?? null;

    if (rzpClient && activeRzpOrderId && isValidRazorpayOrderId(activeRzpOrderId)) {
      try {
        const payments = await rzpClient.fetchOrderPayments(activeRzpOrderId);
        const expectedPaise = Number(
          orderRow.amount_paise ?? Math.round(Number(orderRow.total_amount) * 100)
        );
        const captured = payments.find(
          (p) =>
            isValidRazorpayPaymentId(p.id) &&
            p.status === 'captured' &&
            p.currency === 'INR' &&
            p.order_id === activeRzpOrderId &&
            Number(p.amount) === expectedPaise
        );
        if (captured) {
          const { data: finData, error: finErr } = await adminClient.rpc(
            'finalize_razorpay_payment_atomic',
            {
              p_order_id: String(orderRow.id),
              p_receipt: String(orderRow.order_number),
              p_razorpay_order_id: activeRzpOrderId,
              p_razorpay_payment_id: captured.id,
              p_razorpay_signature: null,
              p_amount_paise: captured.amount,
              p_currency: 'INR',
              p_gateway_status: 'captured',
              p_payment_method: captured.method ? String(captured.method) : null,
              p_verification_source: 'reconcile_poll',
              p_signature_verified: true,
              p_gateway_response: captured,
            }
          );
          if (!finErr && finData && typeof finData === 'object') {
            const outcome = String((finData as Record<string, unknown>).outcome || '');
            if (
              outcome === 'LATE_CAPTURE_INSUFFICIENT_STOCK' ||
              outcome === 'CAPTURED_AFTER_EXPLICIT_CANCELLATION'
            ) {
              return {
                status: 200,
                body: {
                  exists: true,
                  state: 'LATE_CAPTURE_REVIEW',
                  requiresRefundReview: true,
                  code: outcome,
                  orderNumber: String(orderRow.order_number),
                },
              };
            }
            const summary = await loadSummary(true);
            summary.order.paymentStatus = 'paid';
            const confirmationToken = createOrderConfirmationToken(
              {
                orderId: summary.order.id,
                orderNumber: summary.order.orderNumber,
                userId,
                guestSessionId: userId ? null : identity.guestSessionId,
              },
              identity.secret
            );
            return {
              status: 200,
              body: { exists: true, state: 'PAID', order: summary.order },
              setConfirmationCookieValue: userId ? undefined : confirmationToken,
            };
          }
        }

        const authorized = payments.find(
          (p) =>
            isValidRazorpayPaymentId(p.id) &&
            p.status === 'authorized' &&
            p.currency === 'INR' &&
            p.order_id === activeRzpOrderId &&
            Number(p.amount) === expectedPaise
        );
        if (authorized) {
          return {
            status: 200,
            body: {
              exists: true,
              state: 'AUTHORIZED_AWAITING_CAPTURE',
              orderNumber: String(orderRow.order_number),
            },
          };
        }
      } catch {
        // Transient Razorpay lookup error -> return local pending state without cancelling
      }
    }

    if (orderStatus === 'Cancelled' || reservationStatus !== 'active') {
      return {
        status: 200,
        body: {
          exists: true,
          state: reservationStatus === 'expired' ? 'EXPIRED' : 'CANCELLED',
          orderStatus,
          reservationStatus,
          orderNumber: String(orderRow.order_number),
        },
      };
    }

    const nowMs = (deps.now || new Date()).getTime();
    if (
      orderRow.reservation_expires_at &&
      new Date(String(orderRow.reservation_expires_at)).getTime() <= nowMs
    ) {
      return {
        status: 200,
        body: {
          exists: true,
          state: 'EXPIRED',
          orderNumber: String(orderRow.order_number),
          reservationExpiresAt: orderRow.reservation_expires_at,
        },
      };
    }

    const summary = await loadSummary(true);
    return {
      status: 200,
      body: {
        exists: true,
        state:
          String(orderRow.gateway_order_state || '') === 'ambiguous'
            ? 'AMBIGUOUS_GATEWAY'
            : 'PENDING_PAYMENT',
        order: summary.order,
        razorpay:
          rzpClient && activeRzpOrderId
            ? {
                keyId: rzpClient.keyId,
                orderId: activeRzpOrderId,
                amountPaise: summary.amountPaise,
                currency: 'INR',
                receipt: summary.order.orderNumber,
                reservationExpiresAt: orderRow.reservation_expires_at ?? null,
              }
            : null,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to check payment status.';
    console.error('[POST /api/checkout/razorpay/status error]:', msg);
    return { status: 500, body: { error: 'Unable to check payment status right now.' } };
  }
}

export type GatewayCancellationSafetyResult =
  | { ok: true }
  | {
      ok: false;
      status: 409 | 503;
      code:
        | 'ORDER_ALREADY_PAID'
        | 'ORDER_LEASE_ACTIVE'
        | 'PAYMENT_ALREADY_EXISTS_AT_GATEWAY'
        | 'GATEWAY_VERIFICATION_UNAVAILABLE';
      error: string;
    };

/**
 * Shared gateway-aware unpaid cancellation guard used by both customer/guest checkout
 * and admin cancellation paths. Never treats missing credentials or failed/ambiguous
 * gateway lookups as proof that an order is unpaid.
 */
export async function verifyOrderSafeToCancelAtGateway(params: {
  adminClient: SupabaseClient;
  orderId: string;
  orderNumber: string;
  paymentStatus: string;
  activeRazorpayOrderId?: string | null;
  gatewayOrderState?: string | null;
  razorpayClient?: RazorpayClient | null;
  now?: Date;
}): Promise<
  | { ok: true }
  | {
      ok: false;
      status: 409 | 503;
      code:
        | 'ORDER_ALREADY_PAID'
        | 'ORDER_LEASE_ACTIVE'
        | 'PAYMENT_ALREADY_EXISTS_AT_GATEWAY'
        | 'GATEWAY_VERIFICATION_UNAVAILABLE';
      error: string;
    }
> {
  if (params.paymentStatus !== 'pending' && params.paymentStatus !== 'failed') {
    return {
      ok: false,
      status: 409,
      code: 'ORDER_ALREADY_PAID',
      error: 'Paid or partially refunded orders cannot be cancelled via unpaid cancellation.',
    };
  }

  const nowIso = (params.now || new Date()).toISOString();
  const attemptsRes = await params.adminClient
    .from('razorpay_order_attempts')
    .select('id, receipt, razorpay_order_id, status, lease_expires_at')
    .eq('order_id', params.orderId);

  const attemptRows =
    !attemptsRes?.error && Array.isArray(attemptsRes?.data)
      ? (attemptsRes.data as Array<Record<string, unknown>>)
      : [];

  const activeLease = attemptRows.find(
    (a) =>
      (a.status === 'creating' || a.status === 'reconciling') &&
      a.lease_expires_at &&
      String(a.lease_expires_at) > nowIso
  );
  if (activeLease) {
    return {
      ok: false,
      status: 409,
      code: 'ORDER_LEASE_ACTIVE',
      error: 'Payment initialization is currently in flight; please retry cancellation shortly.',
    };
  }

  const knownOrderIds = new Set<string>();
  if (isValidRazorpayOrderId(params.activeRazorpayOrderId)) {
    knownOrderIds.add(params.activeRazorpayOrderId);
  }
  const unresolvedReceipts = new Set<string>();

  for (const row of attemptRows) {
    const rzpOrd = row.razorpay_order_id != null ? String(row.razorpay_order_id) : '';
    const st = String(row.status || '');
    if (isValidRazorpayOrderId(rzpOrd)) {
      knownOrderIds.add(rzpOrd);
    }
    if (
      !isValidRazorpayOrderId(rzpOrd) &&
      (st === 'creating' || st === 'reconciling' || st === 'ambiguous' || st === 'reconciled_absent')
    ) {
      const receipt = row.receipt != null ? String(row.receipt).trim() : '';
      if (receipt) unresolvedReceipts.add(receipt);
    }
  }

  const gwState = String(params.gatewayOrderState || 'unclaimed');
  const requiresGatewayCheck =
    knownOrderIds.size > 0 ||
    unresolvedReceipts.size > 0 ||
    gwState === 'creating' ||
    gwState === 'ambiguous' ||
    gwState === 'created';

  if (!requiresGatewayCheck) {
    return { ok: true };
  }

  if (knownOrderIds.size === 0 && unresolvedReceipts.size === 0 && params.orderNumber.trim()) {
    unresolvedReceipts.add(params.orderNumber.trim());
  }

  if (!params.razorpayClient) {
    return {
      ok: false,
      status: 409,
      code: 'GATEWAY_VERIFICATION_UNAVAILABLE',
      error:
        'Cannot cancel order with gateway payment activity while Razorpay credentials are unavailable. Reconcile status once credentials are configured.',
    };
  }

  try {
    for (const rzpOrderId of knownOrderIds) {
      const payments = await params.razorpayClient.fetchOrderPayments(rzpOrderId);
      const foundPaid = payments.find(
        (p) =>
          isValidRazorpayPaymentId(p.id) &&
          (p.status === 'captured' || p.status === 'authorized') &&
          p.order_id === rzpOrderId
      );
      if (foundPaid) {
        return {
          ok: false,
          status: 409,
          code: 'PAYMENT_ALREADY_EXISTS_AT_GATEWAY',
          error:
            'A captured or authorized payment exists at Razorpay for this order. Reconcile payment status instead of cancelling as unpaid.',
        };
      }
    }

    for (const receipt of unresolvedReceipts) {
      const gwOrders = await params.razorpayClient.fetchOrdersByReceipt(receipt);
      for (const gwOrder of gwOrders) {
        if ((gwOrder.receipt ?? '').trim() !== receipt || !isValidRazorpayOrderId(gwOrder.id)) {
          continue;
        }
        if (knownOrderIds.has(gwOrder.id)) {
          continue;
        }
        const payments = await params.razorpayClient.fetchOrderPayments(gwOrder.id);
        const foundPaid = payments.find(
          (p) =>
            isValidRazorpayPaymentId(p.id) &&
            (p.status === 'captured' || p.status === 'authorized') &&
            p.order_id === gwOrder.id
        );
        if (foundPaid) {
          return {
            ok: false,
            status: 409,
            code: 'PAYMENT_ALREADY_EXISTS_AT_GATEWAY',
            error:
              'A captured or authorized payment was found at Razorpay for this order receipt. Reconcile payment status instead of cancelling as unpaid.',
          };
        }
      }
    }
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'GATEWAY_VERIFICATION_UNAVAILABLE',
      error:
        'Razorpay payment lookup failed or timed out. Missing or ambiguous gateway responses cannot be treated as unpaid; please retry shortly.',
    };
  }

  return { ok: true };
}

/**
 * Explicitly cancels an unpaid pending Razorpay order ONLY when initiated deliberately by the
 * verified owning customer/guest. Refuses cancellation if a capture/authorization exists at Razorpay
 * or if gateway status is ambiguous/unreachable.
 */
export async function handleRazorpayUnpaidCancelPost(
  rawBody: unknown,
  deps: RazorpayStatusOrCancelDeps
): Promise<AdminRouteResponsePayload> {
  try {
    const userId = await deps.getAuthenticatedUserId();
    const identity = resolveVerifiedRequestOrderIdentity(rawBody, deps, userId);
    if (!identity.ok) {
      return { status: identity.status, body: identity.body };
    }

    const adminClient = deps.getAdminClient();
    const { data: orderRow, error: orderErr } = await adminClient
      .from('orders')
      .select('id, order_number, user_id, guest_session_hash, payment_status, status, active_razorpay_order_id, gateway_order_state, amount_paise, total_amount')
      .eq('id', identity.orderId)
      .maybeSingle();

    if (orderErr) {
      console.error('[POST /api/checkout/razorpay/cancel lookup error]:', orderErr.message);
      return { status: 500, body: { error: 'Unable to cancel unpaid order.' } };
    }
    if (!orderRow) {
      return { status: 404, body: { code: 'ORDER_NOT_FOUND', error: 'Order was not found.' } };
    }

    const ownerUserId = orderRow.user_id ? String(orderRow.user_id) : null;
    const ownerGuestHash = orderRow.guest_session_hash
      ? String(orderRow.guest_session_hash).toLowerCase()
      : null;

    if (userId) {
      if (ownerUserId !== userId) {
        return { status: 404, body: { code: 'ORDER_NOT_FOUND', error: 'Order was not found.' } };
      }
    } else if (
      ownerUserId !== null ||
      !identity.guestSessionHash ||
      !ownerGuestHash ||
      !constantTimeHexEqual(ownerGuestHash, identity.guestSessionHash)
    ) {
      return { status: 404, body: { code: 'ORDER_NOT_FOUND', error: 'Order was not found.' } };
    }

    if (String(orderRow.payment_status) !== 'pending') {
      return {
        status: 409,
        body: {
          code: 'ORDER_ALREADY_PAID',
          error: 'Paid orders cannot be cancelled via unpaid checkout cancellation.',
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
      orderId: String(orderRow.id),
      orderNumber: String(orderRow.order_number || ''),
      paymentStatus: String(orderRow.payment_status || 'pending'),
      activeRazorpayOrderId:
        orderRow.active_razorpay_order_id != null ? String(orderRow.active_razorpay_order_id) : null,
      gatewayOrderState:
        orderRow.gateway_order_state != null ? String(orderRow.gateway_order_state) : null,
      razorpayClient: rzpClient,
      now: deps.now,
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

    const { data, error } = await adminClient.rpc('cancel_unpaid_razorpay_order_atomic', {
      p_order_id: identity.orderId,
      p_actor_user_id: userId,
      p_guest_session_hash: identity.guestSessionHash,
      p_is_admin: false,
      p_reason: 'CUSTOMER_CANCELLED_CHECKOUT',
    });

    if (error) {
      const msg = error.message || '';
      if (msg.startsWith('ORDER_ALREADY_PAID:')) {
        return { status: 409, body: { code: 'ORDER_ALREADY_PAID', error: 'Order is already paid.' } };
      }
      if (msg.startsWith('ORDER_LEASE_ACTIVE:')) {
        return {
          status: 409,
          body: {
            code: 'ORDER_LEASE_ACTIVE',
            error: 'Payment initialization is currently in flight; please retry shortly.',
          },
        };
      }
      console.error('[cancel_unpaid_razorpay_order_atomic error]:', msg);
      return { status: 500, body: { error: 'Unable to cancel unpaid order.' } };
    }

    return {
      status: 200,
      body: {
        cancelled: true,
        result: data,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to cancel unpaid order.';
    console.error('[POST /api/checkout/razorpay/cancel error]:', msg);
    return { status: 500, body: { error: 'Unable to cancel unpaid order right now.' } };
  }
}
