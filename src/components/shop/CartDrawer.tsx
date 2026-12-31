'use client';

import React, { useEffect, useState, useCallback } from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { motion, AnimatePresence } from 'framer-motion';
import { X, Trash2, Plus, Minus, ShoppingBag, Leaf, AlertTriangle, RefreshCw, Sparkles } from 'lucide-react';
import {
  useCart,
  isProductAvailable,
  getAvailableStock,
  formatCartSyncNotice,
} from '@/store/useCart';
import { encodePublicAssetPath } from '@/lib/products';
import { Button } from '@/components/ui/button';

interface CartDrawerProps {
  isOpen: boolean;
  onClose: () => void;
}

export function CartDrawer({ isOpen, onClose }: CartDrawerProps) {
  const { items, isSyncing, syncError, removeItem, updateQuantity, syncWithSupabase, getCartSubtotal } = useCart();
  const [syncNotice, setSyncNotice] = useState<string | null>(null);

  const runDrawerSync = useCallback(async () => {
    const result = await syncWithSupabase();
    if (result.synced) {
      setSyncNotice(formatCartSyncNotice(result));
    }
  }, [syncWithSupabase]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    let active = true;
    let started = false;

    const triggerOnce = async () => {
      if (started || !active) return;
      started = true;
      await runDrawerSync();
    };

    if (useCart.persist.hasHydrated()) {
      void triggerOnce();
    }
    const unsub = useCart.persist.onFinishHydration(() => {
      void triggerOnce();
    });

    return () => {
      active = false;
      unsub();
    };
  }, [isOpen, runDrawerSync]);

  const subtotal = getCartSubtotal();
  const shippingThreshold = 500;
  const shippingCost = subtotal >= shippingThreshold || subtotal === 0 ? 0 : 50;
  const total = subtotal + shippingCost;
  const hasUnavailableItems = items.some((item) => !isProductAvailable(item.product));
  const hasAvailableItems = items.some((item) => isProductAvailable(item.product));

  return (
    <AnimatePresence>
      {isOpen && (
        <>
          {/* Overlay */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 0.5 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
            className="fixed inset-0 bg-black/60 z-[70] backdrop-blur-sm"
          />

          {/* Drawer container */}
          <motion.div
            initial={{ x: '100%' }}
            animate={{ x: 0 }}
            exit={{ x: '100%' }}
            transition={{ type: 'tween', duration: 0.3 }}
            className="fixed right-0 top-0 bottom-0 w-full max-w-md bg-background border-l border-border shadow-2xl z-[70] flex flex-col"
          >
            {/* Header */}
            <div className="p-6 border-b border-border flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShoppingBag className="text-primary h-5 w-5" />
                <h2 className="text-xl font-bold">Your Cart</h2>
              </div>
              <Button
                variant="ghost"
                size="icon"
                onClick={onClose}
                aria-label="Close cart drawer"
                className="rounded-full"
              >
                <X className="h-5 w-5" />
              </Button>
            </div>

            {/* Modern Free Shipping Progress Meter */}
            {items.length > 0 && (
              <div className="bg-muted/40 px-6 py-3.5 border-b border-border/80 select-none">
                <div className="flex items-center justify-between text-xs font-semibold mb-1.5">
                  {subtotal >= shippingThreshold ? (
                    <span className="text-emerald-600 dark:text-emerald-400 font-bold flex items-center gap-1.5">
                      🎉 You unlocked FREE Pan-India Delivery!
                    </span>
                  ) : (
                    <span className="text-muted-foreground flex items-center gap-1.5">
                      🚚 Add <strong className="text-primary font-bold">₹{(shippingThreshold - subtotal).toFixed(0)}</strong> more for <strong className="text-foreground">FREE Delivery</strong>
                    </span>
                  )}
                  <span className="text-[11px] font-bold text-muted-foreground">
                    {Math.min(100, Math.round((subtotal / shippingThreshold) * 100))}%
                  </span>
                </div>
                <div className="w-full bg-border/80 rounded-full h-1.5 overflow-hidden">
                  <div
                    className={`h-full transition-all duration-500 rounded-full ${
                      subtotal >= shippingThreshold ? 'bg-emerald-500' : 'bg-primary'
                    }`}
                    style={{ width: `${Math.min(100, (subtotal / shippingThreshold) * 100)}%` }}
                  />
                </div>
              </div>
            )}

            {/* Items List */}
            <div className="flex-1 overflow-y-auto p-6 space-y-4">
              {syncError && items.length > 0 && (
                <div className="bg-amber-500/10 border border-amber-500/30 rounded-xl p-3 flex items-center justify-between gap-2 text-xs text-amber-800 dark:text-amber-300">
                  <div className="flex items-center gap-2 font-medium">
                    <AlertTriangle className="h-4 w-4 flex-shrink-0" />
                    <span>Unable to verify latest stock & prices. Saved items preserved.</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void runDrawerSync()}
                    disabled={isSyncing}
                    className="inline-flex items-center gap-1 font-bold hover:underline flex-shrink-0 disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
                    Retry
                  </button>
                </div>
              )}

              {syncNotice && !syncError && items.length > 0 && (
                <div className="bg-primary/5 border border-primary/20 rounded-xl p-3 text-xs font-medium text-foreground flex items-center gap-2">
                  <Sparkles className="h-4 w-4 text-primary flex-shrink-0" />
                  <span>{syncNotice}</span>
                </div>
              )}

              {items.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center text-center space-y-4">
                  <div className="w-16 h-16 bg-muted rounded-full flex items-center justify-center text-muted-foreground">
                    <ShoppingBag className="h-8 w-8" />
                  </div>
                  <div>
                    <h3 className="font-semibold text-lg">Your cart is empty</h3>
                    <p className="text-muted-foreground text-sm mt-1">
                      Add products from our organic store to get started!
                    </p>
                  </div>
                  <Button onClick={onClose} className="bg-primary hover:bg-primary/90">
                    Browse Shop
                  </Button>
                </div>
              ) : (
                items.map((item) => {
                  const availableStock = getAvailableStock(item.product);
                  const isUnavailable = !isProductAvailable(item.product);
                  const isAtStockLimit = isUnavailable || item.quantity >= availableStock;

                  return (
                    <div
                      key={item.product.id}
                      className={`flex gap-4 p-3 border border-border rounded-xl hover:border-primary/30 transition-colors ${
                        isUnavailable ? 'bg-muted/30 opacity-85' : ''
                      }`}
                    >
                      <div className="relative w-20 h-20 bg-muted rounded-lg overflow-hidden flex-shrink-0 select-none">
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
                      <div className="flex-1 flex flex-col justify-between">
                        <div>
                          <h4 className="font-semibold text-sm line-clamp-1">{item.product.name}</h4>
                          <p className="text-xs text-muted-foreground mt-0.5">{item.product.weight}</p>
                          {isUnavailable ? (
                            <p className="inline-flex items-center gap-1 text-[11px] font-bold text-destructive mt-0.5">
                              <AlertTriangle className="h-3 w-3" />
                              {item.product.is_active === false ? 'Unavailable' : 'Out of Stock'}
                            </p>
                          ) : item.quantity >= availableStock ? (
                            <p className="text-[11px] font-semibold text-amber-700 dark:text-amber-400 mt-0.5">
                              Max stock ({availableStock}) reached
                            </p>
                          ) : null}
                        </div>
                        <div className="flex items-center justify-between">
                          <div className="flex items-center border border-border rounded-md">
                            <button
                              onClick={() => updateQuantity(item.product.id, item.quantity - 1)}
                              aria-label="Decrease quantity"
                              className="p-1 hover:bg-muted text-muted-foreground rounded-l-md"
                            >
                              <Minus className="h-3.5 w-3.5" />
                            </button>
                            <span className="px-2.5 text-sm font-semibold">{item.quantity}</span>
                            <button
                              onClick={() => updateQuantity(item.product.id, item.quantity + 1)}
                              disabled={isAtStockLimit}
                              aria-label="Increase quantity"
                              title={isAtStockLimit ? `Maximum stock (${availableStock}) reached` : 'Increase quantity'}
                              className="p-1 hover:bg-muted text-muted-foreground rounded-r-md disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                            >
                              <Plus className="h-3.5 w-3.5" />
                            </button>
                          </div>
                          <span className="font-bold text-sm">
                            {isUnavailable ? (
                              <span className="text-xs text-destructive">Unavailable</span>
                            ) : (
                              `₹${(item.product.price * item.quantity).toFixed(2)}`
                            )}
                          </span>
                        </div>
                      </div>
                      <button
                        onClick={() => removeItem(item.product.id)}
                        className="text-muted-foreground hover:text-destructive self-start p-1"
                        title="Remove item"
                        aria-label={`Remove ${item.product.name}`}
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            {/* Footer Summary */}
            {items.length > 0 && (
              <div className="p-6 border-t border-border bg-muted/40 space-y-4">
                <div className="space-y-1.5 text-sm">
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Subtotal</span>
                    <span className="font-semibold">₹{subtotal.toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Shipping</span>
                    <span>{shippingCost === 0 ? 'FREE' : `₹${shippingCost.toFixed(2)}`}</span>
                  </div>
                  {shippingCost > 0 && (
                    <p className="text-xs text-secondary font-medium">
                      Add ₹{(shippingThreshold - subtotal).toFixed(2)} more for FREE shipping!
                    </p>
                  )}
                  <div className="flex justify-between text-base font-bold pt-2 border-t border-border mt-2">
                    <span>Total</span>
                    <span className="text-primary">₹{total.toFixed(2)}</span>
                  </div>
                </div>

                <div className="flex flex-col gap-2">
                  {hasUnavailableItems || !hasAvailableItems ? (
                    <>
                      <Button disabled className="w-full bg-primary/60 text-primary-foreground font-semibold py-6 rounded-xl cursor-not-allowed">
                        Proceed to Checkout
                      </Button>
                      <p className="text-[11px] font-semibold text-destructive text-center">
                        Remove unavailable items to proceed to checkout.
                      </p>
                    </>
                  ) : (
                    <Link
                      href="/checkout"
                      onClick={onClose}
                      className="w-full inline-flex items-center justify-center bg-primary hover:bg-primary/90 text-primary-foreground font-semibold py-3.5 px-4 rounded-xl shadow-md text-sm transition-colors"
                    >
                      Proceed to Checkout
                    </Link>
                  )}
                  <Link
                    href="/cart"
                    onClick={onClose}
                    className="w-full inline-flex items-center justify-center border border-border bg-background hover:bg-muted font-bold py-3 px-4 rounded-xl text-xs transition-colors"
                  >
                    View Full Cart Page
                  </Link>
                  <Button variant="ghost" onClick={onClose} className="w-full text-xs text-muted-foreground">
                    Continue Shopping
                  </Button>
                </div>
              </div>
            )}
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}
