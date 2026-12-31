import {
  FREE_DELIVERY_THRESHOLD,
  type CheckoutLineInput,
  type CheckoutValidationResult,
} from '@/lib/checkout/pricing';

export const CHECKOUT_VALIDATE_DEBOUNCE_MS = 350;
export const DEFAULT_RATE_LIMIT_RETRY_SECONDS = 10;
const MAX_RETRY_AFTER_SECONDS = 300;

export type ServerValidationStateStatus =
  | 'idle'
  | 'recalculating'
  | 'verified'
  | 'rate_limited'
  | 'error';

export interface ServerValidationSnapshotState<
  T extends CheckoutValidationResult = CheckoutValidationResult,
> {
  status: ServerValidationStateStatus;
  snapshotKey: string | null;
  result: T | null;
  errorMessage: string | null;
  retryAfterSeconds: number | null;
  retryAvailableAtMs: number | null;
}

export interface AuthoritativePricingSummary {
  isVerified: boolean;
  subtotal: number | null;
  estimatedSubtotal: number;
  shippingCost: number | null;
  freeDeliveryThreshold: number;
  amountForFreeDelivery: number;
  couponDiscount: number | null;
  appliedCouponCode: string | null;
  total: number | null;
}

export function createInitialValidationSnapshotState<
  T extends CheckoutValidationResult = CheckoutValidationResult,
>(): ServerValidationSnapshotState<T> {
  return {
    status: 'idle',
    snapshotKey: null,
    result: null,
    errorMessage: null,
    retryAfterSeconds: null,
    retryAvailableAtMs: null,
  };
}

export function normalizeValidationCouponCode(couponCode: string | null | undefined): string {
  return typeof couponCode === 'string' ? couponCode.trim().toUpperCase() : '';
}

export function buildValidationSnapshotKey(
  items: ReadonlyArray<CheckoutLineInput>,
  couponCode: string | null | undefined
): string {
  return JSON.stringify({
    items: items.map((item) => ({
      productId: item.productId,
      quantity: Math.floor(Number(item.quantity)),
    })),
    couponCode: normalizeValidationCouponCode(couponCode),
  });
}

export function parseRetryAfterSeconds(
  retryAfterHeader: string | null | undefined,
  fallbackSeconds = DEFAULT_RATE_LIMIT_RETRY_SECONDS,
  nowMs = Date.now()
): number {
  const safeFallback = Math.min(
    MAX_RETRY_AFTER_SECONDS,
    Math.max(1, Math.ceil(fallbackSeconds))
  );

  if (!retryAfterHeader) {
    return safeFallback;
  }

  const trimmed = retryAfterHeader.trim();
  if (!trimmed) {
    return safeFallback;
  }

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) {
      return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(1, Math.ceil(parsed)));
    }
  }

  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    const deltaSeconds = Math.ceil((parsedDateMs - nowMs) / 1000);
    return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(1, deltaSeconds));
  }

  return safeFallback;
}

export function getRateLimitRemainingSeconds(
  retryAvailableAtMs: number | null,
  nowMs = Date.now()
): number {
  if (!retryAvailableAtMs || !Number.isFinite(retryAvailableAtMs)) {
    return 0;
  }
  return Math.max(0, Math.ceil((retryAvailableAtMs - nowMs) / 1000));
}

export function shouldAcceptValidationResponse(params: {
  requestSeq: number;
  activeRequestSeq: number;
  requestSnapshotKey: string;
  currentSnapshotKey: string;
  signalAborted?: boolean;
}): boolean {
  if (params.signalAborted) return false;
  if (params.requestSeq !== params.activeRequestSeq) return false;
  if (params.requestSnapshotKey !== params.currentSnapshotKey) return false;
  return true;
}

export function getVerifiedResultForSnapshot<
  T extends CheckoutValidationResult = CheckoutValidationResult,
>(
  state: ServerValidationSnapshotState<T>,
  currentSnapshotKey: string
): T | null {
  if (state.status !== 'verified') return null;
  if (!state.result) return null;
  if (state.snapshotKey !== currentSnapshotKey) return null;
  return state.result;
}

export function canProceedWithValidatedCart<
  T extends CheckoutValidationResult = CheckoutValidationResult,
>(params: {
  hasAvailableItems: boolean;
  hasUnavailableItems: boolean;
  validationState: ServerValidationSnapshotState<T>;
  currentSnapshotKey: string;
}): boolean {
  if (!params.hasAvailableItems || params.hasUnavailableItems) {
    return false;
  }
  const verified = getVerifiedResultForSnapshot(
    params.validationState,
    params.currentSnapshotKey
  );
  if (!verified) {
    return false;
  }
  if (verified.itemErrors.length > 0 || verified.valid === false) {
    return false;
  }
  return true;
}

export function resolvePricingSummary<
  T extends CheckoutValidationResult = CheckoutValidationResult,
>(params: {
  itemsSubtotalEstimate: number;
  activeCouponCode: string | null;
  verifiedResult: T | null;
}): AuthoritativePricingSummary {
  const { itemsSubtotalEstimate, activeCouponCode, verifiedResult } = params;
  if (verifiedResult) {
    return {
      isVerified: true,
      subtotal: verifiedResult.subtotal,
      estimatedSubtotal: verifiedResult.subtotal,
      shippingCost: verifiedResult.shippingCost,
      freeDeliveryThreshold: verifiedResult.freeDeliveryThreshold,
      amountForFreeDelivery: verifiedResult.amountForFreeDelivery,
      couponDiscount: verifiedResult.couponDiscount,
      appliedCouponCode: verifiedResult.appliedCouponCode,
      total: verifiedResult.total,
    };
  }

  return {
    isVerified: false,
    subtotal: null,
    estimatedSubtotal: itemsSubtotalEstimate,
    shippingCost: null,
    freeDeliveryThreshold: FREE_DELIVERY_THRESHOLD,
    amountForFreeDelivery: Math.max(0, FREE_DELIVERY_THRESHOLD - itemsSubtotalEstimate),
    couponDiscount: null,
    appliedCouponCode: activeCouponCode,
    total: null,
  };
}
