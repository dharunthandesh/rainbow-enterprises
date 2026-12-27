'use client';

import React, { useState, useEffect, useCallback, useMemo, useSyncExternalStore } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { motion } from 'framer-motion';
import { 
  ShoppingBag, 
  Trash2, 
  Plus, 
  Minus, 
  ArrowRight, 
  Sparkles, 
  ShieldCheck, 
  Truck, 
  ChevronRight,
  ArrowLeft,
  AlertTriangle,
  RefreshCw,
  Leaf
} from 'lucide-react';
import {
  useCart,
  isProductAvailable,
  getAvailableStock,
  formatCartSyncNotice,
} from '@/store/useCart';
import {
  FREE_DELIVERY_THRESHOLD,
  STANDARD_SHIPPING_FEE,
  type CheckoutValidationResult,
} from '@/lib/checkout/pricing';
import { encodePublicAssetPath } from '@/lib/products';
import { Button } from '@/components/ui/button';

const emptySubscribe = () => () => {};

export default function CartPage() {
  const isClient = useSyncExternalStore(emptySubscribe, () => true, () => false);
  const {
    items: storeItems,
    appliedCouponCode,
    isSyncing,
    syncError,
    updateQuantity,
    removeItem,
    setAppliedCouponCode,
    clearCart,
    syncWithSupabase,
    getCartSubtotal,
    getCartCount,
  } = useCart();
  const items = useMemo(() => (isClient ? storeItems : []), [isClient, storeItems]);
  const [promoCode, setPromoCode] = useState('');
  const [promoMessage, setPromoMessage] = useState<{ text: string; isError: boolean } | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [serverValidation, setServerValidation] = useState<CheckoutValidationResult | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [isValidating, setIsValidating] = useState(false);

  const itemsPayloadKey = JSON.stringify(
    items.map((item) => ({ productId: item.product.id, quantity: item.quantity }))
  );

  const runServerValidation = useCallback(
    async (couponToValidate: string | null) => {
      if (items.length === 0) {
        setServerValidation(null);
        setValidationError(null);
        return null;
      }

      setIsValidating(true);
      setValidationError(null);
      try {
        const response = await fetch('/api/checkout/validate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: items.map((item) => ({
              productId: item.product.id,
              quantity: item.quantity,
            })),
            couponCode: couponToValidate,
          }),
        });
        const body = (await response.json().catch(() => null)) as
          | (CheckoutValidationResult & { error?: string })
          | null;

        if (!response.ok || !body) {
          throw new Error(body?.error || 'Unable to verify server pricing right now.');
        }

        setServerValidation(body);
        return body;
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Unable to verify server pricing right now.';
        setValidationError(message);
        return null;
      } finally {
        setIsValidating(false);
      }
    },
    [items]
  );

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

  // Revalidate authoritative server pricing & coupon whenever cart items or applied coupon change
  useEffect(() => {
    if (!isClient) return;
    const parsedItems = JSON.parse(itemsPayloadKey) as Array<{ productId: string; quantity: number }>;
    if (parsedItems.length === 0) return;

    let active = true;
    fetch('/api/checkout/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: parsedItems,
        couponCode: appliedCouponCode,
      }),
    })
      .then(async (response) => {
        const body = (await response.json().catch(() => null)) as
          | (CheckoutValidationResult & { error?: string })
          | null;
        if (!active) return;
        if (!response.ok || !body) {
          throw new Error(body?.error || 'Unable to verify server pricing right now.');
        }
        setServerValidation(body);
        setValidationError(null);
        if (appliedCouponCode && body.couponError) {
          setAppliedCouponCode(null);
          setPromoMessage({ text: body.couponError, isError: true });
        }
      })
      .catch((err) => {
        if (!active) return;
        const message =
          err instanceof Error ? err.message : 'Unable to verify server pricing right now.';
        setValidationError(message);
      });

    return () => {
      active = false;
    };
  }, [isClient, itemsPayloadKey, appliedCouponCode, setAppliedCouponCode]);

  const resetPromoIfCartEmpty = (nextItemCount: number) => {
    if (nextItemCount <= 0) {
      setAppliedCouponCode(null);
      setPromoMessage(null);
      setServerValidation(null);
    }
  };

  const handleClearCart = () => {
    clearCart();
    setPromoMessage(null);
    setServerValidation(null);
    setValidationError(null);
  };

  const handleRemoveItem = (productId: string) => {
    const remainingCount = items.filter((item) => item.product.id !== productId).length;
    removeItem(productId);
    resetPromoIfCartEmpty(remainingCount);
  };

  const handleUpdateQuantity = (productId: string, nextQuantity: number) => {
    if (Math.floor(Number(nextQuantity)) <= 0) {
      handleRemoveItem(productId);
      return;
    }
    updateQuantity(productId, nextQuantity);
  };

  const activePromoMessage = items.length > 0 ? promoMessage : null;
  const cartCount = isClient ? getCartCount() : 0;

  const fallbackSubtotal = isClient ? getCartSubtotal() : 0;
  const subtotal = serverValidation ? serverValidation.subtotal : fallbackSubtotal;
  const promoDiscount =
    subtotal <= 0 ? 0 : serverValidation ? serverValidation.couponDiscount : 0;
  const freeShippingThreshold = serverValidation
    ? serverValidation.freeDeliveryThreshold
    : FREE_DELIVERY_THRESHOLD;
  const amountNeededForFreeShipping = serverValidation
    ? serverValidation.amountForFreeDelivery
    : Math.max(0, freeShippingThreshold - subtotal);
  const shippingFee = serverValidation
    ? serverValidation.shippingCost
    : subtotal >= freeShippingThreshold || subtotal === 0
      ? 0
      : STANDARD_SHIPPING_FEE;
  const total = serverValidation
    ? serverValidation.total
    : Math.max(0, subtotal + shippingFee - promoDiscount);
  const activeCoupon = serverValidation?.appliedCouponCode || appliedCouponCode;
  const hasServerItemErrors = Boolean(serverValidation && serverValidation.itemErrors.length > 0);
  const hasUnavailableItems =
    items.some((item) => !isProductAvailable(item.product)) || hasServerItemErrors;
  const hasAvailableItems = items.some((item) => isProductAvailable(item.product));

  const handleApplyPromo = async () => {
    setPromoMessage(null);
    const normalized = promoCode.trim().toUpperCase();
    if (!normalized) {
      setAppliedCouponCode(null);
      setPromoMessage({ text: 'Please enter a coupon code.', isError: true });
      return;
    }

    const result = await runServerValidation(normalized);
    if (!result) {
      setPromoMessage({
        text: 'Unable to validate coupon right now. Your cart has been preserved.',
        isError: true,
      });
      return;
    }

    if (result.couponError || !result.appliedCouponCode) {
      setAppliedCouponCode(null);
      setPromoMessage({
        text: result.couponError || 'Invalid coupon code.',
        isError: true,
      });
      return;
    }

    setAppliedCouponCode(result.appliedCouponCode);
    setPromoCode('');
    setPromoMessage({
      text: `Success! Coupon ${result.appliedCouponCode} applied (−₹${result.couponDiscount.toFixed(2)}).`,
      isError: false,
    });
  };

  const handleRemovePromo = () => {
    setAppliedCouponCode(null);
    setPromoMessage(null);
    void runServerValidation(null);
  };

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-10 space-y-10">
      {/* Breadcrumb and Page Title */}
      <div className="space-y-2">
        <h1 className="text-3xl font-brand font-black text-[#1e3b26] tracking-tight">
          Shopping <span className="font-serif-elegant italic font-normal text-[#b08953]">Cart</span>
        </h1>
        <div className="flex items-center gap-2 text-xs sm:text-sm text-muted-foreground">
          <Link href="/" className="hover:text-primary">Home</Link>
          <ChevronRight className="h-3.5 w-3.5" />
          <Link href="/shop" className="hover:text-primary">Shop</Link>
          <ChevronRight className="h-3.5 w-3.5" />
          <span className="font-semibold text-foreground">Cart</span>
        </div>
      </div>

      {items.length === 0 ? (
        <div className="bg-card border border-border rounded-3xl p-12 text-center max-w-lg mx-auto space-y-6 shadow-sm">
          <div className="w-20 h-20 bg-muted/60 rounded-full flex items-center justify-center mx-auto text-muted-foreground">
            <ShoppingBag className="h-10 w-10" />
          </div>
          <div className="space-y-2">
            <h2 className="text-2xl font-bold text-foreground">Your cart is empty</h2>
            <p className="text-sm text-muted-foreground">
              Looks like you haven&apos;t added any natural organic products to your basket yet.
            </p>
          </div>
          <Link href="/shop">
            <Button className="bg-primary hover:bg-primary/95 text-primary-foreground font-bold px-8 py-6 rounded-2xl shadow-md">
              Start Shopping
            </Button>
          </Link>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
          {/* Left Column: Items List */}
          <div className="lg:col-span-8 space-y-6">
            {/* Free Shipping Alert Bar */}
            <div className="bg-emerald-500/10 border border-emerald-500/20 rounded-2xl p-4 space-y-2">
              <div className="flex items-center justify-between text-xs font-bold">
                <span className="flex items-center gap-1.5 text-emerald-800 dark:text-emerald-300">
                  <Truck className="h-4 w-4" />
                  {amountNeededForFreeShipping === 0
                    ? '🎉 You unlocked FREE Shipping on this order!'
                    : `Add ₹${amountNeededForFreeShipping.toFixed(0)} more to unlock FREE Delivery!`}
                </span>
                <span className="text-emerald-700 dark:text-emerald-400 font-mono">
                  {Math.min(100, Math.round((subtotal / freeShippingThreshold) * 100))}%
                </span>
              </div>
              <div className="w-full h-2 bg-emerald-500/20 rounded-full overflow-hidden">
                <div 
                  className="h-full bg-emerald-600 rounded-full transition-all duration-500"
                  style={{ width: `${Math.min(100, (subtotal / freeShippingThreshold) * 100)}%` }}
                />
              </div>
            </div>

            {/* Sync Status / Availability Warnings */}
            {syncError && (
              <div className="bg-amber-500/10 border border-amber-500/30 rounded-2xl p-4 flex items-center justify-between gap-3 text-xs text-amber-800 dark:text-amber-300">
                <div className="flex items-center gap-2 font-medium">
                  <AlertTriangle className="h-4 w-4 flex-shrink-0" />
                  <span>Unable to refresh live inventory right now. Your saved cart items have been preserved.</span>
                </div>
                <button
                  type="button"
                  onClick={() => void syncWithSupabase()}
                  disabled={isSyncing}
                  className="inline-flex items-center gap-1 font-bold hover:underline flex-shrink-0 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
                  Retry
                </button>
              </div>
            )}

            {syncNotice && !syncError && (
              <div className="bg-primary/5 border border-primary/20 rounded-2xl p-3.5 text-xs font-medium text-foreground flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-primary flex-shrink-0" />
                <span>{syncNotice}</span>
              </div>
            )}

            {validationError && !syncError && (
              <div className="bg-amber-500/10 border border-amber-500/30 rounded-2xl p-4 flex items-center justify-between gap-3 text-xs text-amber-800 dark:text-amber-300">
                <div className="flex items-center gap-2 font-medium">
                  <AlertTriangle className="h-4 w-4 flex-shrink-0" />
                  <span>{validationError} Your cart items are preserved.</span>
                </div>
                <button
                  type="button"
                  onClick={() => void runServerValidation(appliedCouponCode)}
                  disabled={isValidating}
                  className="inline-flex items-center gap-1 font-bold hover:underline flex-shrink-0 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${isValidating ? 'animate-spin' : ''}`} />
                  Retry
                </button>
              </div>
            )}

            {hasUnavailableItems && (
              <div className="bg-destructive/10 border border-destructive/25 rounded-2xl p-4 text-xs text-destructive font-semibold space-y-1">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="h-4 w-4 flex-shrink-0" />
                  <span>Some items in your cart are currently unavailable or exceed available stock. Please adjust or remove them to proceed to checkout.</span>
                </div>
                {serverValidation?.itemErrors.map((err) => (
                  <p key={`${err.code}-${err.productId}`} className="pl-6 font-medium">
                    • {err.message}
                  </p>
                ))}
              </div>
            )}

            {/* Cart Items Table */}
            <div className="bg-card border border-border rounded-3xl overflow-hidden shadow-sm">
              <div className="p-4 sm:p-6 border-b border-border flex justify-between items-center">
                <h2 className="text-base font-bold text-foreground">
                  Products in Your Cart ({cartCount})
                </h2>
                <button
                  onClick={handleClearCart}
                  className="text-xs text-destructive hover:underline font-bold"
                >
                  Clear Cart
                </button>
              </div>

              <div className="divide-y divide-border/60">
                {items.map((item) => {
                  const availableStock = getAvailableStock(item.product);
                  const isUnavailable = !isProductAvailable(item.product);
                  const isInactive = item.product.is_active === false;
                  const isAtStockLimit = isUnavailable || item.quantity >= availableStock;

                  return (
                    <motion.div
                      key={item.product.id}
                      layout
                      className={`p-4 sm:p-6 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 ${
                        isUnavailable ? 'bg-muted/30 opacity-85' : ''
                      }`}
                    >
                      {/* Item Details */}
                      <div className="flex items-center gap-4">
                        <div className="relative w-20 h-20 rounded-2xl bg-muted overflow-hidden flex-shrink-0 border border-border">
                          {item.product.image_url ? (
                            <Image
                              src={encodePublicAssetPath(item.product.image_url)}
                              alt={item.product.name}
                              fill
                              className={`object-cover ${isUnavailable ? 'grayscale' : ''}`}
                              sizes="80px"
                            />
                          ) : (
                            <div className="absolute inset-0 bg-gradient-to-br from-[#1e3b26]/5 to-[#b08953]/10 flex items-center justify-center text-[#1e3b26]">
                              <Leaf className="h-5 w-5" />
                            </div>
                          )}
                        </div>
                        <div className="space-y-1">
                          <Link href={`/shop/${item.product.slug}`} className="font-bold text-foreground text-sm sm:text-base hover:text-primary transition-colors line-clamp-1">
                            {item.product.name}
                          </Link>
                          <p className="text-xs text-muted-foreground font-medium">
                            Pack size: <span className="font-bold text-foreground">{item.product.weight}</span>
                          </p>
                          <p className="text-xs font-mono font-bold text-primary">
                            ₹{item.product.price.toFixed(2)} each
                          </p>
                          {isUnavailable ? (
                            <p className="inline-flex items-center gap-1 text-[11px] font-bold text-destructive bg-destructive/10 px-2 py-0.5 rounded-full">
                              <AlertTriangle className="h-3 w-3" />
                              {isInactive ? 'Unavailable (Product no longer active)' : 'Out of Stock'}
                            </p>
                          ) : item.quantity >= availableStock ? (
                            <p className="text-[11px] font-semibold text-amber-700 dark:text-amber-400">
                              Max available stock reached ({availableStock} in stock)
                            </p>
                          ) : availableStock <= 5 ? (
                            <p className="text-[11px] font-semibold text-amber-700 dark:text-amber-400">
                              Only {availableStock} left in stock
                            </p>
                          ) : null}
                        </div>
                      </div>

                      {/* Quantity & Controls */}
                      <div className="flex items-center justify-between w-full sm:w-auto gap-6">
                        <div className="flex items-center border border-border rounded-xl bg-muted/20 p-1">
                          <button
                            onClick={() => handleUpdateQuantity(item.product.id, item.quantity - 1)}
                            aria-label="Decrease quantity"
                            className="w-7 h-7 rounded-lg flex items-center justify-center hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
                          >
                            <Minus className="h-3 w-3" />
                          </button>
                          <span className="w-8 text-center text-xs font-black font-mono">
                            {item.quantity}
                          </span>
                          <button
                            onClick={() => handleUpdateQuantity(item.product.id, item.quantity + 1)}
                            disabled={isAtStockLimit}
                            aria-label="Increase quantity"
                            title={
                              isUnavailable
                                ? 'Unavailable product cannot be increased'
                                : isAtStockLimit
                                  ? `Maximum available stock (${availableStock}) reached`
                                  : 'Increase quantity'
                            }
                            className="w-7 h-7 rounded-lg flex items-center justify-center hover:bg-muted text-muted-foreground hover:text-foreground transition-colors disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                          >
                            <Plus className="h-3 w-3" />
                          </button>
                        </div>

                        <div className="text-right">
                          {isUnavailable ? (
                            <p className="font-bold text-xs text-destructive uppercase tracking-wide">
                              Unavailable
                            </p>
                          ) : (
                            <p className="font-black text-sm sm:text-base text-foreground font-mono">
                              ₹{(item.product.price * item.quantity).toFixed(2)}
                            </p>
                          )}
                        </div>

                        <button
                          onClick={() => handleRemoveItem(item.product.id)}
                          className="text-muted-foreground hover:text-destructive p-2 rounded-xl transition-colors"
                          title="Remove item"
                          aria-label={`Remove ${item.product.name}`}
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    </motion.div>
                  );
                })}
              </div>
            </div>

            <div className="flex justify-between items-center pt-2">
              <Link href="/shop" className="inline-flex items-center gap-2 text-xs font-bold text-primary hover:underline">
                <ArrowLeft className="h-4 w-4" /> Continue Shopping
              </Link>
            </div>
          </div>

          {/* Right Column: Order Summary & Checkout */}
          <div className="lg:col-span-4 space-y-6">
            <div className="bg-card border border-border rounded-3xl p-6 shadow-sm space-y-6">
              <h3 className="text-lg font-bold text-foreground border-b border-border pb-3">
                Order Summary
              </h3>

              {/* Promo code form */}
              <div className="space-y-2">
                <label className="text-xs font-bold text-muted-foreground uppercase tracking-wider">
                  Discount Coupon
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={promoCode}
                    onChange={(e) => setPromoCode(e.target.value)}
                    placeholder="Enter RAINBOW10 or WELCOME50"
                    className="flex-1 px-3 py-2.5 bg-muted/30 border border-border rounded-xl text-xs uppercase font-mono tracking-wider focus:outline-none focus:ring-1 focus:ring-primary/50"
                  />
                  <Button
                    type="button"
                    disabled={isValidating}
                    onClick={() => void handleApplyPromo()}
                    className="bg-secondary text-secondary-foreground text-xs font-bold px-4 rounded-xl"
                  >
                    {isValidating ? '...' : 'Apply'}
                  </Button>
                </div>

                {activeCoupon && (
                  <div className="flex items-center justify-between text-[11px] bg-emerald-500/10 border border-emerald-500/20 rounded-lg px-2.5 py-1.5 text-emerald-700 dark:text-emerald-300">
                    <span className="font-mono font-bold">Applied: {activeCoupon}</span>
                    <button
                      type="button"
                      onClick={handleRemovePromo}
                      className="font-bold hover:underline cursor-pointer"
                    >
                      Remove
                    </button>
                  </div>
                )}

                {activePromoMessage && (
                  <p className={`text-[11px] font-bold ${activePromoMessage.isError ? 'text-destructive' : 'text-emerald-600 dark:text-emerald-400'}`}>
                    {activePromoMessage.text}
                  </p>
                )}
              </div>

              {/* Price Calculations */}
              <div className="space-y-3 text-sm border-t border-border pt-4">
                <div className="flex justify-between text-muted-foreground">
                  <span>Cart Subtotal</span>
                  <span className="font-semibold text-foreground font-mono">₹{subtotal.toFixed(2)}</span>
                </div>

                <div className="flex justify-between text-muted-foreground">
                  <span>Estimated Delivery</span>
                  <span className="font-semibold text-foreground font-mono">
                    {shippingFee === 0 ? <span className="text-emerald-600 font-bold">FREE</span> : `₹${shippingFee.toFixed(2)}`}
                  </span>
                </div>

                {promoDiscount > 0 && (
                  <div className="flex justify-between text-emerald-600 dark:text-emerald-400">
                    <span className="flex items-center gap-1">
                      <Sparkles className="h-3.5 w-3.5" />
                      Promo Code Discount
                    </span>
                    <span className="font-bold font-mono">-₹{promoDiscount.toFixed(2)}</span>
                  </div>
                )}

                <div className="flex justify-between text-base font-black border-t border-border pt-3">
                  <span>Grand Total</span>
                  <span className="text-primary text-xl font-mono">₹{total.toFixed(2)}</span>
                </div>
              </div>

              {/* Checkout CTA */}
              {hasUnavailableItems || !hasAvailableItems || Boolean(validationError) ? (
                <div className="space-y-2">
                  <Button
                    disabled
                    className="w-full bg-primary/60 text-primary-foreground font-bold py-6 rounded-2xl text-sm flex items-center justify-center gap-2 cursor-not-allowed"
                  >
                    Proceed to Checkout
                    <ArrowRight className="h-4 w-4" />
                  </Button>
                  <p className="text-[11px] font-semibold text-destructive text-center">
                    {validationError
                      ? 'Resolve server pricing check before proceeding.'
                      : 'Remove or adjust unavailable items to proceed to checkout.'}
                  </p>
                </div>
              ) : (
                <Link href="/checkout" className="block">
                  <Button className="w-full bg-primary hover:bg-primary/95 text-primary-foreground font-bold py-6 rounded-2xl text-sm flex items-center justify-center gap-2 shadow-lg shadow-primary/20">
                    Proceed to Checkout
                    <ArrowRight className="h-4 w-4" />
                  </Button>
                </Link>
              )}

              {/* Trust Badge */}
              <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground bg-muted/20 border border-border rounded-xl p-3">
                <ShieldCheck className="h-4 w-4 text-emerald-600 flex-shrink-0" />
                <span>100% Organic Quality Guaranteed</span>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
