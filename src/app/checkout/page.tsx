'use client';

import React, {
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { useRouter } from 'next/navigation';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import * as z from 'zod';
import { useAuth } from '@/store/useAuth';
import {
  CreditCard,
  MapPin,
  ShoppingBag,
  ArrowRight,
  ChevronRight,
  ShieldCheck,
  Sparkles,
  AlertTriangle,
  RefreshCw,
  CheckCircle2,
  XCircle,
  Leaf,
} from 'lucide-react';
import { useCart, isProductAvailable, formatCartSyncNotice } from '@/store/useCart';
import {
  type CheckoutLineInput,
  type CheckoutValidationResult,
} from '@/lib/checkout/pricing';
import {
  buildValidationSnapshotKey,
  canProceedWithValidatedCart,
  createInitialValidationSnapshotState,
  getRateLimitRemainingSeconds,
  getVerifiedResultForSnapshot,
  normalizeValidationCouponCode,
  parseRetryAfterSeconds,
  resolvePricingSummary,
  shouldAcceptValidationResponse,
  type ServerValidationSnapshotState,
} from '@/lib/checkout/validation-state';
import type { CreatedOrderConfirmationSummary } from '@/lib/checkout/orders';
import {
  openRazorpayStandardCheckout,
  type RazorpayFailureCallbackPayload,
  type RazorpayModalOrderPayload,
  type RazorpaySuccessCallbackPayload,
} from '@/lib/payments/razorpay-browser';
import { encodePublicAssetPath } from '@/lib/products';
import { Button } from '@/components/ui/button';

const CHECKOUT_ATTEMPT_STORAGE_KEY = 'rainbow-checkout-attempt';

type CheckoutAttemptStatus = 'idle' | 'submitting' | 'ambiguous';

type PaymentLifecyclePhase =
  | 'idle'
  | 'initializing'
  | 'awaiting_payment'
  | 'verifying'
  | 'checking_status'
  | 'authorized_pending'
  | 'expired'
  | 'late_capture_review';

interface StoredCheckoutAttempt {
  requestId: string;
  fingerprintHash: string;
  identityTag: string;
  status: CheckoutAttemptStatus;
}

interface PendingRazorpaySession {
  requestId: string;
  identityTag: string;
  order: CreatedOrderConfirmationSummary;
  razorpay: RazorpayModalOrderPayload;
  customer: {
    fullName: string;
    email: string;
    phone: string;
  };
}

type ServerValidationResponse = CheckoutValidationResult & {
  guestSessionValid?: boolean;
  callerIdentityId?: string | null;
  onlinePaymentsAvailable?: boolean;
  onlinePaymentsUnavailableReason?: string | null;
  error?: string;
};

function readStoredAttempt(): StoredCheckoutAttempt | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(CHECKOUT_ATTEMPT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredCheckoutAttempt> | null;
    if (
      !parsed ||
      typeof parsed.requestId !== 'string' ||
      parsed.requestId.length < 16 ||
      typeof parsed.fingerprintHash !== 'string' ||
      parsed.fingerprintHash.length < 8 ||
      typeof parsed.identityTag !== 'string' ||
      parsed.identityTag.length < 16 ||
      (parsed.status !== 'idle' &&
        parsed.status !== 'submitting' &&
        parsed.status !== 'ambiguous')
    ) {
      return null;
    }
    return {
      requestId: parsed.requestId,
      fingerprintHash: parsed.fingerprintHash,
      identityTag: parsed.identityTag,
      status: parsed.status,
    };
  } catch {
    return null;
  }
}

function writeStoredAttempt(attempt: StoredCheckoutAttempt | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (!attempt) {
      window.sessionStorage.removeItem(CHECKOUT_ATTEMPT_STORAGE_KEY);
      return;
    }
    window.sessionStorage.setItem(
      CHECKOUT_ATTEMPT_STORAGE_KEY,
      JSON.stringify({
        requestId: attempt.requestId,
        fingerprintHash: attempt.fingerprintHash,
        identityTag: attempt.identityTag,
        status: attempt.status,
      })
    );
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

const CHECKOUT_SUBMIT_LOCK_KEY = 'rainbow-checkout-submit-lock';

function acquireCheckoutSubmitLock(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const raw = window.sessionStorage.getItem(CHECKOUT_SUBMIT_LOCK_KEY);
    if (raw) {
      const ts = Number(raw);
      if (Number.isFinite(ts) && Date.now() - ts < 30_000) {
        return false;
      }
    }
    window.sessionStorage.setItem(CHECKOUT_SUBMIT_LOCK_KEY, String(Date.now()));
    return true;
  } catch {
    return true;
  }
}

function releaseCheckoutSubmitLock(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(CHECKOUT_SUBMIT_LOCK_KEY);
  } catch {
    // Ignore
  }
}

async function computeAttemptFingerprintHash(signature: string): Promise<string> {
  if (typeof window !== 'undefined' && window.crypto?.subtle) {
    try {
      const encoded = new TextEncoder().encode(signature);
      const digest = await window.crypto.subtle.digest('SHA-256', encoded);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    } catch {
      // Fallback below
    }
  }
  let h1 = 0xdeadbeef ^ signature.length;
  let h2 = 0x41c6ce57 ^ signature.length;
  for (let i = 0; i < signature.length; i++) {
    const ch = signature.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}`;
}

const emptySubscribe = () => () => {};

// Form validation schema
const checkoutSchema = z.object({
  fullName: z.string().min(3, 'Full name is required (min 3 characters)'),
  phone: z.string().regex(/^[6-9]\d{9}$/, 'Please enter a valid 10-digit Indian mobile number'),
  email: z.string().email('Please enter a valid email address'),
  address: z.string().min(10, 'Please enter a detailed street address'),
  city: z.string().min(2, 'City is required'),
  state: z.string().min(2, 'State is required'),
  zipCode: z.string().regex(/^\d{6}$/, 'Please enter a valid 6-digit PIN code'),
});

type CheckoutFormValues = z.infer<typeof checkoutSchema>;

export default function CheckoutPage() {
  const router = useRouter();
  const isClient = useSyncExternalStore(emptySubscribe, () => true, () => false);
  const {
    items: storeItems,
    appliedCouponCode,
    isSyncing,
    syncError,
    setAppliedCouponCode,
    syncWithSupabase,
    getCartSubtotal,
    clearCart,
  } = useCart();
  const items = useMemo(() => (isClient ? storeItems : []), [isClient, storeItems]);
  const { user } = useAuth();
  const [promoCode, setPromoCode] = useState('');
  const [promoError, setPromoError] = useState('');
  const [promoSuccess, setPromoSuccess] = useState('');
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [validationState, setValidationState] = useState<
    ServerValidationSnapshotState<ServerValidationResponse>
  >(() => createInitialValidationSnapshotState());
  const [isValidatingCart, setIsValidatingCart] = useState(false);
  const [cooldownNowMs, setCooldownNowMs] = useState(() => Date.now());
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [paymentPhase, setPaymentPhase] = useState<PaymentLifecyclePhase>('idle');
  const [paymentStatusNotice, setPaymentStatusNotice] = useState<string | null>(null);
  const [pendingRazorpaySession, setPendingRazorpaySession] =
    useState<PendingRazorpaySession | null>(null);
  const [isCancellingOrder, setIsCancellingOrder] = useState(false);
  const [guestSessionValid, setGuestSessionValid] = useState(true);
  const [requiresSessionRefresh, setRequiresSessionRefresh] = useState(false);
  const [ambiguousAttemptNotice, setAmbiguousAttemptNotice] = useState<string | null>(null);
  const [guestSessionBlockedNotice, setGuestSessionBlockedNotice] = useState<string | null>(null);
  const [unresolvedConflictNotice, setUnresolvedConflictNotice] = useState<string | null>(null);
  const [identityChangedBlock, setIdentityChangedBlock] = useState(false);

  const requestSeqRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const skipNextEffectKeyRef = useRef<string | null>(null);

  // Release any stale in-tab submission lock if checkout was reloaded or interrupted
  useEffect(() => {
    releaseCheckoutSubmitLock();
  }, []);

  const lineItemsPayload = useMemo<CheckoutLineInput[]>(
    () =>
      items.map((item) => ({
        productId: item.product.id,
        quantity: item.quantity,
      })),
    [items]
  );

  const itemsPayloadKey = useMemo(
    () => JSON.stringify(lineItemsPayload),
    [lineItemsPayload]
  );

  const currentItemsKey = useMemo(
    () => buildValidationSnapshotKey(lineItemsPayload, null),
    [lineItemsPayload]
  );

  const currentSnapshotKey = useMemo(
    () => buildValidationSnapshotKey(lineItemsPayload, appliedCouponCode),
    [lineItemsPayload, appliedCouponCode]
  );

  const currentItemsKeyRef = useRef(currentItemsKey);
  const currentSnapshotKeyRef = useRef(currentSnapshotKey);
  const latestLineItemsRef = useRef(lineItemsPayload);
  useEffect(() => {
    currentItemsKeyRef.current = currentItemsKey;
    currentSnapshotKeyRef.current = currentSnapshotKey;
    latestLineItemsRef.current = lineItemsPayload;
  }, [currentItemsKey, currentSnapshotKey, lineItemsPayload]);

  const validateCheckoutWithServer = useCallback(
    async (
      couponToValidate: string | null,
      options?: {
        preserveGuestSessionOnly?: boolean;
        explicitPromoAttempt?: boolean;
      }
    ): Promise<ServerValidationResponse | null> => {
      const targetItems = latestLineItemsRef.current;
      if (targetItems.length === 0) {
        if (abortControllerRef.current) {
          abortControllerRef.current.abort();
          abortControllerRef.current = null;
        }
        setValidationState(createInitialValidationSnapshotState());
        setIsValidatingCart(false);
        return null;
      }

      const existingAttempt = readStoredAttempt();
      const hasAmbiguousAttempt = Boolean(
        existingAttempt &&
          (existingAttempt.status === 'submitting' || existingAttempt.status === 'ambiguous')
      );
      const preserveGuestSessionOnly =
        options?.preserveGuestSessionOnly ?? (!user && hasAmbiguousAttempt);

      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      const requestSeq = ++requestSeqRef.current;
      const controller = new AbortController();
      abortControllerRef.current = controller;

      const reqItemsKey = buildValidationSnapshotKey(targetItems, null);
      const reqSnapshotKey = buildValidationSnapshotKey(targetItems, couponToValidate);

      setIsValidatingCart(true);
      setValidationState((prev) => ({
        status: 'recalculating',
        snapshotKey: reqSnapshotKey,
        result: null,
        errorMessage: null,
        retryAfterSeconds: prev.retryAfterSeconds,
        retryAvailableAtMs: prev.retryAvailableAtMs,
      }));

      try {
        const response = await fetch('/api/checkout/validate', {
          method: 'POST',
          credentials: 'same-origin',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: targetItems,
            couponCode: couponToValidate,
            preserveGuestSessionOnly,
          }),
        });
        const body = (await response.json().catch(() => null)) as
          | ServerValidationResponse
          | null;

        const accepted = options?.explicitPromoAttempt
          ? !controller.signal.aborted &&
            requestSeq === requestSeqRef.current &&
            reqItemsKey === currentItemsKeyRef.current
          : shouldAcceptValidationResponse({
              requestSeq,
              activeRequestSeq: requestSeqRef.current,
              requestSnapshotKey: reqSnapshotKey,
              currentSnapshotKey: currentSnapshotKeyRef.current,
              signalAborted: controller.signal.aborted,
            });

        if (!accepted) {
          return null;
        }

        if (response.status === 429) {
          const retryAfterSeconds = parseRetryAfterSeconds(
            response.headers.get('Retry-After')
          );
          const nowMs = Date.now();
          setCooldownNowMs(nowMs);
          setValidationState({
            status: 'rate_limited',
            snapshotKey: reqSnapshotKey,
            result: null,
            errorMessage:
              body?.error ||
              `Too many checkout pricing checks. Please wait ${retryAfterSeconds}s and retry.`,
            retryAfterSeconds,
            retryAvailableAtMs: nowMs + retryAfterSeconds * 1000,
          });
          return null;
        }

        if (!response.ok || !body) {
          throw new Error(body?.error || 'Unable to verify checkout pricing with the server.');
        }

        const resolvedSnapshotKey = buildValidationSnapshotKey(
          targetItems,
          body.appliedCouponCode
        );

        if (options?.explicitPromoAttempt) {
          const nextApplied = body.appliedCouponCode || null;
          if (
            nextApplied !== (appliedCouponCode ? normalizeValidationCouponCode(appliedCouponCode) : null)
          ) {
            skipNextEffectKeyRef.current = resolvedSnapshotKey;
          }
        }

        setValidationState({
          status: 'verified',
          snapshotKey: options?.explicitPromoAttempt ? resolvedSnapshotKey : reqSnapshotKey,
          result: body,
          errorMessage: null,
          retryAfterSeconds: null,
          retryAvailableAtMs: null,
        });

        const sessionOk = body.guestSessionValid !== false;
        setGuestSessionValid(sessionOk);
        if (sessionOk) {
          setRequiresSessionRefresh(false);
          setGuestSessionBlockedNotice(null);
        }
        return body;
      } catch (err) {
        if (controller.signal.aborted || requestSeq !== requestSeqRef.current) {
          return null;
        }
        const message =
          err instanceof Error ? err.message : 'Unable to verify checkout pricing with the server.';
        setValidationState({
          status: 'error',
          snapshotKey: reqSnapshotKey,
          result: null,
          errorMessage: message,
          retryAfterSeconds: null,
          retryAvailableAtMs: null,
        });
        return null;
      } finally {
        if (requestSeq === requestSeqRef.current) {
          if (abortControllerRef.current === controller) {
            abortControllerRef.current = null;
          }
          setIsValidatingCart(false);
        }
      }
    },
    [appliedCouponCode, user]
  );

  // Sync live product inventory when entering /checkout (including direct navigation)
  useEffect(() => {
    let active = true;
    let started = false;

    const runSync = async () => {
      if (started || !active) return;
      started = true;
      const result = await syncWithSupabase();
      if (!active || !result.synced) return;
      setSyncNotice(formatCartSyncNotice(result));
    };

    if (useCart.persist.hasHydrated()) {
      void runSync();
    }
    const unsub = useCart.persist.onFinishHydration(() => {
      void runSync();
    });

    return () => {
      active = false;
      unsub();
    };
  }, [syncWithSupabase]);

  // Revalidate authoritative totals and coupons on mount & whenever items or coupon change
  useEffect(() => {
    if (!isClient) return;
    if (lineItemsPayload.length === 0) {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
      return;
    }

    if (skipNextEffectKeyRef.current === currentSnapshotKey) {
      skipNextEffectKeyRef.current = null;
      return;
    }

    const existingAttempt = readStoredAttempt();
    const hasAmbiguousAttempt = Boolean(
      existingAttempt &&
        (existingAttempt.status === 'submitting' || existingAttempt.status === 'ambiguous')
    );

    let active = true;
    void validateCheckoutWithServer(appliedCouponCode, {
      preserveGuestSessionOnly: !user && hasAmbiguousAttempt,
    }).then((body) => {
      if (!active || !body) return;
      const sessionOk = body.guestSessionValid !== false;
      const currentIdentityTag = body.callerIdentityId || null;

      if (existingAttempt && hasAmbiguousAttempt) {
        if (existingAttempt.status === 'submitting') {
          writeStoredAttempt({
            ...existingAttempt,
            status: 'ambiguous',
          });
        }

        if (!user && (!sessionOk || !currentIdentityTag)) {
          setPendingRazorpaySession(null);
          setGuestSessionBlockedNotice(
            'A previous order attempt has an unconfirmed status and your original guest checkout session is missing or expired. To prevent creating a duplicate order, further submissions in this session are blocked. Please contact store support to confirm your order status.'
          );
          setAmbiguousAttemptNotice(null);
          setUnresolvedConflictNotice(null);
          setIdentityChangedBlock(true);
        } else if (!currentIdentityTag || existingAttempt.identityTag !== currentIdentityTag) {
          setPendingRazorpaySession(null);
          setUnresolvedConflictNotice(
            'Your verified checkout account or session changed while a previous order attempt may still be pending confirmation. To prevent a duplicate order, silent retries and new submissions are blocked. Restore your original session or contact store support to verify your order status.'
          );
          setAmbiguousAttemptNotice(null);
          setGuestSessionBlockedNotice(null);
          setIdentityChangedBlock(true);
        } else {
          setAmbiguousAttemptNotice(
            'A previous payment attempt may still be pending confirmation. Checking your order status safely recovers it without creating a duplicate.'
          );
          setGuestSessionBlockedNotice(null);
          setUnresolvedConflictNotice(null);
          setIdentityChangedBlock(false);

          void fetch('/api/checkout/razorpay/status', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              requestId: existingAttempt.requestId,
              expectedIdentityTag: currentIdentityTag,
            }),
          })
            .then(async (statusRes) => {
              const statusBody = (await statusRes.json().catch(() => null)) as {
                exists?: boolean;
                state?: string;
                order?: CreatedOrderConfirmationSummary;
                razorpay?: RazorpayModalOrderPayload | null;
              } | null;
              if (!active || !statusRes.ok || !statusBody) return;

              if (statusBody.state === 'PAID' && statusBody.order) {
                writeStoredAttempt(null);
                setPendingRazorpaySession(null);
                setAmbiguousAttemptNotice(null);
                clearCart();
                const params = new URLSearchParams({ orderNumber: statusBody.order.orderNumber });
                router.push(`/order-confirmation?${params.toString()}`);
              } else if (statusBody.state === 'PENDING_PAYMENT' && statusBody.order && statusBody.razorpay) {
                setPendingRazorpaySession({
                  requestId: existingAttempt.requestId,
                  identityTag: currentIdentityTag,
                  order: statusBody.order,
                  razorpay: statusBody.razorpay,
                  customer: {
                    fullName: '',
                    email: '',
                    phone: '',
                  },
                });
                setPaymentPhase('awaiting_payment');
                setAmbiguousAttemptNotice(
                  `Order ${statusBody.order.orderNumber} is already reserved and awaiting Razorpay payment completion.`
                );
              } else if (statusBody.state === 'AUTHORIZED_AWAITING_CAPTURE') {
                setPaymentPhase('authorized_pending');
                setPaymentStatusNotice(
                  'Your payment was authorized by your bank and is awaiting capture confirmation. Use "Check Payment Status" before retrying.'
                );
              } else if (statusBody.state === 'EXPIRED' || statusBody.state === 'CANCELLED') {
                writeStoredAttempt(null);
                setPendingRazorpaySession(null);
                setAmbiguousAttemptNotice(null);
                setPaymentPhase(statusBody.state === 'EXPIRED' ? 'expired' : 'idle');
                setPaymentStatusNotice(
                  statusBody.state === 'EXPIRED'
                    ? 'Your previous payment reservation expired and reserved stock was released. Review your cart and start a new payment when ready.'
                    : 'Your previous unpaid order was cancelled. You may submit a new order when ready.'
                );
              } else if (statusBody.state === 'NOT_CREATED') {
                writeStoredAttempt({
                  ...existingAttempt,
                  status: 'idle',
                });
                setAmbiguousAttemptNotice(null);
              }
            })
            .catch(() => {
              // Keep existing ambiguous recovery notice on network failure
            });
        }
      } else if (sessionOk) {
        setRequiresSessionRefresh(false);
        setGuestSessionBlockedNotice(null);
        setUnresolvedConflictNotice(null);
        setIdentityChangedBlock(false);
      }

      if (!hasAmbiguousAttempt && appliedCouponCode && body.couponError) {
        const clearedItems = latestLineItemsRef.current;
        skipNextEffectKeyRef.current = buildValidationSnapshotKey(clearedItems, null);
        setAppliedCouponCode(null);
        setPromoSuccess('');
        setPromoError(body.couponError);
      } else if (body.appliedCouponCode) {
        setPromoError('');
        setPromoSuccess(
          `Coupon ${body.appliedCouponCode} applied (−₹${body.couponDiscount.toFixed(2)}).`
        );
      }
    });

    return () => {
      active = false;
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
    };
  }, [
    isClient,
    currentSnapshotKey,
    lineItemsPayload.length,
    appliedCouponCode,
    setAppliedCouponCode,
    user,
    clearCart,
    router,
    validateCheckoutWithServer,
  ]);

  useEffect(() => {
    if (
      validationState.status !== 'rate_limited' ||
      !validationState.retryAvailableAtMs
    ) {
      return;
    }
    const targetMs = validationState.retryAvailableAtMs;
    const timer = window.setInterval(() => {
      const now = Date.now();
      setCooldownNowMs(now);
      if (now >= targetMs) {
        window.clearInterval(timer);
      }
    }, 500);
    return () => window.clearInterval(timer);
  }, [validationState.status, validationState.retryAvailableAtMs]);

  const serverValidation = useMemo(
    () =>
      isClient ? getVerifiedResultForSnapshot(validationState, currentSnapshotKey) : null,
    [isClient, validationState, currentSnapshotKey]
  );

  const isRateLimited =
    validationState.status === 'rate_limited' &&
    validationState.snapshotKey === currentSnapshotKey;
  const isValidationErrored =
    validationState.status === 'error' &&
    validationState.snapshotKey === currentSnapshotKey;
  const validationError = isRateLimited || isValidationErrored ? validationState.errorMessage : null;
  const rateLimitRemainingSeconds = isRateLimited
    ? getRateLimitRemainingSeconds(validationState.retryAvailableAtMs, cooldownNowMs)
    : 0;
  const isRecalculatingCheckout =
    isClient &&
    items.length > 0 &&
    !serverValidation &&
    !isRateLimited &&
    !isValidationErrored;

  const onlinePaymentsAvailable = serverValidation?.onlinePaymentsAvailable === true;
  const onlinePaymentsUnavailableReason =
    serverValidation?.onlinePaymentsUnavailableReason ||
    'Online payment via Razorpay is not yet enabled. Your cart and delivery details have been preserved.';

  const fallbackSubtotal = isClient ? getCartSubtotal() : 0;
  const pricingSummary = useMemo(
    () =>
      resolvePricingSummary({
        itemsSubtotalEstimate: fallbackSubtotal,
        activeCouponCode: serverValidation?.appliedCouponCode || appliedCouponCode,
        verifiedResult: serverValidation,
      }),
    [fallbackSubtotal, serverValidation, appliedCouponCode]
  );

  const subtotal = pricingSummary.subtotal ?? pricingSummary.estimatedSubtotal;
  const shippingCost = pricingSummary.shippingCost;
  const discountAmount = pricingSummary.couponDiscount ?? 0;
  const total = pricingSummary.total;
  const activeCoupon = serverValidation
    ? serverValidation.appliedCouponCode
    : appliedCouponCode;
  const hasServerItemErrors = Boolean(serverValidation && serverValidation.itemErrors.length > 0);
  const hasUnavailableItems =
    items.some((item) => !isProductAvailable(item.product)) || hasServerItemErrors;
  const hasAvailableItems = items.some((item) => isProductAvailable(item.product));
  const isCheckoutPricingReady =
    isClient &&
    canProceedWithValidatedCart({
      hasAvailableItems,
      hasUnavailableItems,
      validationState,
      currentSnapshotKey,
    });

  const {
    register,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<CheckoutFormValues>({
    resolver: zodResolver(checkoutSchema),
    defaultValues: {
      fullName: '',
      phone: '',
      email: '',
      address: '',
      city: '',
      state: '',
      zipCode: '',
    },
  });

  // Prefill details from logged-in user session
  useEffect(() => {
    if (user) {
      reset({
        fullName: user.name || '',
        email: user.email || '',
        phone: user.phone || '',
        address: '',
        city: '',
        state: '',
        zipCode: '',
      });
    }
  }, [user, reset]);

  const handleApplyPromo = async () => {
    setPromoError('');
    setPromoSuccess('');
    const normalized = normalizeValidationCouponCode(promoCode);
    if (!normalized) {
      skipNextEffectKeyRef.current = buildValidationSnapshotKey(lineItemsPayload, null);
      setAppliedCouponCode(null);
      setPromoError('Please enter a coupon code.');
      void validateCheckoutWithServer(null, { explicitPromoAttempt: true });
      return;
    }

    const result = await validateCheckoutWithServer(normalized, {
      explicitPromoAttempt: true,
    });
    if (!result) {
      setPromoError('Unable to validate coupon right now. Your cart has been preserved.');
      return;
    }

    if (result.couponError || !result.appliedCouponCode) {
      if (appliedCouponCode) {
        skipNextEffectKeyRef.current = buildValidationSnapshotKey(lineItemsPayload, null);
      }
      setAppliedCouponCode(null);
      setPromoError(result.couponError || 'Invalid coupon code.');
      return;
    }

    setAppliedCouponCode(result.appliedCouponCode);
    setPromoCode('');
    setPromoSuccess(
      `Promo code ${result.appliedCouponCode} applied! Saving ₹${result.couponDiscount.toFixed(2)}.`
    );
  };

  const handleRemovePromo = () => {
    skipNextEffectKeyRef.current = buildValidationSnapshotKey(lineItemsPayload, null);
    setAppliedCouponCode(null);
    setPromoError('');
    setPromoSuccess('');
    void validateCheckoutWithServer(null, { explicitPromoAttempt: true });
  };

  const handleRefreshGuestSession = async () => {
    const existing = readStoredAttempt();
    if (existing && (existing.status === 'submitting' || existing.status === 'ambiguous')) {
      setIdentityChangedBlock(true);
      return;
    }
    setSubmitError(null);
    setGuestSessionBlockedNotice(null);
    const verified = await validateCheckoutWithServer(activeCoupon || null, {
      preserveGuestSessionOnly: false,
    });
    if (verified && verified.guestSessionValid !== false) {
      setRequiresSessionRefresh(false);
    }
  };

  const canAttemptAmbiguousRecovery = Boolean(
    ambiguousAttemptNotice && !guestSessionBlockedNotice && !identityChangedBlock
  );

  const verifyRazorpayPayment = useCallback(
    async (
      session: PendingRazorpaySession,
      callback: RazorpaySuccessCallbackPayload
    ) => {
      setIsSubmitting(true);
      setPaymentPhase('verifying');
      setSubmitError(null);
      setPaymentStatusNotice('Verifying your payment directly with Razorpay...');

      try {
        const verifyRes = await fetch('/api/checkout/razorpay/verify', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            razorpay_order_id: callback.razorpay_order_id,
            razorpay_payment_id: callback.razorpay_payment_id,
            razorpay_signature: callback.razorpay_signature,
            orderNumber: session.order.orderNumber,
          }),
        });

        const verifyBody = (await verifyRes.json().catch(() => null)) as {
          verified?: boolean;
          code?: string;
          error?: string;
          message?: string;
          requiresRefundReview?: boolean;
          orderNumber?: string;
          order?: CreatedOrderConfirmationSummary;
        } | null;

        if (verifyRes.ok && verifyBody?.verified && verifyBody?.order) {
          writeStoredAttempt(null);
          setPendingRazorpaySession(null);
          setAmbiguousAttemptNotice(null);
          setGuestSessionBlockedNotice(null);
          setUnresolvedConflictNotice(null);
          setIdentityChangedBlock(false);
          setRequiresSessionRefresh(false);
          setPaymentStatusNotice(null);
          setPaymentPhase('idle');
          clearCart();
          const params = new URLSearchParams({
            orderNumber: verifyBody.order.orderNumber,
          });
          router.push(`/order-confirmation?${params.toString()}`);
          return;
        }

        if (
          verifyRes.status === 202 ||
          verifyBody?.code === 'PAYMENT_AUTHORIZED_AWAITING_CAPTURE' ||
          verifyBody?.code === 'PAYMENT_PENDING_AT_GATEWAY'
        ) {
          setPaymentPhase('authorized_pending');
          setPaymentStatusNotice(
            verifyBody?.message ||
              'Payment was authorized and is awaiting confirmation from Razorpay. Click "Check Payment Status" shortly.'
          );
          return;
        }

        if (verifyBody?.requiresRefundReview) {
          writeStoredAttempt(null);
          setPendingRazorpaySession(null);
          setPaymentPhase('late_capture_review');
          setSubmitError(
            verifyBody.error ||
              'Payment captured after reservation expiry or cancellation. Store support will process automatic refund reconciliation.'
          );
          return;
        }

        setPaymentPhase('awaiting_payment');
        setSubmitError(
          verifyBody?.error ||
            'Unable to confirm payment verification yet. Click "Check Payment Status" or retry payment.'
        );
      } catch {
        setPaymentPhase('awaiting_payment');
        setSubmitError(
          'Network error during server verification. Click "Check Payment Status" before placing another order.'
        );
      } finally {
        releaseCheckoutSubmitLock();
        setIsSubmitting(false);
      }
    },
    [clearCart, router]
  );

  const launchRazorpayModal = useCallback(
    async (session: PendingRazorpaySession) => {
      setIsSubmitting(true);
      setPaymentPhase('awaiting_payment');
      setSubmitError(null);
      setPaymentStatusNotice(
        `Awaiting Razorpay payment for order ${session.order.orderNumber} (₹${(session.razorpay.amountPaise / 100).toFixed(2)}).`
      );

      try {
        await openRazorpayStandardCheckout({
          razorpayOrder: session.razorpay,
          customer: session.customer,
          onPaymentSuccess: async (callbackResponse) => {
            await verifyRazorpayPayment(session, callbackResponse);
          },
          onPaymentFailed: (failure: RazorpayFailureCallbackPayload) => {
            releaseCheckoutSubmitLock();
            setIsSubmitting(false);
            setPaymentPhase('awaiting_payment');
            const reason =
              failure?.error?.description ||
              failure?.error?.reason ||
              'Payment was not completed at Razorpay.';
            setSubmitError(
              `${reason} Your order reservation remains held — you can retry payment or check payment status.`
            );
          },
          onModalDismiss: () => {
            releaseCheckoutSubmitLock();
            setIsSubmitting(false);
            setPaymentPhase('awaiting_payment');
            setPaymentStatusNotice(
              'Razorpay window closed. Your order reservation has not been cancelled — you may reopen Razorpay Checkout, check payment status, or cancel the unpaid order.'
            );
          },
        });
      } catch (err) {
        releaseCheckoutSubmitLock();
        setIsSubmitting(false);
        setPaymentPhase('awaiting_payment');
        setSubmitError(
          err instanceof Error
            ? err.message
            : 'Unable to open Razorpay Checkout window. Your cart and order details are preserved.'
        );
      }
    },
    [verifyRazorpayPayment]
  );

  const handleCheckPaymentStatus = async () => {
    const attempt = readStoredAttempt();
    const requestId = pendingRazorpaySession?.requestId || attempt?.requestId;
    const identityTag = pendingRazorpaySession?.identityTag || attempt?.identityTag;
    if (!requestId) return;

    setIsSubmitting(true);
    setPaymentPhase('checking_status');
    setSubmitError(null);
    try {
      const res = await fetch('/api/checkout/razorpay/status', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestId,
          ...(identityTag ? { expectedIdentityTag: identityTag } : {}),
        }),
      });
      const body = (await res.json().catch(() => null)) as {
        state?: string;
        error?: string;
        order?: CreatedOrderConfirmationSummary;
        razorpay?: RazorpayModalOrderPayload | null;
      } | null;

      if (!res.ok || !body) {
        setSubmitError(body?.error || 'Unable to verify payment status right now.');
        setPaymentPhase(pendingRazorpaySession ? 'awaiting_payment' : 'idle');
        return;
      }

      if (body.state === 'PAID' && body.order) {
        writeStoredAttempt(null);
        setPendingRazorpaySession(null);
        setAmbiguousAttemptNotice(null);
        setPaymentStatusNotice(null);
        clearCart();
        const params = new URLSearchParams({ orderNumber: body.order.orderNumber });
        router.push(`/order-confirmation?${params.toString()}`);
        return;
      }

      if (body.state === 'PENDING_PAYMENT' && body.order && body.razorpay) {
        const currentCustomer = pendingRazorpaySession?.customer || {
          fullName: '',
          email: '',
          phone: '',
        };
        setPendingRazorpaySession({
          requestId,
          identityTag: identityTag || '',
          order: body.order,
          razorpay: body.razorpay,
          customer: currentCustomer,
        });
        setPaymentPhase('awaiting_payment');
        setPaymentStatusNotice(
          `Order ${body.order.orderNumber} is reserved and awaiting Razorpay payment.`
        );
        return;
      }

      if (body.state === 'AUTHORIZED_AWAITING_CAPTURE') {
        setPaymentPhase('authorized_pending');
        setPaymentStatusNotice(
          'Your payment is authorized at your bank and awaiting final gateway settlement.'
        );
        return;
      }

      if (body.state === 'EXPIRED' || body.state === 'CANCELLED') {
        writeStoredAttempt(null);
        setPendingRazorpaySession(null);
        setAmbiguousAttemptNotice(null);
        setPaymentPhase(body.state === 'EXPIRED' ? 'expired' : 'idle');
        setPaymentStatusNotice(
          body.state === 'EXPIRED'
            ? 'Your 15-minute reservation expired and reserved stock was released. Refresh cart pricing to start again.'
            : 'Your unpaid order has been cancelled.'
        );
        return;
      }

      setPaymentPhase(pendingRazorpaySession ? 'awaiting_payment' : 'idle');
      setPaymentStatusNotice('Payment has not completed yet at Razorpay.');
    } catch {
      setSubmitError('Network error while checking payment status.');
      setPaymentPhase(pendingRazorpaySession ? 'awaiting_payment' : 'idle');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCancelUnpaidOrder = async () => {
    const attempt = readStoredAttempt();
    const requestId = pendingRazorpaySession?.requestId || attempt?.requestId;
    const identityTag = pendingRazorpaySession?.identityTag || attempt?.identityTag;
    if (!requestId) return;

    setIsCancellingOrder(true);
    setSubmitError(null);
    try {
      const res = await fetch('/api/checkout/razorpay/cancel', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestId,
          ...(identityTag ? { expectedIdentityTag: identityTag } : {}),
        }),
      });
      const body = (await res.json().catch(() => null)) as {
        cancelled?: boolean;
        code?: string;
        error?: string;
      } | null;

      if (!res.ok) {
        setSubmitError(body?.error || 'Unable to cancel unpaid order.');
        return;
      }

      writeStoredAttempt(null);
      setPendingRazorpaySession(null);
      setAmbiguousAttemptNotice(null);
      setPaymentPhase('idle');
      setPaymentStatusNotice(
        'Unpaid order cancelled and reserved items released. You may edit your details or retry anytime.'
      );
      void syncWithSupabase();
      void validateCheckoutWithServer(appliedCouponCode, { preserveGuestSessionOnly: false });
    } catch {
      setSubmitError('Network error while cancelling unpaid order.');
    } finally {
      setIsCancellingOrder(false);
    }
  };

  const onSubmit = async (data: CheckoutFormValues) => {
    if (!onlinePaymentsAvailable) {
      setSubmitError(onlinePaymentsUnavailableReason);
      return;
    }

    if (pendingRazorpaySession) {
      const updatedSession: PendingRazorpaySession = {
        ...pendingRazorpaySession,
        customer: {
          fullName: data.fullName.trim(),
          email: data.email.trim().toLowerCase(),
          phone: data.phone.trim(),
        },
      };
      setPendingRazorpaySession(updatedSession);
      if (acquireCheckoutSubmitLock()) {
        await launchRazorpayModal(updatedSession);
      }
      return;
    }

    if (isSubmitting || !acquireCheckoutSubmitLock()) {
      return;
    }

    setIsSubmitting(true);
    setPaymentPhase('initializing');
    setSubmitError(null);
    setPaymentStatusNotice(null);

    let activeRequestId = '';
    let activeFingerprintHash = '';
    let activeIdentityTag = '';
    let attemptStarted = false;
    let handedOffToModal = false;

    try {
      const previousAttempt = readStoredAttempt();
      const wasPreviouslyAmbiguous = Boolean(
        previousAttempt &&
          (previousAttempt.status === 'submitting' || previousAttempt.status === 'ambiguous')
      );

      const verified = await validateCheckoutWithServer(activeCoupon || null, {
        preserveGuestSessionOnly: !user && wasPreviouslyAmbiguous,
      });
      if (!verified) {
        setSubmitError('Unable to verify checkout pricing and session with the server.');
        setPaymentPhase('idle');
        return;
      }

      if (verified.onlinePaymentsAvailable !== true) {
        setSubmitError(
          verified.onlinePaymentsUnavailableReason ||
            'Online payment via Razorpay is currently unavailable.'
        );
        setPaymentPhase('idle');
        return;
      }

      const currentIdentityTag = verified.callerIdentityId || null;

      if (!user && (verified.guestSessionValid === false || !currentIdentityTag)) {
        setGuestSessionValid(false);
        if (wasPreviouslyAmbiguous) {
          setIdentityChangedBlock(true);
          setGuestSessionBlockedNotice(
            'A previous order attempt has an unconfirmed status and your original guest checkout session is missing or expired. To prevent creating a duplicate order, further submissions in this session are blocked. Please contact store support to confirm your order status.'
          );
          setSubmitError(
            'Original checkout session unavailable. Contact store support to verify whether your previous order was placed.'
          );
        } else {
          setRequiresSessionRefresh(true);
          setSubmitError(
            'Your guest checkout session is missing or expired. Please refresh your checkout session and try again.'
          );
        }
        setPaymentPhase('idle');
        return;
      }

      if (
        wasPreviouslyAmbiguous &&
        previousAttempt &&
        (!currentIdentityTag || previousAttempt.identityTag !== currentIdentityTag)
      ) {
        setIdentityChangedBlock(true);
        setUnresolvedConflictNotice(
          'Your verified checkout account or session changed while a previous order attempt may still be pending confirmation. To prevent a duplicate order, silent retries and new submissions are blocked. Restore your original session or contact store support to verify your order status.'
        );
        setSubmitError(
          'Checkout identity changed during an unresolved order attempt. Restore your original session or contact store support.'
        );
        setPaymentPhase('idle');
        return;
      }

      const trimmedCustomer = {
        fullName: data.fullName.trim(),
        email: data.email.trim().toLowerCase(),
        phone: data.phone.trim(),
        address: data.address.trim(),
        city: data.city.trim(),
        state: data.state.trim(),
        zipCode: data.zipCode.trim(),
      };

      const effectiveCouponCode = wasPreviouslyAmbiguous
        ? appliedCouponCode || null
        : verified.appliedCouponCode || null;

      const attemptSignature = JSON.stringify({
        identityTag: currentIdentityTag,
        items: itemsPayloadKey,
        couponCode: effectiveCouponCode,
        ...trimmedCustomer,
      });

      const fingerprintHash = await computeAttemptFingerprintHash(attemptSignature);
      const isMatchingAttempt = Boolean(
        previousAttempt &&
          currentIdentityTag &&
          previousAttempt.identityTag === currentIdentityTag &&
          previousAttempt.fingerprintHash === fingerprintHash
      );

      if (wasPreviouslyAmbiguous && !isMatchingAttempt) {
        setUnresolvedConflictNotice(
          'Your cart items, coupon, or delivery details changed while a previous order attempt may already have succeeded. Revert your changes to recover or complete that original order, or contact store support to confirm its status.'
        );
        setSubmitError(
          'Checkout details changed during an unresolved order attempt. Revert your changes to retry or contact store support.'
        );
        setPaymentPhase('idle');
        return;
      }

      if (!wasPreviouslyAmbiguous && !verified.valid) {
        setSubmitError(
          verified.couponError ||
            verified.itemErrors?.[0]?.message ||
            'Please resolve the cart and pricing issues before placing your order.'
        );
        setPaymentPhase('idle');
        return;
      }

      if (!currentIdentityTag) {
        setSubmitError('Unable to verify checkout session identity. Please refresh and try again.');
        setPaymentPhase('idle');
        return;
      }

      setUnresolvedConflictNotice(null);
      setIdentityChangedBlock(false);
      const requestId =
        isMatchingAttempt && previousAttempt
          ? previousAttempt.requestId
          : crypto.randomUUID();

      activeRequestId = requestId;
      activeFingerprintHash = fingerprintHash;
      activeIdentityTag = currentIdentityTag;
      attemptStarted = true;

      writeStoredAttempt({
        requestId,
        fingerprintHash,
        identityTag: currentIdentityTag,
        status: 'submitting',
      });

      const response = await fetch('/api/checkout/razorpay/create-order', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestId,
          expectedIdentityTag: currentIdentityTag,
          paymentMethod: 'razorpay',
          ...trimmedCustomer,
          couponCode: effectiveCouponCode,
          items: items.map((item) => ({
            productId: item.product.id,
            quantity: item.quantity,
          })),
        }),
      });

      const body = (await response.json().catch(() => null)) as {
        alreadyPaid?: boolean;
        order?: CreatedOrderConfirmationSummary;
        razorpay?: RazorpayModalOrderPayload;
        code?: string;
        error?: string;
        retryAfterSeconds?: number;
        itemErrors?: Array<{ message: string }>;
        couponError?: string | null;
      } | null;

      if (response.ok && body?.alreadyPaid && body?.order) {
        writeStoredAttempt(null);
        setPendingRazorpaySession(null);
        setAmbiguousAttemptNotice(null);
        clearCart();
        const params = new URLSearchParams({
          orderNumber: body.order.orderNumber,
        });
        router.push(`/order-confirmation?${params.toString()}`);
        return;
      }

      if (!response.ok || !body?.order || !body?.razorpay) {
        if (response.status === 401 && body?.code === 'GUEST_SESSION_REQUIRED') {
          setGuestSessionValid(false);
          if (wasPreviouslyAmbiguous) {
            writeStoredAttempt({
              requestId,
              fingerprintHash,
              identityTag: currentIdentityTag,
              status: 'ambiguous',
            });
            setIdentityChangedBlock(true);
            setGuestSessionBlockedNotice(
              'A previous order attempt has an unconfirmed status and your original guest checkout session is missing or expired. To prevent creating a duplicate order, further submissions in this session are blocked. Please contact store support to confirm your order status.'
            );
          } else {
            writeStoredAttempt({
              requestId,
              fingerprintHash,
              identityTag: currentIdentityTag,
              status: 'idle',
            });
            setRequiresSessionRefresh(true);
          }
          setSubmitError(
            body?.error ||
              'Guest checkout session is missing or expired. Contact store support if a previous payment may have been initiated.'
          );
          setPaymentPhase('idle');
          return;
        }

        if (response.status === 409 && body?.code === 'IDENTITY_CHANGED_UNRESOLVED_ATTEMPT') {
          writeStoredAttempt({
            requestId,
            fingerprintHash,
            identityTag: previousAttempt?.identityTag || currentIdentityTag,
            status: 'ambiguous',
          });
          setIdentityChangedBlock(true);
          setUnresolvedConflictNotice(
            body.error ||
              'Your verified checkout identity changed during an unresolved order attempt. Restore your original session or contact store support.'
          );
          setSubmitError(body.error || 'Checkout identity changed during an unresolved order attempt.');
          setPaymentPhase('idle');
          return;
        }

        if (body?.code === 'ORDER_RESERVATION_EXPIRED') {
          writeStoredAttempt(null);
          setPendingRazorpaySession(null);
          setAmbiguousAttemptNotice(null);
          setPaymentPhase('expired');
          setSubmitError(body.error || 'Your reservation window expired. Refresh cart pricing and retry.');
          return;
        }

        if (
          response.status >= 500 ||
          body?.code === 'GATEWAY_ORDER_AMBIGUOUS' ||
          body?.code === 'GATEWAY_PERSISTENCE_AMBIGUOUS' ||
          body?.code === 'GATEWAY_RECONCILED_ABSENT' ||
          body?.code === 'GATEWAY_RECONCILE_COOLDOWN' ||
          body?.code === 'GATEWAY_ATTEMPT_IN_PROGRESS'
        ) {
          writeStoredAttempt({
            requestId,
            fingerprintHash,
            identityTag: currentIdentityTag,
            status: 'ambiguous',
          });
          setAmbiguousAttemptNotice(
            'Your previous payment attempt is still reconciling. Retrying with identical details safely recovers it without creating a duplicate.'
          );
        } else if (response.status === 409 && !body?.itemErrors && !body?.couponError) {
          writeStoredAttempt(null);
          setAmbiguousAttemptNotice(null);
          setUnresolvedConflictNotice(null);
        } else {
          writeStoredAttempt({
            requestId,
            fingerprintHash,
            identityTag: currentIdentityTag,
            status: 'idle',
          });
          setAmbiguousAttemptNotice(null);
          setUnresolvedConflictNotice(null);
        }

        if (response.status === 409 && body?.itemErrors) {
          void syncWithSupabase();
          void validateCheckoutWithServer(appliedCouponCode, {
            preserveGuestSessionOnly: !user && wasPreviouslyAmbiguous,
          });
        }
        setPaymentPhase('idle');
        setSubmitError(
          body?.error ||
            'Unable to initialize payment right now. Your cart has been preserved — you may safely retry.'
        );
        return;
      }

      writeStoredAttempt({
        requestId,
        fingerprintHash,
        identityTag: currentIdentityTag,
        status: 'ambiguous',
      });

      const session: PendingRazorpaySession = {
        requestId,
        identityTag: currentIdentityTag,
        order: body.order,
        razorpay: body.razorpay,
        customer: {
          fullName: trimmedCustomer.fullName,
          email: trimmedCustomer.email,
          phone: trimmedCustomer.phone,
        },
      };
      setPendingRazorpaySession(session);
      handedOffToModal = true;
      await launchRazorpayModal(session);
    } catch {
      if (attemptStarted && activeRequestId && activeFingerprintHash && activeIdentityTag) {
        writeStoredAttempt({
          requestId: activeRequestId,
          fingerprintHash: activeFingerprintHash,
          identityTag: activeIdentityTag,
          status: 'ambiguous',
        });
        setAmbiguousAttemptNotice(
          'A network interruption occurred while initializing payment. Your cart and order reference have been preserved so retrying will recover or complete it cleanly.'
        );
      }
      setPaymentPhase('idle');
      setSubmitError(
        'Network error while initializing payment. Your cart is preserved — please retry.'
      );
    } finally {
      if (!handedOffToModal) {
        releaseCheckoutSubmitLock();
        setIsSubmitting(false);
      }
    }
  };

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-10 space-y-10">
      {/* Title */}
      <div className="space-y-2">
        <h1 className="text-3xl font-brand font-black text-[#1e3b26] tracking-tight">
          Secure <span className="font-serif-elegant italic font-normal text-[#b08953] tracking-normal">Checkout</span>
        </h1>
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Link href="/shop" className="hover:text-primary">Store</Link>
          <ChevronRight className="h-3.5 w-3.5" />
          <span className="font-semibold text-foreground">Checkout Details</span>
        </div>
      </div>

      {items.length === 0 ? (
        <div className="h-96 border border-dashed border-border rounded-2xl flex flex-col items-center justify-center text-center p-6 space-y-4">
          <div className="w-16 h-16 bg-muted rounded-full flex items-center justify-center text-muted-foreground">
            <ShoppingBag className="h-8 w-8" />
          </div>
          <div>
            <h3 className="font-bold text-lg">Your cart is empty</h3>
            <p className="text-sm text-muted-foreground mt-1">
              Add some organic goods to your cart before checking out!
            </p>
          </div>
          <Link
            href="/shop"
            className="inline-flex items-center justify-center bg-primary hover:bg-primary/95 text-primary-foreground font-bold rounded-xl px-6 py-3.5 text-sm transition-colors"
          >
            Browse Products
          </Link>
        </div>
      ) : (
        <form
          onSubmit={(e) => {
            void handleSubmit(onSubmit)(e);
          }}
          className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start"
        >
          {/* Left: Billing / Shipping / Payment Forms */}
          <div className="lg:col-span-7 space-y-8">
            {/* Shipping Info Card */}
            <div className="bg-card border border-border rounded-2xl p-6 sm:p-8 space-y-6 shadow-sm">
              <div className="flex items-center gap-3 border-b border-border pb-4">
                <MapPin className="h-5 w-5 text-primary" />
                <h2 className="text-xl font-bold">Delivery Address</h2>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1.5 sm:col-span-2">
                  <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Full Name</label>
                  <input
                    {...register('fullName')}
                    type="text"
                    placeholder="Enter your full name"
                    className="w-full px-4 py-2.5 bg-muted/30 border border-border rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/50 text-sm"
                  />
                  {errors.fullName && <p className="text-xs text-destructive">{errors.fullName.message}</p>}
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Mobile Number</label>
                  <input
                    {...register('phone')}
                    type="text"
                    placeholder="10-digit number"
                    className="w-full px-4 py-2.5 bg-muted/30 border border-border rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/50 text-sm"
                  />
                  {errors.phone && <p className="text-xs text-destructive">{errors.phone.message}</p>}
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Email Address</label>
                  <input
                    {...register('email')}
                    type="email"
                    placeholder="email@example.com"
                    className="w-full px-4 py-2.5 bg-muted/30 border border-border rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/50 text-sm"
                  />
                  {errors.email && <p className="text-xs text-destructive">{errors.email.message}</p>}
                </div>

                <div className="space-y-1.5 sm:col-span-2">
                  <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Street Address</label>
                  <input
                    {...register('address')}
                    type="text"
                    placeholder="Flat/House No, Colony, Street"
                    className="w-full px-4 py-2.5 bg-muted/30 border border-border rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/50 text-sm"
                  />
                  {errors.address && <p className="text-xs text-destructive">{errors.address.message}</p>}
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">City</label>
                  <input
                    {...register('city')}
                    type="text"
                    placeholder="Chennai"
                    className="w-full px-4 py-2.5 bg-muted/30 border border-border rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/50 text-sm"
                  />
                  {errors.city && <p className="text-xs text-destructive">{errors.city.message}</p>}
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">State</label>
                  <input
                    {...register('state')}
                    type="text"
                    placeholder="Tamil Nadu"
                    className="w-full px-4 py-2.5 bg-muted/30 border border-border rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/50 text-sm"
                  />
                  {errors.state && <p className="text-xs text-destructive">{errors.state.message}</p>}
                </div>

                <div className="space-y-1.5 sm:col-span-2">
                  <label className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Postal PIN Code</label>
                  <input
                    {...register('zipCode')}
                    type="text"
                    placeholder="600001"
                    className="w-full px-4 py-2.5 bg-muted/30 border border-border rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/50 text-sm"
                  />
                  {errors.zipCode && <p className="text-xs text-destructive">{errors.zipCode.message}</p>}
                </div>
              </div>
            </div>

            {/* Payment Method Card */}
            <div className="bg-card border border-border rounded-2xl p-6 sm:p-8 space-y-6 shadow-sm">
              <div className="flex items-center gap-3 border-b border-border pb-4">
                <CreditCard className="h-5 w-5 text-primary" />
                <h2 className="text-xl font-bold">Payment Option</h2>
              </div>

              {!onlinePaymentsAvailable ? (
                <>
                  {/* Honest Server-Derived Payment Unavailable Notice */}
                  <div
                    role="status"
                    className="p-4 rounded-xl border border-amber-500/30 bg-amber-500/10 flex items-start gap-3 text-xs text-amber-900 dark:text-amber-100"
                  >
                    <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
                    <div className="space-y-1">
                      <p className="font-bold">Online Payment via Razorpay Coming Soon</p>
                      <p className="text-muted-foreground leading-relaxed">
                        {onlinePaymentsUnavailableReason} Rainbow Enterprises accepts online payments only (Cash on Delivery has been discontinued).
                      </p>
                    </div>
                  </div>

                  {/* Disabled preview options */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <label
                      aria-disabled="true"
                      className="flex gap-3 items-start p-4 border border-border rounded-xl opacity-60 cursor-not-allowed bg-muted/20"
                    >
                      <input type="radio" name="payment" disabled className="mt-1" />
                      <div className="space-y-0.5">
                        <span className="font-bold text-sm flex items-center gap-1.5">
                          UPI / Scan QR
                          <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-muted text-muted-foreground">
                            Unavailable
                          </span>
                        </span>
                        <p className="text-xs text-muted-foreground leading-normal">
                          Online UPI payments via Razorpay are not yet active.
                        </p>
                      </div>
                    </label>

                    <label
                      aria-disabled="true"
                      className="flex gap-3 items-start p-4 border border-border rounded-xl opacity-60 cursor-not-allowed bg-muted/20"
                    >
                      <input type="radio" name="payment" disabled className="mt-1" />
                      <div className="space-y-0.5">
                        <span className="font-bold text-sm flex items-center gap-1.5">
                          Credit / Debit Card
                          <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-muted text-muted-foreground">
                            Unavailable
                          </span>
                        </span>
                        <p className="text-xs text-muted-foreground leading-normal">
                          Online card checkout via Razorpay is not yet active.
                        </p>
                      </div>
                    </label>

                    <label
                      aria-disabled="true"
                      className="flex gap-3 items-start p-4 border border-border rounded-xl opacity-60 cursor-not-allowed bg-muted/20 sm:col-span-2"
                    >
                      <input type="radio" name="payment" disabled className="mt-1" />
                      <div className="space-y-0.5">
                        <span className="font-bold text-sm flex items-center gap-1.5">
                          Net Banking &amp; Wallets
                          <span className="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-muted text-muted-foreground">
                            Unavailable
                          </span>
                        </span>
                        <p className="text-xs text-muted-foreground leading-normal">
                          Online Net Banking checkout via Razorpay is not yet active.
                        </p>
                      </div>
                    </label>
                  </div>
                </>
              ) : (
                <div className="space-y-4">
                  <label className="flex gap-3 items-start p-4 border-2 border-primary bg-primary/5 rounded-xl cursor-pointer">
                    <input
                      type="radio"
                      name="payment"
                      checked
                      readOnly
                      className="mt-1 accent-primary"
                    />
                    <div className="space-y-1 flex-1">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-bold text-sm text-foreground">
                          Razorpay Secure Checkout (Online Payment Only)
                        </span>
                        <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                          UPI · Cards · NetBanking · Wallets
                        </span>
                      </div>
                      <p className="text-xs text-muted-foreground leading-relaxed">
                        Complete payment securely via Razorpay. Your order is confirmed only after verified server payment settlement
                        {total !== null ? ` of ₹${total.toFixed(2)}` : ''}.
                      </p>
                    </div>
                  </label>
                </div>
              )}
            </div>
          </div>

          {/* Right: Order Summary */}
          <div className="lg:col-span-5 space-y-6">
            <div className="bg-card border border-border rounded-2xl p-6 shadow-sm space-y-6">
              <div className="flex items-center gap-3 border-b border-border pb-4">
                <ShoppingBag className="h-5 w-5 text-primary" />
                <h2 className="text-xl font-bold">Order Summary</h2>
              </div>

              {/* Items List */}
              <div className="max-h-60 overflow-y-auto pr-1 space-y-4">
                {items.map((item) => (
                  <div key={item.product.id} className="flex gap-3 items-center justify-between text-sm">
                    <div className="flex gap-2.5 items-center">
                      <div className="relative w-12 h-12 rounded-lg bg-muted overflow-hidden flex-shrink-0">
                        {item.product.image_url ? (
                          <Image
                            src={encodePublicAssetPath(item.product.image_url)}
                            alt={item.product.name}
                            fill
                            className="object-cover"
                            sizes="48px"
                          />
                        ) : (
                          <div className="absolute inset-0 bg-gradient-to-br from-[#1e3b26]/5 to-[#b08953]/10 flex items-center justify-center text-[#1e3b26]">
                            <Leaf className="h-4 w-4" />
                          </div>
                        )}
                      </div>
                      <div>
                        <h4 className="font-bold line-clamp-1">{item.product.name}</h4>
                        <span className="text-xs text-muted-foreground">{item.product.weight} × {item.quantity}</span>
                      </div>
                    </div>
                    <span className="font-bold">₹{(item.product.price * item.quantity).toFixed(2)}</span>
                  </div>
                ))}
              </div>

              {/* Promo code block */}
              <div className="pt-4 border-t border-border space-y-2">
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={promoCode}
                    onChange={(e) => setPromoCode(e.target.value)}
                    placeholder="Promo Code (RAINBOW10, WELCOME50)"
                    className="flex-1 px-3 py-2 bg-muted/30 border border-border rounded-xl focus:outline-none focus:ring-1 focus:ring-primary/50 text-xs uppercase font-mono"
                  />
                  <button
                    type="button"
                    disabled={isValidatingCart || rateLimitRemainingSeconds > 0}
                    onClick={() => void handleApplyPromo()}
                    className="bg-secondary text-secondary-foreground text-xs font-black px-4 py-2 rounded-xl hover:bg-secondary/90 transition-colors disabled:opacity-50"
                  >
                    {isValidatingCart ? '...' : 'Apply'}
                  </button>
                </div>
                {activeCoupon && (
                  <div className="flex items-center justify-between text-[11px] bg-emerald-500/10 border border-emerald-500/20 rounded-lg px-2.5 py-1.5 text-emerald-700 dark:text-emerald-300">
                    <span className="font-mono font-bold">
                      {pricingSummary.isVerified
                        ? `Applied: ${activeCoupon}`
                        : `Coupon: ${activeCoupon} (${isRecalculatingCheckout ? 'verifying...' : 'pending verification'})`}
                    </span>
                    <button
                      type="button"
                      onClick={handleRemovePromo}
                      className="font-bold hover:underline cursor-pointer"
                    >
                      Remove
                    </button>
                  </div>
                )}
                {promoError && <p className="text-[11px] font-bold text-destructive">{promoError}</p>}
                {promoSuccess && pricingSummary.isVerified && (
                  <p className="text-[11px] font-bold text-emerald-600 dark:text-emerald-400">{promoSuccess}</p>
                )}
              </div>

              {(syncNotice || syncError || validationError || hasUnavailableItems || isRecalculatingCheckout) && (
                <div className="space-y-2 pt-2">
                  {isRecalculatingCheckout && (
                    <div
                      role="status"
                      className="bg-muted/40 border border-border rounded-xl px-3 py-2 text-xs font-semibold text-muted-foreground flex items-center gap-2"
                    >
                      <RefreshCw className="h-3.5 w-3.5 animate-spin text-primary flex-shrink-0" />
                      <span>Verifying authoritative checkout totals...</span>
                    </div>
                  )}
                  {syncNotice && !syncError && (
                    <div className="bg-primary/5 border border-primary/20 rounded-xl p-3 text-xs font-medium text-foreground flex items-center gap-2">
                      <Sparkles className="h-4 w-4 text-primary flex-shrink-0" />
                      <span>{syncNotice}</span>
                    </div>
                  )}
                  {(syncError || validationError) && (
                    <div
                      role="alert"
                      className="bg-amber-500/10 border border-amber-500/30 rounded-xl p-3 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-800 dark:text-amber-300"
                    >
                      <div className="flex items-center gap-2 font-medium min-w-0">
                        <AlertTriangle className="h-4 w-4 flex-shrink-0" />
                        <span>
                          {validationError || 'Unable to verify live inventory right now.'}{' '}
                          {isRateLimited && rateLimitRemainingSeconds > 0
                            ? `Retry available in ${rateLimitRemainingSeconds}s. `
                            : ''}
                          Cart items preserved.
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          void syncWithSupabase();
                          void validateCheckoutWithServer(appliedCouponCode);
                        }}
                        disabled={isSyncing || isValidatingCart || rateLimitRemainingSeconds > 0}
                        className="inline-flex items-center gap-1 font-bold hover:underline flex-shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        <RefreshCw className={`h-3.5 w-3.5 ${(isSyncing || isValidatingCart) ? 'animate-spin' : ''}`} />
                        {rateLimitRemainingSeconds > 0
                          ? `Retry in ${rateLimitRemainingSeconds}s`
                          : 'Retry'}
                      </button>
                    </div>
                  )}
                  {hasUnavailableItems && (
                    <div className="bg-destructive/10 border border-destructive/25 rounded-xl p-3 text-xs text-destructive font-semibold space-y-1">
                      <div className="flex items-center gap-2">
                        <AlertTriangle className="h-4 w-4 flex-shrink-0" />
                        <span>Some items are unavailable or exceed stock. Please update your cart.</span>
                      </div>
                      {serverValidation?.itemErrors.map((err) => (
                        <p key={`${err.code}-${err.productId}`} className="pl-6 font-medium">
                          • {err.message}
                        </p>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Price Details */}
              <div className="space-y-2 text-sm pt-4 border-t border-border">
                <div className="flex justify-between text-muted-foreground">
                  <span>{pricingSummary.isVerified ? 'Cart Subtotal' : 'Estimated Subtotal'}</span>
                  <span className="font-semibold text-foreground">₹{subtotal.toFixed(2)}</span>
                </div>
                <div className="flex justify-between text-muted-foreground">
                  <span>Delivery Charge</span>
                  <span className="font-semibold text-foreground">
                    {shippingCost === null
                      ? isRecalculatingCheckout
                        ? 'Verifying...'
                        : 'Unverified'
                      : shippingCost === 0
                        ? 'FREE'
                        : `₹${shippingCost.toFixed(2)}`}
                  </span>
                </div>
                {pricingSummary.isVerified && discountAmount > 0 && (
                  <div className="flex justify-between text-emerald-600 dark:text-emerald-400">
                    <span className="flex items-center gap-1">
                      <Sparkles className="h-3.5 w-3.5 fill-current" />
                      Promo Code Discount
                    </span>
                    <span className="font-bold">-₹{discountAmount.toFixed(2)}</span>
                  </div>
                )}
                <div className="flex justify-between text-base font-black pt-3 border-t border-border">
                  <span>Order Total</span>
                  <span className="text-primary text-lg">
                    {total !== null
                      ? `₹${total.toFixed(2)}`
                      : isRecalculatingCheckout
                        ? 'Verifying...'
                        : 'Verification required'}
                  </span>
                </div>
              </div>

              {/* Secure Checkout Badge */}
              <div className="flex gap-2 items-center text-xs text-muted-foreground justify-center py-2 bg-muted/20 border border-border rounded-xl">
                <ShieldCheck className="h-4 w-4 text-emerald-600" />
                <span>SSL Encrypted Secure Transaction</span>
              </div>

              {ambiguousAttemptNotice && !guestSessionBlockedNotice && !unresolvedConflictNotice && (
                <div className="bg-amber-500/10 border border-amber-500/25 rounded-xl p-3 flex items-start gap-2 text-xs text-amber-800 dark:text-amber-200 font-medium">
                  <AlertTriangle className="h-4 w-4 flex-shrink-0 mt-0.5 text-amber-600" />
                  <span>{ambiguousAttemptNotice}</span>
                </div>
              )}

              {(guestSessionBlockedNotice || unresolvedConflictNotice) && (
                <div className="bg-amber-500/10 border border-amber-500/25 rounded-xl p-3 space-y-2 text-xs text-amber-900 dark:text-amber-100 font-medium">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="h-4 w-4 flex-shrink-0 mt-0.5 text-amber-600" />
                    <span>{unresolvedConflictNotice || guestSessionBlockedNotice}</span>
                  </div>
                  <div className="pl-6">
                    <Link
                      href="/contact"
                      className="font-bold underline hover:opacity-80"
                    >
                      Contact Store Support
                    </Link>
                  </div>
                </div>
              )}

              {pendingRazorpaySession && onlinePaymentsAvailable && (
                <div className="bg-primary/5 border border-primary/25 rounded-xl p-3.5 space-y-2.5 text-xs">
                  <div className="flex items-center justify-between gap-2 font-bold text-foreground">
                    <span className="flex items-center gap-1.5">
                      <CheckCircle2 className="h-4 w-4 text-primary shrink-0" />
                      Order {pendingRazorpaySession.order.orderNumber} Reserved
                    </span>
                    <span>₹{(pendingRazorpaySession.razorpay.amountPaise / 100).toFixed(2)}</span>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={isSubmitting || isCancellingOrder}
                      onClick={() => {
                        if (acquireCheckoutSubmitLock()) {
                          void launchRazorpayModal(pendingRazorpaySession);
                        }
                      }}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-primary text-primary-foreground font-semibold hover:bg-primary/90 disabled:opacity-50"
                    >
                      Reopen Payment
                    </button>
                    <button
                      type="button"
                      disabled={isSubmitting || isCancellingOrder}
                      onClick={() => void handleCheckPaymentStatus()}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-background border border-border font-semibold hover:bg-muted/50 disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3 w-3 ${paymentPhase === 'checking_status' ? 'animate-spin' : ''}`} />
                      Check Payment Status
                    </button>
                    <button
                      type="button"
                      disabled={isSubmitting || isCancellingOrder}
                      onClick={() => void handleCancelUnpaidOrder()}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-destructive/30 text-destructive font-semibold hover:bg-destructive/10 disabled:opacity-50"
                    >
                      <XCircle className="h-3 w-3" />
                      {isCancellingOrder ? 'Cancelling...' : 'Cancel Unpaid Order'}
                    </button>
                  </div>
                </div>
              )}

              {paymentStatusNotice && (
                <div className="bg-muted/40 border border-border rounded-xl p-3 flex items-start gap-2 text-xs text-foreground font-medium">
                  <AlertTriangle className="h-4 w-4 flex-shrink-0 mt-0.5 text-primary" />
                  <span>{paymentStatusNotice}</span>
                </div>
              )}

              {submitError && (
                <div className="bg-destructive/10 border border-destructive/25 rounded-xl p-3 space-y-2 text-xs text-destructive font-semibold">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="h-4 w-4 flex-shrink-0 mt-0.5" />
                    <span>{submitError}</span>
                  </div>
                  {requiresSessionRefresh && !guestSessionBlockedNotice && !identityChangedBlock && (
                    <div className="pl-6">
                      <button
                        type="button"
                        onClick={() => void handleRefreshGuestSession()}
                        disabled={isValidatingCart}
                        className="font-bold underline hover:opacity-80 disabled:opacity-50"
                      >
                        Refresh Checkout Session
                      </button>
                    </div>
                  )}
                </div>
              )}

              <Button
                type="submit"
                disabled={
                  !onlinePaymentsAvailable ||
                  !isCheckoutPricingReady ||
                  isSubmitting ||
                  isCancellingOrder ||
                  isValidatingCart ||
                  Boolean(validationError) ||
                  Boolean(guestSessionBlockedNotice) ||
                  identityChangedBlock ||
                  (!user && !guestSessionValid) ||
                  (!canAttemptAmbiguousRecovery &&
                    (hasUnavailableItems ||
                      (serverValidation !== null && serverValidation.itemErrors.length > 0)))
                }
                className="w-full bg-primary hover:bg-primary/95 text-primary-foreground font-semibold py-6 rounded-xl text-base flex items-center justify-center gap-2 shadow-md shadow-primary/25 disabled:opacity-50"
              >
                {!onlinePaymentsAvailable
                  ? isValidatingCart && !serverValidation
                    ? 'Checking Payment Availability...'
                    : 'Online Payments (Razorpay) Unavailable'
                  : paymentPhase === 'verifying'
                    ? 'Verifying Payment...'
                    : paymentPhase === 'checking_status'
                      ? 'Checking Payment Status...'
                      : isSubmitting
                        ? 'Connecting to Razorpay...'
                        : pendingRazorpaySession
                          ? 'Reopen Razorpay Payment'
                          : 'Pay Securely with Razorpay'}
                <ArrowRight className="h-5 w-5" />
              </Button>
            </div>
          </div>
        </form>
      )}
    </div>
  );
}
