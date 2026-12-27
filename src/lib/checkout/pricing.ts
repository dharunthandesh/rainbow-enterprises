import type { SupabaseClient } from '@supabase/supabase-js';
import type { AdminRouteResponsePayload } from '@/lib/admin/products';

export const FREE_DELIVERY_THRESHOLD = 500;
export const STANDARD_SHIPPING_FEE = 50;
export const MAX_ITEM_QUANTITY_PER_SKU = 100;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CheckoutLineInput {
  productId: string;
  quantity: number;
}

export interface ValidatedCheckoutItem {
  productId: string;
  name: string;
  slug: string;
  weight: string;
  imageUrl: string;
  unitPrice: number;
  quantity: number;
  lineTotal: number;
  availableStock: number;
  isActive: boolean;
}

export type CheckoutItemErrorCode =
  | 'PRODUCT_NOT_FOUND'
  | 'PRODUCT_INACTIVE'
  | 'OUT_OF_STOCK'
  | 'INSUFFICIENT_STOCK';

export interface CheckoutItemError {
  code: CheckoutItemErrorCode;
  productId: string;
  productName?: string;
  requestedQuantity: number;
  availableStock?: number;
  message: string;
}

export interface CheckoutValidationResult {
  valid: boolean;
  items: ValidatedCheckoutItem[];
  itemErrors: CheckoutItemError[];
  subtotal: number;
  shippingCost: number;
  freeDeliveryEligible: boolean;
  freeDeliveryThreshold: number;
  amountForFreeDelivery: number;
  couponDiscount: number;
  appliedCouponCode: string | null;
  couponError: string | null;
  total: number;
}

export class CheckoutValidationError extends Error {
  public statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'CheckoutValidationError';
    this.statusCode = statusCode;
  }
}

export function roundCurrency(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function isValidSkuUuid(value: string): boolean {
  return UUID_REGEX.test(value.trim());
}

/**
 * Computes delivery charge: ₹0 when subtotal >= ₹500 (or subtotal === 0), else ₹50.
 */
export function calculateShippingCost(subtotal: number): number {
  if (!Number.isFinite(subtotal) || subtotal <= 0) {
    return 0;
  }
  return subtotal >= FREE_DELIVERY_THRESHOLD ? 0 : STANDARD_SHIPPING_FEE;
}

/**
 * Validates and normalizes the client checkout payload.
 * Intentionally ignores any client-submitted prices, discounts, shipping costs, or totals.
 */
export function validateCheckoutRequestPayload(rawInput: unknown):
  | { ok: true; items: CheckoutLineInput[]; couponCode: string | null }
  | { ok: false; error: string } {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return { ok: false, error: 'Invalid checkout request payload.' };
  }

  const input = rawInput as Record<string, unknown>;
  if (!Array.isArray(input.items) || input.items.length === 0) {
    return { ok: false, error: 'Your cart must contain at least one item.' };
  }

  if (input.items.length > 50) {
    return { ok: false, error: 'Cart exceeds maximum allowed line items per order.' };
  }

  let couponCode: string | null = null;
  if (input.couponCode !== undefined && input.couponCode !== null) {
    if (typeof input.couponCode !== 'string') {
      return { ok: false, error: 'Invalid coupon code format.' };
    }
    const normalized = input.couponCode.trim().toUpperCase();
    if (normalized.length > 32) {
      return { ok: false, error: 'Coupon code must be 32 characters or fewer.' };
    }
    couponCode = normalized || null;
  }

  const mergedQuantities = new Map<string, number>();

  for (const rawItem of input.items) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      return { ok: false, error: 'Each cart item must be an object with productId and quantity.' };
    }
    const entry = rawItem as Record<string, unknown>;
    if (typeof entry.productId !== 'string' || !isValidSkuUuid(entry.productId)) {
      return { ok: false, error: 'Each cart item must reference a valid product SKU UUID.' };
    }

    const qty = Number(entry.quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > MAX_ITEM_QUANTITY_PER_SKU) {
      return {
        ok: false,
        error: `Quantity must be a whole number between 1 and ${MAX_ITEM_QUANTITY_PER_SKU}.`,
      };
    }

    const productId = entry.productId.trim();
    const nextQty = (mergedQuantities.get(productId) || 0) + qty;
    if (nextQty > MAX_ITEM_QUANTITY_PER_SKU) {
      return {
        ok: false,
        error: `Combined quantity for a single SKU cannot exceed ${MAX_ITEM_QUANTITY_PER_SKU}.`,
      };
    }
    mergedQuantities.set(productId, nextQty);
  }

  const items: CheckoutLineInput[] = Array.from(mergedQuantities.entries()).map(
    ([productId, quantity]) => ({ productId, quantity })
  );

  return { ok: true, items, couponCode };
}

export interface CouponRecordLike {
  code: string;
  discount_type: 'percentage' | 'flat';
  discount_value: number | string;
  min_order_amount: number | string;
  max_discount_amount: number | string | null;
  is_active: boolean;
  usage_limit: number | null;
  times_used: number;
  starts_at: string | null;
  expires_at: string | null;
}

/**
 * Evaluates a coupon row from public.coupons against a server-calculated product subtotal.
 * Never mutates coupon usage counters.
 */
export function evaluateCouponAgainstSubtotal(
  coupon: CouponRecordLike | null,
  requestedCode: string,
  subtotal: number,
  now: Date = new Date()
): { valid: boolean; appliedCode: string | null; discountAmount: number; error: string | null } {
  const normalizedCode = requestedCode.trim().toUpperCase();

  if (!coupon) {
    return {
      valid: false,
      appliedCode: null,
      discountAmount: 0,
      error: `Invalid coupon code "${normalizedCode}".`,
    };
  }

  if (!coupon.is_active) {
    return {
      valid: false,
      appliedCode: null,
      discountAmount: 0,
      error: `Coupon "${coupon.code}" is currently inactive.`,
    };
  }

  if (coupon.starts_at) {
    const startsMs = new Date(coupon.starts_at).getTime();
    if (Number.isFinite(startsMs) && startsMs > now.getTime()) {
      return {
        valid: false,
        appliedCode: null,
        discountAmount: 0,
        error: `Coupon "${coupon.code}" is not active yet.`,
      };
    }
  }

  if (coupon.expires_at) {
    const expiresMs = new Date(coupon.expires_at).getTime();
    if (Number.isFinite(expiresMs) && expiresMs <= now.getTime()) {
      return {
        valid: false,
        appliedCode: null,
        discountAmount: 0,
        error: `Coupon "${coupon.code}" has expired.`,
      };
    }
  }

  if (coupon.usage_limit != null && Number(coupon.times_used ?? 0) >= Number(coupon.usage_limit)) {
    return {
      valid: false,
      appliedCode: null,
      discountAmount: 0,
      error: `Coupon "${coupon.code}" has reached its usage limit.`,
    };
  }

  const minOrderAmount = Number(coupon.min_order_amount ?? 0);
  if (subtotal <= 0 || subtotal < minOrderAmount) {
    return {
      valid: false,
      appliedCode: null,
      discountAmount: 0,
      error: `Minimum order amount of ₹${minOrderAmount} is required for coupon "${coupon.code}".`,
    };
  }

  const discountValue = Number(coupon.discount_value);
  if (!Number.isFinite(discountValue) || discountValue <= 0) {
    return {
      valid: false,
      appliedCode: null,
      discountAmount: 0,
      error: `Coupon "${coupon.code}" has an invalid discount configuration.`,
    };
  }

  let rawDiscount =
    coupon.discount_type === 'percentage'
      ? roundCurrency((subtotal * discountValue) / 100)
      : roundCurrency(discountValue);

  if (coupon.max_discount_amount != null) {
    const maxCap = Number(coupon.max_discount_amount);
    if (Number.isFinite(maxCap) && maxCap > 0) {
      rawDiscount = Math.min(rawDiscount, roundCurrency(maxCap));
    }
  }

  const boundedDiscount = roundCurrency(Math.max(0, Math.min(rawDiscount, subtotal)));

  return {
    valid: true,
    appliedCode: coupon.code,
    discountAmount: boundedDiscount,
    error: null,
  };
}

/**
 * Fetches live product SKUs & optional coupon from Supabase and computes
 * an authoritative pricing breakdown without modifying inventory or coupon usage.
 */
export async function validateCheckoutWithClient(
  adminClient: SupabaseClient,
  lines: CheckoutLineInput[],
  couponCode: string | null,
  now: Date = new Date()
): Promise<CheckoutValidationResult> {
  const skuIds = lines.map((line) => line.productId);

  const [productsRes, couponRes] = await Promise.all([
    adminClient
      .from('products')
      .select('id, name, slug, weight, price, stock, is_active, image_url')
      .in('id', skuIds),
    couponCode
      ? adminClient
          .from('coupons')
          .select(
            'code, discount_type, discount_value, min_order_amount, max_discount_amount, is_active, usage_limit, times_used, starts_at, expires_at'
          )
          .eq('code', couponCode)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ]);

  if (productsRes.error) {
    throw new CheckoutValidationError(
      `Failed to validate product catalog: ${productsRes.error.message}`,
      500
    );
  }
  if (couponRes.error) {
    throw new CheckoutValidationError(
      `Failed to validate coupon: ${couponRes.error.message}`,
      500
    );
  }

  const productMap = new Map<string, Record<string, unknown>>(
    (productsRes.data || []).map((row) => [String(row.id), row as Record<string, unknown>])
  );

  const validatedItems: ValidatedCheckoutItem[] = [];
  const itemErrors: CheckoutItemError[] = [];

  for (const line of lines) {
    const row = productMap.get(line.productId);
    if (!row) {
      itemErrors.push({
        code: 'PRODUCT_NOT_FOUND',
        productId: line.productId,
        requestedQuantity: line.quantity,
        message: 'One or more products in your cart could not be found in the catalog.',
      });
      continue;
    }

    const name = String(row.name || 'Product');
    const weight = String(row.weight || '');
    const packLabel = weight ? `${name} (${weight})` : name;
    const isActive = row.is_active !== false;
    const availableStock = Math.max(0, Math.floor(Number(row.stock ?? 0)));
    const unitPrice = roundCurrency(Number(row.price ?? 0));

    if (!isActive) {
      itemErrors.push({
        code: 'PRODUCT_INACTIVE',
        productId: line.productId,
        productName: name,
        requestedQuantity: line.quantity,
        availableStock: 0,
        message: `${packLabel} is currently unavailable.`,
      });
      continue;
    }

    if (availableStock <= 0) {
      itemErrors.push({
        code: 'OUT_OF_STOCK',
        productId: line.productId,
        productName: name,
        requestedQuantity: line.quantity,
        availableStock: 0,
        message: `${packLabel} is currently out of stock.`,
      });
      continue;
    }

    if (line.quantity > availableStock) {
      itemErrors.push({
        code: 'INSUFFICIENT_STOCK',
        productId: line.productId,
        productName: name,
        requestedQuantity: line.quantity,
        availableStock,
        message: `Only ${availableStock} unit(s) of ${packLabel} available in stock.`,
      });
      continue;
    }

    validatedItems.push({
      productId: line.productId,
      name,
      slug: String(row.slug || ''),
      weight,
      imageUrl: row.image_url != null ? String(row.image_url) : '',
      unitPrice,
      quantity: line.quantity,
      lineTotal: roundCurrency(unitPrice * line.quantity),
      availableStock,
      isActive: true,
    });
  }

  const subtotal = roundCurrency(
    validatedItems.reduce((sum, item) => sum + item.lineTotal, 0)
  );
  const shippingCost = calculateShippingCost(subtotal);
  const freeDeliveryEligible = subtotal >= FREE_DELIVERY_THRESHOLD;
  const amountForFreeDelivery =
    subtotal >= FREE_DELIVERY_THRESHOLD ? 0 : roundCurrency(FREE_DELIVERY_THRESHOLD - subtotal);

  let couponDiscount = 0;
  let appliedCouponCode: string | null = null;
  let couponError: string | null = null;

  if (couponCode) {
    const couponEval = evaluateCouponAgainstSubtotal(
      (couponRes.data as CouponRecordLike | null) ?? null,
      couponCode,
      subtotal,
      now
    );
    couponDiscount = couponEval.discountAmount;
    appliedCouponCode = couponEval.appliedCode;
    couponError = couponEval.error;
  }

  const total = roundCurrency(Math.max(0, subtotal + shippingCost - couponDiscount));

  return {
    valid: itemErrors.length === 0 && couponError === null,
    items: validatedItems,
    itemErrors,
    subtotal,
    shippingCost,
    freeDeliveryEligible,
    freeDeliveryThreshold: FREE_DELIVERY_THRESHOLD,
    amountForFreeDelivery,
    couponDiscount,
    appliedCouponCode,
    couponError,
    total,
  };
}

export interface CheckoutValidateRouteDeps {
  getAdminClient: () => SupabaseClient;
  now?: Date;
}

/**
 * Validates payload structure first, then instantiates admin client to evaluate pricing/stock/coupon.
 */
export async function handleCheckoutValidatePost(
  rawBody: unknown,
  deps: CheckoutValidateRouteDeps
): Promise<AdminRouteResponsePayload> {
  try {
    const parsed = validateCheckoutRequestPayload(rawBody);
    if (!parsed.ok) {
      return { status: 400, body: { error: parsed.error } };
    }

    const adminClient = deps.getAdminClient();
    const result = await validateCheckoutWithClient(
      adminClient,
      parsed.items,
      parsed.couponCode,
      deps.now
    );

    return { status: 200, body: result as unknown as Record<string, unknown> };
  } catch (err) {
    const status = err instanceof CheckoutValidationError ? err.statusCode : 500;
    const message =
      err instanceof Error ? err.message : 'Unable to validate checkout pricing.';
    console.error('[POST /api/checkout/validate error]:', message);
    return { status, body: { error: message } };
  }
}
