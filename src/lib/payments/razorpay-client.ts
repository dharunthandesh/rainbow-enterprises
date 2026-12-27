import crypto from 'node:crypto';

export type RazorpayPaymentStatus =
  | 'created'
  | 'authorized'
  | 'captured'
  | 'refunded'
  | 'failed';

export type RazorpayRefundStatus = 'pending' | 'processed' | 'failed';

export interface RazorpayOrderEntity {
  id: string;
  entity?: string;
  amount: number;
  amount_paid?: number;
  amount_due?: number;
  currency: string;
  receipt?: string | null;
  status: string;
  notes?: Record<string, string> | unknown[] | null;
  created_at?: number;
}

export interface RazorpayPaymentEntity {
  id: string;
  entity?: string;
  amount: number;
  currency: string;
  status: RazorpayPaymentStatus | string;
  order_id: string | null;
  method?: string | null;
  captured?: boolean;
  error_code?: string | null;
  error_description?: string | null;
  notes?: Record<string, string> | unknown[] | null;
  created_at?: number;
}

export interface RazorpayRefundEntity {
  id: string;
  entity?: string;
  amount: number;
  currency: string;
  payment_id: string;
  status: RazorpayRefundStatus | string;
  receipt?: string | null;
  notes?: Record<string, string> | unknown[] | null;
  created_at?: number;
}

export interface RazorpayCollectionResponse<T> {
  entity?: string;
  count?: number;
  items: T[];
}

export type RazorpayErrorKind =
  | 'network'
  | 'timeout'
  | 'rate_limited'
  | 'gateway_server'
  | 'gateway_client_rejected'
  | 'invalid_response';

export class RazorpayApiError extends Error {
  readonly kind: RazorpayErrorKind;
  readonly httpStatus: number | null;
  readonly gatewayCode: string | null;
  readonly gatewayDescription: string | null;
  readonly isDefinitiveRejection: boolean;

  constructor(params: {
    message: string;
    kind: RazorpayErrorKind;
    httpStatus?: number | null;
    gatewayCode?: string | null;
    gatewayDescription?: string | null;
  }) {
    super(params.message);
    this.name = 'RazorpayApiError';
    this.kind = params.kind;
    this.httpStatus = params.httpStatus ?? null;
    this.gatewayCode = params.gatewayCode ?? null;
    this.gatewayDescription = params.gatewayDescription ?? null;
    this.isDefinitiveRejection = params.kind === 'gateway_client_rejected';
  }
}

export interface RazorpayCredentials {
  keyId: string;
  keySecret: string;
}

export interface RazorpayClient {
  readonly keyId: string;
  createOrder(input: {
    amountPaise: number;
    currency?: 'INR';
    receipt: string;
    notes?: Record<string, string>;
  }): Promise<RazorpayOrderEntity>;
  fetchOrderById(razorpayOrderId: string): Promise<RazorpayOrderEntity>;
  fetchOrdersByReceipt(receipt: string): Promise<RazorpayOrderEntity[]>;
  fetchOrderPayments(razorpayOrderId: string): Promise<RazorpayPaymentEntity[]>;
  fetchPayment(razorpayPaymentId: string): Promise<RazorpayPaymentEntity>;
  createRefund(
    razorpayPaymentId: string,
    input: {
      amountPaise: number;
      speed?: 'normal' | 'optimum';
      receipt?: string;
      notes?: Record<string, string>;
      idempotencyKey?: string;
    }
  ): Promise<RazorpayRefundEntity>;
  fetchPaymentRefunds(razorpayPaymentId: string): Promise<RazorpayRefundEntity[]>;
  fetchRefund(razorpayRefundId: string): Promise<RazorpayRefundEntity>;
}

const DEFAULT_RAZORPAY_BASE_URL = 'https://api.razorpay.com/v1';
const DEFAULT_TIMEOUT_MS = 15_000;
const RAZORPAY_ORDER_ID_REGEX = /^order_[A-Za-z0-9]{6,64}$/;
const RAZORPAY_PAYMENT_ID_REGEX = /^pay_[A-Za-z0-9]{6,64}$/;
const RAZORPAY_REFUND_ID_REGEX = /^rfnd_[A-Za-z0-9]{6,64}$/;

function assertServerOnly(label: string) {
  if (typeof window !== 'undefined') {
    throw new Error(`SECURITY VIOLATION: ${label} cannot be accessed in browser code.`);
  }
}

function isPlaceholderCredential(value: string): boolean {
  const lower = value.toLowerCase();
  return (
    lower.includes('your_') ||
    lower.includes('replace_with') ||
    lower.includes('placeholder') ||
    lower === 'changeme'
  );
}

export function isRazorpayTestKeyId(keyId: string): boolean {
  return /^rzp_test_[A-Za-z0-9]{4,}$/i.test(keyId.trim());
}

export function isRazorpayLiveKeyId(keyId: string): boolean {
  return /^rzp_live_[A-Za-z0-9]{4,}$/i.test(keyId.trim());
}

function isValidRazorpayKeyIdFormat(keyId: string): boolean {
  return isRazorpayTestKeyId(keyId) || isRazorpayLiveKeyId(keyId);
}

function isConfirmedNonLocalProductionUrl(rawSiteUrl: string | undefined): boolean {
  if (!rawSiteUrl) return false;
  try {
    const parsed = new URL(rawSiteUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && !host.endsWith('.local');
  } catch {
    return false;
  }
}

/**
 * Returns true when running in live production checkout.
 * Vercel Production (VERCEL_ENV === 'production') is ALWAYS treated as live production
 * and cannot be downgraded via custom flags. Vercel Preview / local dev / explicit
 * staging deployments allow Test-mode keys (rzp_test_*).
 */
export function isLiveProductionEnvironment(
  env: Record<string, string | undefined> = process.env
): boolean {
  const vercelEnv = (env.VERCEL_ENV || env.NEXT_PUBLIC_VERCEL_ENV || '').trim().toLowerCase();
  if (vercelEnv === 'production') {
    return true;
  }

  const paymentEnv = (env.PAYMENT_ENVIRONMENT || '').trim().toLowerCase();
  if (paymentEnv === 'production') {
    return true;
  }

  if (vercelEnv === 'preview' || vercelEnv === 'development' || paymentEnv === 'staging') {
    return false;
  }

  return (
    (env.NODE_ENV || '').trim().toLowerCase() === 'production' &&
    isConfirmedNonLocalProductionUrl(env.NEXT_PUBLIC_SITE_URL)
  );
}

/**
 * Runtime gate controlling whether new online checkout payments may be initiated.
 * Fails closed unless explicitly set to 'true'.
 */
export function isOnlinePaymentsEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return (env.ONLINE_PAYMENTS_ENABLED || '').trim().toLowerCase() === 'true';
}

export function hasRazorpayCredentialsConfigured(
  env: Record<string, string | undefined> = process.env
): boolean {
  if (typeof window !== 'undefined') return false;
  const keyId = (env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = (env.RAZORPAY_KEY_SECRET || '').trim();
  if (
    keyId.length < 8 ||
    keySecret.length < 12 ||
    isPlaceholderCredential(keyId) ||
    isPlaceholderCredential(keySecret) ||
    !isValidRazorpayKeyIdFormat(keyId)
  ) {
    return false;
  }
  if (isLiveProductionEnvironment(env) && !isRazorpayLiveKeyId(keyId)) {
    return false;
  }
  return true;
}

export function getRazorpayCredentials(
  env: Record<string, string | undefined> = process.env
): RazorpayCredentials {
  assertServerOnly('Razorpay credentials');
  const keyId = (env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = (env.RAZORPAY_KEY_SECRET || '').trim();
  if (!keyId || !keySecret || isPlaceholderCredential(keyId) || isPlaceholderCredential(keySecret)) {
    throw new Error(
      'RAZORPAY_CREDENTIALS_MISSING: Razorpay API credentials are not configured on the server.'
    );
  }
  if (keyId.length < 8 || keySecret.length < 12 || !isValidRazorpayKeyIdFormat(keyId)) {
    throw new Error('RAZORPAY_CREDENTIALS_MISSING: Razorpay API credentials are malformed.');
  }
  if (isLiveProductionEnvironment(env) && !isRazorpayLiveKeyId(keyId)) {
    throw new Error(
      'RAZORPAY_TEST_CREDENTIALS_BLOCKED_IN_PRODUCTION: Test-mode or non-live Razorpay credentials are prohibited in live production checkout.'
    );
  }
  return { keyId, keySecret };
}

export function hasRazorpayWebhookSecretConfigured(
  env: Record<string, string | undefined> = process.env
): boolean {
  if (typeof window !== 'undefined') return false;
  const secret = (env.RAZORPAY_WEBHOOK_SECRET || '').trim();
  return secret.length >= 16 && !isPlaceholderCredential(secret);
}

export function getRazorpayWebhookSecret(
  env: Record<string, string | undefined> = process.env
): string {
  assertServerOnly('RAZORPAY_WEBHOOK_SECRET');
  const secret = (env.RAZORPAY_WEBHOOK_SECRET || '').trim();
  if (!secret || secret.length < 16 || isPlaceholderCredential(secret)) {
    throw new Error(
      'RAZORPAY_WEBHOOK_SECRET_MISSING: Razorpay webhook secret is not configured on the server.'
    );
  }
  return secret;
}

export function constantTimeHexEqual(a: string, b: string): boolean {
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

export function sha256HexRawBody(rawBody: string | Buffer): string {
  return crypto.createHash('sha256').update(rawBody).digest('hex');
}

/**
 * Verifies Razorpay Checkout handler HMAC-SHA256 signature:
 * HMAC_SHA256(key_secret, `${razorpay_order_id}|${razorpay_payment_id}`).
 */
export function verifyRazorpayCheckoutSignature(params: {
  razorpayOrderId: string;
  razorpayPaymentId: string;
  razorpaySignature: string;
  keySecret: string;
}): boolean {
  if (
    !RAZORPAY_ORDER_ID_REGEX.test(params.razorpayOrderId) ||
    !RAZORPAY_PAYMENT_ID_REGEX.test(params.razorpayPaymentId) ||
    typeof params.razorpaySignature !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(params.razorpaySignature.trim()) ||
    !params.keySecret
  ) {
    return false;
  }

  const expectedHex = crypto
    .createHmac('sha256', params.keySecret)
    .update(`${params.razorpayOrderId}|${params.razorpayPaymentId}`)
    .digest('hex');

  return constantTimeHexEqual(expectedHex, params.razorpaySignature.trim());
}

/**
 * Verifies Razorpay webhook X-Razorpay-Signature against exact unparsed raw request body.
 */
export function verifyRazorpayWebhookSignature(params: {
  rawBody: string | Buffer;
  signatureHeader: string | null | undefined;
  webhookSecret: string;
}): boolean {
  if (
    !params.webhookSecret ||
    !params.signatureHeader ||
    !/^[0-9a-f]{64}$/i.test(params.signatureHeader.trim())
  ) {
    return false;
  }
  const hasContent =
    typeof params.rawBody === 'string'
      ? params.rawBody.length > 0
      : Buffer.isBuffer(params.rawBody) && params.rawBody.length > 0;
  if (!hasContent) {
    return false;
  }

  const expectedHex = crypto
    .createHmac('sha256', params.webhookSecret)
    .update(params.rawBody)
    .digest('hex');

  return constantTimeHexEqual(expectedHex, params.signatureHeader.trim());
}

export function isValidRazorpayOrderId(value: unknown): value is string {
  return typeof value === 'string' && RAZORPAY_ORDER_ID_REGEX.test(value);
}

export function isValidRazorpayPaymentId(value: unknown): value is string {
  return typeof value === 'string' && RAZORPAY_PAYMENT_ID_REGEX.test(value);
}

export function isValidRazorpayRefundId(value: unknown): value is string {
  return typeof value === 'string' && RAZORPAY_REFUND_ID_REGEX.test(value);
}

export function normalizeRazorpayNotes(
  notes: unknown
): Record<string, string> {
  if (!notes || typeof notes !== 'object' || Array.isArray(notes)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(notes as Record<string, unknown>)) {
    if (typeof val === 'string') {
      out[key] = val;
    } else if (typeof val === 'number' || typeof val === 'boolean') {
      out[key] = String(val);
    }
  }
  return out;
}

export function createRazorpayClient(config: {
  keyId: string;
  keySecret: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  baseUrl?: string;
  env?: Record<string, string | undefined>;
}): RazorpayClient {
  assertServerOnly('createRazorpayClient');
  const keyId = config.keyId.trim();
  const keySecret = config.keySecret.trim();
  if (!keyId || !keySecret || !isValidRazorpayKeyIdFormat(keyId)) {
    throw new Error('RAZORPAY_CREDENTIALS_MISSING: Valid Razorpay Key ID and Key Secret are required.');
  }
  if (isLiveProductionEnvironment(config.env ?? process.env) && !isRazorpayLiveKeyId(keyId)) {
    throw new Error(
      'RAZORPAY_TEST_CREDENTIALS_BLOCKED_IN_PRODUCTION: Test-mode or non-live Razorpay credentials are prohibited in live production checkout.'
    );
  }

  const fetchFn = config.fetchImpl ?? fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const baseUrl = (config.baseUrl || DEFAULT_RAZORPAY_BASE_URL).replace(/\/+$/, '');
  const authHeader = `Basic ${Buffer.from(`${keyId}:${keySecret}`, 'utf8').toString('base64')}`;

  async function requestJson<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
    extraHeaders?: Record<string, string>
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetchFn(`${baseUrl}${path}`, {
        method,
        headers: {
          Authorization: authHeader,
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(extraHeaders ?? {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        cache: 'no-store',
        signal: controller.signal,
      });

      const rawText = await res.text();
      let parsed: unknown = null;
      if (rawText) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          if (res.ok) {
            throw new RazorpayApiError({
              message: `Razorpay returned non-JSON success response (${res.status}).`,
              kind: 'invalid_response',
              httpStatus: res.status,
            });
          }
        }
      }

      if (!res.ok) {
        const errPayload =
          parsed && typeof parsed === 'object' && 'error' in parsed
            ? ((parsed as { error?: Record<string, unknown> }).error ?? {})
            : {};
        const gatewayCode =
          typeof errPayload.code === 'string' ? errPayload.code : `HTTP_${res.status}`;
        const gatewayDescription =
          typeof errPayload.description === 'string'
            ? errPayload.description
            : `Razorpay gateway returned HTTP ${res.status}.`;

        if (res.status === 429) {
          throw new RazorpayApiError({
            message: gatewayDescription,
            kind: 'rate_limited',
            httpStatus: res.status,
            gatewayCode,
            gatewayDescription,
          });
        }

        if (res.status >= 500) {
          throw new RazorpayApiError({
            message: gatewayDescription,
            kind: 'gateway_server',
            httpStatus: res.status,
            gatewayCode,
            gatewayDescription,
          });
        }

        if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404 || res.status === 422) {
          throw new RazorpayApiError({
            message: gatewayDescription,
            kind: 'gateway_client_rejected',
            httpStatus: res.status,
            gatewayCode,
            gatewayDescription,
          });
        }

        throw new RazorpayApiError({
          message: gatewayDescription,
          kind: 'invalid_response',
          httpStatus: res.status,
          gatewayCode,
          gatewayDescription,
        });
      }

      if (!parsed || typeof parsed !== 'object') {
        throw new RazorpayApiError({
          message: 'Razorpay returned an empty or malformed JSON response.',
          kind: 'invalid_response',
          httpStatus: res.status,
        });
      }

      return parsed as T;
    } catch (error) {
      if (error instanceof RazorpayApiError) {
        throw error;
      }
      if (
        error instanceof Error &&
        (error.name === 'AbortError' || error.message.toLowerCase().includes('timeout'))
      ) {
        throw new RazorpayApiError({
          message: `Razorpay API request timed out after ${timeoutMs}ms.`,
          kind: 'timeout',
        });
      }
      throw new RazorpayApiError({
        message: error instanceof Error ? error.message : 'Razorpay network failure.',
        kind: 'network',
      });
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    keyId,

    async createOrder(input) {
      if (!Number.isInteger(input.amountPaise) || input.amountPaise < 100) {
        throw new RazorpayApiError({
          message: 'Order amount in paise must be an integer >= 100.',
          kind: 'gateway_client_rejected',
          httpStatus: 400,
          gatewayCode: 'INVALID_AMOUNT_PAISE',
        });
      }
      const entity = await requestJson<RazorpayOrderEntity>('POST', '/orders', {
        amount: input.amountPaise,
        currency: input.currency || 'INR',
        receipt: input.receipt,
        ...(input.notes ? { notes: input.notes } : {}),
      });
      if (!isValidRazorpayOrderId(entity.id)) {
        throw new RazorpayApiError({
          message: 'Razorpay order response missing valid order ID.',
          kind: 'invalid_response',
        });
      }
      return entity;
    },

    async fetchOrderById(razorpayOrderId) {
      if (!isValidRazorpayOrderId(razorpayOrderId)) {
        throw new RazorpayApiError({
          message: 'Invalid Razorpay order ID.',
          kind: 'gateway_client_rejected',
          httpStatus: 400,
        });
      }
      return requestJson<RazorpayOrderEntity>('GET', `/orders/${encodeURIComponent(razorpayOrderId)}`);
    },

    async fetchOrdersByReceipt(receipt) {
      const clean = receipt.trim();
      if (!clean) {
        throw new RazorpayApiError({
          message: 'Receipt is required.',
          kind: 'gateway_client_rejected',
          httpStatus: 400,
        });
      }
      const col = await requestJson<RazorpayCollectionResponse<RazorpayOrderEntity>>(
        'GET',
        `/orders?receipt=${encodeURIComponent(clean)}`
      );
      return Array.isArray(col.items) ? col.items : [];
    },

    async fetchOrderPayments(razorpayOrderId) {
      if (!isValidRazorpayOrderId(razorpayOrderId)) {
        throw new RazorpayApiError({
          message: 'Invalid Razorpay order ID.',
          kind: 'gateway_client_rejected',
          httpStatus: 400,
        });
      }
      const col = await requestJson<RazorpayCollectionResponse<RazorpayPaymentEntity>>(
        'GET',
        `/orders/${encodeURIComponent(razorpayOrderId)}/payments`
      );
      return Array.isArray(col.items) ? col.items : [];
    },

    async fetchPayment(razorpayPaymentId) {
      if (!isValidRazorpayPaymentId(razorpayPaymentId)) {
        throw new RazorpayApiError({
          message: 'Invalid Razorpay payment ID.',
          kind: 'gateway_client_rejected',
          httpStatus: 400,
        });
      }
      const payment = await requestJson<RazorpayPaymentEntity>(
        'GET',
        `/payments/${encodeURIComponent(razorpayPaymentId)}`
      );
      if (!isValidRazorpayPaymentId(payment.id)) {
        throw new RazorpayApiError({
          message: 'Razorpay payment response missing valid payment ID.',
          kind: 'invalid_response',
        });
      }
      return payment;
    },

    async createRefund(razorpayPaymentId, input) {
      if (!isValidRazorpayPaymentId(razorpayPaymentId)) {
        throw new RazorpayApiError({
          message: 'Invalid Razorpay payment ID.',
          kind: 'gateway_client_rejected',
          httpStatus: 400,
        });
      }
      if (!Number.isInteger(input.amountPaise) || input.amountPaise <= 0) {
        throw new RazorpayApiError({
          message: 'Refund amount in paise must be a positive integer.',
          kind: 'gateway_client_rejected',
          httpStatus: 400,
        });
      }
      const extraHeaders: Record<string, string> = {};
      if (input.idempotencyKey !== undefined) {
        const cleanIdem = input.idempotencyKey.trim();
        if (!/^[A-Za-z0-9_-]{10,128}$/.test(cleanIdem)) {
          throw new RazorpayApiError({
            message: 'Refund X-Refund-Idempotency key must be 10-128 characters (A-Z, a-z, 0-9, _, -).',
            kind: 'gateway_client_rejected',
            httpStatus: 400,
          });
        }
        extraHeaders['X-Refund-Idempotency'] = cleanIdem;
      }
      const refund = await requestJson<RazorpayRefundEntity>(
        'POST',
        `/payments/${encodeURIComponent(razorpayPaymentId)}/refund`,
        {
          amount: input.amountPaise,
          speed: input.speed || 'normal',
          ...(input.receipt ? { receipt: input.receipt } : {}),
          ...(input.notes ? { notes: input.notes } : {}),
        },
        extraHeaders
      );
      if (!isValidRazorpayRefundId(refund.id)) {
        throw new RazorpayApiError({
          message: 'Razorpay refund response missing valid refund ID.',
          kind: 'invalid_response',
        });
      }
      return refund;
    },

    async fetchPaymentRefunds(razorpayPaymentId) {
      if (!isValidRazorpayPaymentId(razorpayPaymentId)) {
        throw new RazorpayApiError({
          message: 'Invalid Razorpay payment ID.',
          kind: 'gateway_client_rejected',
          httpStatus: 400,
        });
      }
      const col = await requestJson<RazorpayCollectionResponse<RazorpayRefundEntity>>(
        'GET',
        `/payments/${encodeURIComponent(razorpayPaymentId)}/refunds`
      );
      return Array.isArray(col.items) ? col.items : [];
    },

    async fetchRefund(razorpayRefundId) {
      if (!isValidRazorpayRefundId(razorpayRefundId)) {
        throw new RazorpayApiError({
          message: 'Invalid Razorpay refund ID.',
          kind: 'gateway_client_rejected',
          httpStatus: 400,
        });
      }
      const refund = await requestJson<RazorpayRefundEntity>(
        'GET',
        `/refunds/${encodeURIComponent(razorpayRefundId)}`
      );
      if (!isValidRazorpayRefundId(refund.id)) {
        throw new RazorpayApiError({
          message: 'Razorpay refund response missing valid refund ID.',
          kind: 'invalid_response',
        });
      }
      return refund;
    },
  };
}
