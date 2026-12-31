'use client';

import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Truck,
  Search,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
  Loader2,
  XCircle,
  Lock,
  ArrowRight,
  Clock,
  CreditCard,
  ShoppingBag,
} from 'lucide-react';
import {
  extractTrackingViewFromReceipt,
  formatOrderDateTime,
  getOrderStatusBadgeClasses,
  type SafeGuestReceiptTrackingView,
} from '@/lib/account/client';
import type { OrderTrackingView } from '@/lib/account/orders';
import type { OrderReceiptDetail } from '@/lib/checkout/orders';
import { useAuth } from '@/store/useAuth';
import { AuthModal } from '@/components/auth/AuthModal';
import { Button } from '@/components/ui/button';

const STEP_SUBTITLES: Record<(OrderTrackingView['lifecycleSteps'])[number], string> = {
  New: 'Order Received',
  Accepted: 'Confirmed',
  Packed: 'Prepared & Packed',
  Shipped: 'Dispatched',
  Delivered: 'Delivered',
};

interface TrackingResultState {
  scopeKey: string;
  mode: 'authenticated' | 'guest_receipt';
  tracking: SafeGuestReceiptTrackingView;
}

function TrackOrderContent() {
  const searchParams = useSearchParams();
  const initialQueryOrderNumber = (searchParams.get('orderNumber') || '').trim().toUpperCase();

  const { user, isInitialized } = useAuth();
  const [isAuthOpen, setIsAuthOpen] = useState(false);

  const [orderQuery, setOrderQuery] = useState(initialQueryOrderNumber);
  const [isLoading, setIsLoading] = useState(Boolean(initialQueryOrderNumber));
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [guestUnavailableMsg, setGuestUnavailableMsg] = useState<string | null>(null);
  const [resultState, setResultState] = useState<TrackingResultState | null>(null);

  const currentScopeKey = user ? `auth:${user.id}` : `guest:${initialQueryOrderNumber}`;
  const visibleResult =
    resultState && resultState.scopeKey === currentScopeKey ? resultState : null;

  const activeScopeRef = useRef(currentScopeKey);
  const requestSeqRef = useRef(0);
  useEffect(() => {
    activeScopeRef.current = currentScopeKey;
  }, [currentScopeKey]);

  const performAuthenticatedLookup = useCallback(
    async (
      userId: string,
      rawOrderNumber: string,
      signal?: AbortSignal,
      requestId?: number
    ): Promise<void> => {
      const normalized = rawOrderNumber.trim().toUpperCase();
      if (!normalized) {
        setErrorMsg('Please enter your Order Number (e.g. RWB-20261215-F711FD28).');
        setResultState(null);
        return;
      }

      const expectedScope = `auth:${userId}`;
      const response = await fetch('/api/orders/track', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        credentials: 'same-origin',
        signal,
        body: JSON.stringify({ orderNumber: normalized }),
      });

      if (
        signal?.aborted ||
        activeScopeRef.current !== expectedScope ||
        (requestId !== undefined && requestSeqRef.current !== requestId)
      ) {
        return;
      }

      const payload = (await response.json().catch(() => null)) as {
        tracking?: OrderTrackingView;
        error?: string;
      } | null;

      if (
        signal?.aborted ||
        activeScopeRef.current !== expectedScope ||
        (requestId !== undefined && requestSeqRef.current !== requestId)
      ) {
        return;
      }

      if (response.status === 401) {
        setResultState(null);
        setErrorMsg('Your sign-in session has expired. Please sign in again to track this order.');
        return;
      }

      if (!response.ok || !payload?.tracking) {
        throw new Error(payload?.error || 'Order not found for your signed-in account.');
      }

      setErrorMsg(null);
      setGuestUnavailableMsg(null);
      setResultState({
        scopeKey: expectedScope,
        mode: 'authenticated',
        tracking: {
          ...payload.tracking,
          hasLiveUpdatedTimestamp: true,
        },
      });
    },
    []
  );

  const performGuestReceiptLookup = useCallback(
    async (
      rawOrderNumber: string,
      signal?: AbortSignal,
      requestId?: number
    ): Promise<void> => {
      const normalized = rawOrderNumber.trim().toUpperCase();
      if (!normalized) return;

      const expectedScope = `guest:${normalized}`;
      const params = new URLSearchParams({ orderNumber: normalized });
      const response = await fetch(`/api/checkout/order-confirmation?${params.toString()}`, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'same-origin',
        signal,
      });

      if (
        signal?.aborted ||
        activeScopeRef.current !== expectedScope ||
        (requestId !== undefined && requestSeqRef.current !== requestId)
      ) {
        return;
      }

      const payload = (await response.json().catch(() => null)) as {
        order?: OrderReceiptDetail;
        error?: string;
      } | null;

      if (
        signal?.aborted ||
        activeScopeRef.current !== expectedScope ||
        (requestId !== undefined && requestSeqRef.current !== requestId)
      ) {
        return;
      }

      if (response.status === 401 || response.status === 403 || response.status === 404) {
        setResultState(null);
        setErrorMsg(null);
        setGuestUnavailableMsg(
          'Your temporary browser receipt session has expired or is unavailable, and public guest order verification is currently disabled. Please sign in if you ordered with an account, or contact support for assistance.'
        );
        return;
      }

      if (!response.ok || !payload?.order) {
        throw new Error(
          payload?.error || 'Unable to check post-checkout receipt status right now.'
        );
      }

      const sanitized = extractTrackingViewFromReceipt(payload.order);
      setErrorMsg(null);
      setGuestUnavailableMsg(null);
      setResultState({
        scopeKey: expectedScope,
        mode: 'guest_receipt',
        tracking: sanitized,
      });
    },
    []
  );

  const trackAuthenticatedOrder = useCallback(
    async (rawOrderNumber: string) => {
      if (!user) return;
      const normalized = rawOrderNumber.trim().toUpperCase();
      if (!normalized) {
        setErrorMsg('Please enter your Order Number (e.g. RWB-20261215-F711FD28).');
        setResultState(null);
        return;
      }

      const requestId = ++requestSeqRef.current;
      const expectedScope = `auth:${user.id}`;
      setIsLoading(true);
      setErrorMsg(null);
      setGuestUnavailableMsg(null);

      try {
        await performAuthenticatedLookup(user.id, normalized, undefined, requestId);
      } catch (error) {
        if (activeScopeRef.current !== expectedScope || requestSeqRef.current !== requestId) {
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Unable to check order status right now.';
        setResultState(null);
        setErrorMsg(message);
      } finally {
        if (requestSeqRef.current === requestId) {
          setIsLoading(false);
        }
      }
    },
    [user, performAuthenticatedLookup]
  );

  const trackGuestReceiptOrder = useCallback(
    async (rawOrderNumber: string) => {
      const normalized = rawOrderNumber.trim().toUpperCase();
      if (!normalized) return;

      const requestId = ++requestSeqRef.current;
      const expectedScope = `guest:${normalized}`;
      setIsLoading(true);
      setErrorMsg(null);
      setGuestUnavailableMsg(null);

      try {
        await performGuestReceiptLookup(normalized, undefined, requestId);
      } catch (error) {
        if (activeScopeRef.current !== expectedScope || requestSeqRef.current !== requestId) {
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Unable to check order status right now.';
        setResultState(null);
        setErrorMsg(message);
      } finally {
        if (requestSeqRef.current === requestId) {
          setIsLoading(false);
        }
      }
    },
    [performGuestReceiptLookup]
  );

  // Automatically load initial tracking view when URL supplies ?orderNumber=...
  useEffect(() => {
    if (!isInitialized || !initialQueryOrderNumber) {
      return;
    }

    let active = true;
    const controller = new AbortController();
    const requestId = ++requestSeqRef.current;

    const runInitialLookup = async () => {
      try {
        if (user) {
          await performAuthenticatedLookup(
            user.id,
            initialQueryOrderNumber,
            controller.signal,
            requestId
          );
        } else {
          await performGuestReceiptLookup(
            initialQueryOrderNumber,
            controller.signal,
            requestId
          );
        }
      } catch (error) {
        if (!active || (error instanceof Error && error.name === 'AbortError')) {
          return;
        }
        if (requestSeqRef.current !== requestId) return;
        const message =
          error instanceof Error ? error.message : 'Unable to check order status right now.';
        setResultState(null);
        setErrorMsg(message);
      } finally {
        if (active && requestSeqRef.current === requestId) {
          setIsLoading(false);
        }
      }
    };

    void runInitialLookup();

    return () => {
      active = false;
      controller.abort();
    };
  }, [
    isInitialized,
    initialQueryOrderNumber,
    user,
    performAuthenticatedLookup,
    performGuestReceiptLookup,
  ]);

  const handleAuthenticatedSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await trackAuthenticatedOrder(orderQuery);
  };

  const handleRefresh = async () => {
    const activeOrderNumber = visibleResult?.tracking.orderNumber || orderQuery || initialQueryOrderNumber;
    if (!activeOrderNumber) return;

    if (user) {
      await trackAuthenticatedOrder(activeOrderNumber);
    } else {
      await trackGuestReceiptOrder(activeOrderNumber);
    }
  };

  const tracked = visibleResult?.tracking ?? null;

  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-12 space-y-10 overflow-x-hidden">
      {/* Page Header */}
      <div className="text-center space-y-3 max-w-xl mx-auto">
        <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-primary/10 text-primary text-xs font-bold uppercase tracking-wider">
          <Truck className="h-4 w-4" />
          Live Order Tracking
        </div>
        <h1 className="text-3xl sm:text-4xl font-brand font-black text-[#1e3b26] tracking-tight">
          Track Your{' '}
          <span className="font-serif-elegant italic font-normal text-[#b08953]">Order</span>
        </h1>
        <p className="text-muted-foreground text-sm">
          {user
            ? 'Enter your Order Number below to view real-time fulfillment status for your signed-in account.'
            : 'Signed-in customers can track account orders anytime. Guest tracking is supported for recent authorized checkouts in this browser.'}
        </p>
      </div>

      {/* Loading Auth Initialization */}
      {!isInitialized && (
        <div className="bg-card border border-border rounded-3xl p-8 max-w-2xl mx-auto flex flex-col items-center gap-3 text-sm text-muted-foreground">
          <Loader2 className="h-7 w-7 animate-spin text-primary" />
          <span>Initializing order tracking...</span>
        </div>
      )}

      {/* Authenticated Owner Tracking Form */}
      {isInitialized && user && (
        <div className="bg-card border border-border rounded-3xl p-5 sm:p-8 shadow-sm max-w-2xl mx-auto space-y-4">
          <form onSubmit={handleAuthenticatedSubmit} className="flex flex-col sm:flex-row gap-3">
            <div className="relative flex-1 min-w-0">
              <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 h-5 w-5 text-muted-foreground" />
              <input
                type="text"
                placeholder="e.g. RWB-20261215-F711FD28"
                value={orderQuery}
                disabled={isLoading}
                onChange={(e) => setOrderQuery(e.target.value)}
                aria-label="Order Number"
                className="w-full pl-11 pr-4 py-3.5 bg-muted/30 border border-border rounded-2xl text-sm focus:outline-none focus:ring-2 focus:ring-primary/40 font-mono"
              />
            </div>
            <Button
              type="submit"
              disabled={isLoading}
              className="bg-primary hover:bg-primary/95 text-primary-foreground font-bold px-7 py-3.5 rounded-2xl text-sm shadow-md flex items-center justify-center gap-2 shrink-0"
            >
              {isLoading ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Checking...
                </>
              ) : (
                <>
                  Track Order
                  <ArrowRight className="h-4 w-4" />
                </>
              )}
            </Button>
          </form>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>Signed in as {user.email}</span>
            <Link href="/dashboard" className="text-primary font-bold hover:underline">
              View All My Orders
            </Link>
          </div>

          {errorMsg && (
            <div
              role="alert"
              className="p-3.5 bg-destructive/10 border border-destructive/20 rounded-xl flex items-start gap-2 text-destructive text-xs font-semibold"
            >
              <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}
        </div>
      )}

      {/* Guest Info / Unavailable State (never renders a broken verification form) */}
      {isInitialized && !user && !visibleResult && (
        <div className="bg-card border border-border rounded-3xl p-6 sm:p-8 shadow-sm max-w-2xl mx-auto space-y-5">
          {isLoading ? (
            <div className="py-6 flex flex-col items-center gap-3 text-sm text-muted-foreground">
              <Loader2 className="h-7 w-7 animate-spin text-primary" />
              <span>Verifying your recent checkout receipt...</span>
            </div>
          ) : (
            <>
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 rounded-full bg-primary/10 text-primary flex items-center justify-center shrink-0">
                  <Lock className="h-5 w-5" />
                </div>
                <div className="space-y-1.5">
                  <h2 className="text-base font-bold text-foreground">
                    {guestUnavailableMsg
                      ? 'Receipt Session Unavailable'
                      : 'Sign In to Track Account Orders'}
                  </h2>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    {guestUnavailableMsg ||
                      'Public guest order lookup by email and phone is temporarily unavailable while distributed security protections are pending. If you placed an order while signed in, please sign in to view live order updates. Guest checkout customers can open Track Shipment directly from their order confirmation page in the same browser.'}
                  </p>
                </div>
              </div>

              {errorMsg && (
                <div
                  role="alert"
                  className="p-3 bg-destructive/10 border border-destructive/20 rounded-xl flex items-start gap-2 text-destructive text-xs font-semibold"
                >
                  <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                  <span>{errorMsg}</span>
                </div>
              )}

              <div className="flex flex-wrap gap-3 pt-1">
                <Button
                  type="button"
                  onClick={() => setIsAuthOpen(true)}
                  className="bg-primary hover:bg-primary/95 text-primary-foreground font-bold rounded-xl text-xs px-5"
                >
                  Sign In to Track Orders
                </Button>
                <Link
                  href="/contact"
                  className="inline-flex items-center justify-center rounded-xl border border-border bg-background hover:bg-muted font-bold text-xs px-5 py-2.5 transition-colors"
                >
                  Contact Support
                </Link>
              </div>
            </>
          )}
        </div>
      )}

      {/* Live Tracking Result Display */}
      <AnimatePresence>
        {tracked && (
          <motion.div
            initial={{ opacity: 0, y: 15 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 15 }}
            className="bg-card border border-border rounded-3xl p-5 sm:p-8 shadow-md space-y-8"
          >
            {/* Header info */}
            <div className="flex flex-wrap justify-between items-start gap-4 border-b border-border pb-6">
              <div className="space-y-1 min-w-0">
                <span className="text-xs font-bold text-muted-foreground uppercase tracking-wider">
                  Order Number
                </span>
                <h2 className="text-xl sm:text-2xl font-black font-mono text-primary break-all">
                  {tracked.orderNumber}
                </h2>
                <p className="text-xs text-muted-foreground flex items-center gap-1.5">
                  <Clock className="h-3.5 w-3.5 shrink-0" />
                  <span>Placed on {formatOrderDateTime(tracked.createdAt)}</span>
                </p>
                {tracked.hasLiveUpdatedTimestamp && (
                  <p className="text-xs text-muted-foreground">
                    Last Updated: {formatOrderDateTime(tracked.updatedAt)}
                  </p>
                )}
              </div>

              <div className="flex flex-col items-start sm:items-end gap-2">
                <span
                  className={`inline-flex items-center px-3.5 py-1.5 rounded-full font-bold border text-xs ${getOrderStatusBadgeClasses(
                    tracked.status
                  )}`}
                >
                  {tracked.status}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={isLoading}
                  onClick={handleRefresh}
                  className="rounded-xl text-xs font-bold gap-1.5"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${isLoading ? 'animate-spin' : ''}`} />
                  Refresh Status
                </Button>
              </div>
            </div>

            {/* Cancelled State Banner vs Normal Lifecycle Stepper */}
            {tracked.isCancelled ? (
              <div
                role="status"
                className="p-5 rounded-2xl bg-destructive/10 border border-destructive/20 flex items-start gap-3"
              >
                <XCircle className="h-6 w-6 text-destructive shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <h3 className="text-sm font-bold text-destructive">Order Cancelled</h3>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    This order has been marked as Cancelled. If you have questions about cancellation or refund status, please contact our customer care team with your order number.
                  </p>
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                  Fulfillment Progress
                </h3>

                <div className="relative">
                  {/* Connecting Line */}
                  <div className="hidden sm:block absolute top-5 left-8 right-8 h-1 bg-muted rounded-full">
                    <div
                      className="h-full bg-primary rounded-full transition-all duration-700"
                      style={{
                        width: `${
                          (Math.max(0, tracked.currentStepIndex) /
                            (tracked.lifecycleSteps.length - 1)) *
                          100
                        }%`,
                      }}
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-5 gap-4 relative z-10">
                    {tracked.lifecycleSteps.map((step, idx) => {
                      const isDone = idx <= tracked.currentStepIndex;
                      const isCurrent = idx === tracked.currentStepIndex;

                      return (
                        <div
                          key={step}
                          className="flex sm:flex-col items-center sm:text-center gap-3 sm:gap-2"
                        >
                          <div
                            className={`w-10 h-10 rounded-full flex items-center justify-center font-bold text-xs transition-colors shrink-0 ${
                              isDone
                                ? 'bg-primary text-primary-foreground shadow-md'
                                : 'bg-muted border border-border text-muted-foreground'
                            }`}
                          >
                            {isDone ? <CheckCircle2 className="h-5 w-5" /> : idx + 1}
                          </div>
                          <div>
                            <p
                              className={`text-xs font-bold uppercase tracking-wider ${
                                isCurrent ? 'text-primary' : 'text-foreground'
                              }`}
                            >
                              {step}
                            </p>
                            <p className="text-[10px] text-muted-foreground">
                              {STEP_SUBTITLES[step]}
                            </p>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}

            {/* Payment & Summary Meta (privacy-minimized: never displays guest address/phone/email) */}
            <div className="bg-muted/20 border border-border rounded-2xl p-5 grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
              <div className="space-y-1">
                <span className="text-muted-foreground uppercase font-bold tracking-wider flex items-center gap-1.5">
                  <CreditCard className="h-3.5 w-3.5 text-primary" /> Payment Summary
                </span>
                <p className="font-bold text-foreground text-sm uppercase">
                  {tracked.paymentMethod} •{' '}
                  <span
                    className={
                      tracked.paymentStatus === 'paid'
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-amber-600 dark:text-amber-400'
                    }
                  >
                    {tracked.paymentStatus}
                  </span>
                </p>
              </div>

              <div className="space-y-1">
                <span className="text-muted-foreground uppercase font-bold tracking-wider flex items-center gap-1.5">
                  <ShoppingBag className="h-3.5 w-3.5 text-primary" /> Order Total
                </span>
                <p className="font-black font-mono text-primary text-sm">
                  ₹{tracked.totalAmount.toFixed(2)}{' '}
                  <span className="font-normal text-xs text-muted-foreground">
                    ({tracked.itemCount} {tracked.itemCount === 1 ? 'item' : 'items'})
                  </span>
                </p>
              </div>
            </div>

            {/* Order Items */}
            <div className="space-y-3">
              <h3 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                Items in This Order
              </h3>
              <div className="divide-y divide-border/60 border border-border rounded-2xl overflow-hidden bg-card">
                {tracked.items.map((item, idx) => (
                  <div
                    key={`${item.productName}-${idx}`}
                    className="p-3.5 flex flex-wrap justify-between items-center gap-2 text-sm"
                  >
                    <div className="min-w-0 flex-1">
                      <span className="font-semibold break-words">{item.productName}</span>
                      <span className="block text-xs text-muted-foreground font-mono">
                        {item.weight ? `${item.weight} • ` : ''}Qty: {item.quantity}
                      </span>
                    </div>
                    <span className="font-mono font-bold text-sm shrink-0">
                      ₹{(item.productPrice * item.quantity).toFixed(2)}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            {/* Footer / Support Link */}
            <div className="pt-3 flex flex-wrap justify-between items-center gap-3 text-xs text-muted-foreground border-t border-border">
              <span>
                Need help with your order? Reach our West Mambalam depot or send a message with your order number.
              </span>
              <div className="flex flex-wrap gap-3">
                <Link
                  href={`/order-confirmation?orderNumber=${encodeURIComponent(tracked.orderNumber)}`}
                  className="text-primary font-bold hover:underline"
                >
                  View Receipt
                </Link>
                <Link href="/contact" className="text-primary font-bold hover:underline">
                  Contact Customer Care
                </Link>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <AuthModal isOpen={isAuthOpen} onClose={() => setIsAuthOpen(false)} />
    </div>
  );
}

export default function TrackOrderPage() {
  return (
    <Suspense
      fallback={
        <div className="max-w-4xl mx-auto px-4 py-20 text-center text-sm font-bold text-muted-foreground">
          Loading order tracking...
        </div>
      }
    >
      <TrackOrderContent />
    </Suspense>
  );
}
