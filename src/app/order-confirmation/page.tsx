'use client';

import React, { useEffect, useState, Suspense } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { motion } from 'framer-motion';
import {
  CheckCircle2,
  Printer,
  Truck,
  MapPin,
  Calendar,
  CreditCard,
  ArrowRight,
  Mail,
  AlertTriangle,
} from 'lucide-react';
import type { OrderReceiptDetail } from '@/lib/checkout/orders';
import { Button } from '@/components/ui/button';

function OrderConfirmationContent() {
  const searchParams = useSearchParams();
  const orderNumber = (searchParams.get('orderNumber') || '').trim();

  const [order, setOrder] = useState<OrderReceiptDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(Boolean(orderNumber));

  useEffect(() => {
    if (!orderNumber) {
      return;
    }

    let active = true;
    const params = new URLSearchParams({ orderNumber });

    fetch(`/api/checkout/order-confirmation?${params.toString()}`, {
      cache: 'no-store',
      credentials: 'same-origin',
    })
      .then(async (response) => {
        const body = (await response.json().catch(() => null)) as
          | { order?: OrderReceiptDetail; error?: string }
          | null;
        if (!active) return;
        if (!response.ok || !body?.order) {
          throw new Error(
            body?.error || 'Unable to verify and load this order confirmation.'
          );
        }
        setOrder(body.order);
        setError(null);
      })
      .catch((err) => {
        if (!active) return;
        const message =
          err instanceof Error
            ? err.message
            : 'Unable to verify and load this order confirmation.';
        setError(message);
        setOrder(null);
      })
      .finally(() => {
        if (active) {
          setIsLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [orderNumber]);

  const handlePrint = () => {
    window.print();
  };

  if (!orderNumber) {
    return (
      <div className="max-w-2xl mx-auto px-4 py-16 text-center space-y-6">
        <div className="w-16 h-16 bg-amber-500/10 text-amber-600 rounded-full flex items-center justify-center mx-auto">
          <AlertTriangle className="h-8 w-8" />
        </div>
        <div className="space-y-2">
          <h1 className="text-2xl font-bold text-foreground">No Order Specified</h1>
          <p className="text-sm text-muted-foreground">
            Please access your receipt from the checkout confirmation link or sign in to view your orders.
          </p>
        </div>
        <Link
          href="/shop"
          className="inline-flex items-center justify-center bg-primary hover:bg-primary/95 text-primary-foreground font-bold rounded-xl px-6 py-3.5 text-sm transition-colors"
        >
          Continue Shopping
        </Link>
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="max-w-3xl mx-auto px-4 py-24 text-center space-y-4">
        <div className="h-8 w-8 border-2 border-primary/20 border-t-primary rounded-full animate-spin mx-auto" />
        <p className="text-sm font-bold text-muted-foreground">
          Verifying your order receipt...
        </p>
      </div>
    );
  }

  if (error || !order) {
    return (
      <div className="max-w-2xl mx-auto px-4 py-16 text-center space-y-6">
        <div className="w-16 h-16 bg-destructive/10 text-destructive rounded-full flex items-center justify-center mx-auto">
          <AlertTriangle className="h-8 w-8" />
        </div>
        <div className="space-y-2">
          <h1 className="text-2xl font-bold text-foreground">
            Receipt Unavailable
          </h1>
          <p className="text-sm text-muted-foreground max-w-md mx-auto">
            {error || 'We could not verify access to this order receipt.'}
          </p>
        </div>
        <div className="flex flex-wrap justify-center gap-3">
          <Link
            href="/shop"
            className="inline-flex items-center justify-center bg-primary hover:bg-primary/95 text-primary-foreground font-bold rounded-xl px-6 py-3.5 text-sm transition-colors"
          >
            Continue Shopping
          </Link>
          <Link
            href="/contact"
            className="inline-flex items-center justify-center border border-border bg-background hover:bg-muted font-bold rounded-xl px-6 py-3.5 text-sm transition-colors"
          >
            Contact Support
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 lg:px-8 py-12 space-y-10">
      {/* Success Badge & Header */}
      <div className="text-center space-y-4">
        <motion.div
          initial={{ scale: 0.8, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          transition={{ type: 'spring', damping: 15 }}
          className="w-20 h-20 bg-emerald-500/10 text-emerald-600 rounded-full flex items-center justify-center mx-auto"
        >
          <CheckCircle2 className="h-12 w-12" />
        </motion.div>

        <div className="space-y-1">
          <h1 className="text-3xl sm:text-4xl font-brand font-black text-[#1e3b26] tracking-tight">
            Order <span className="font-serif-elegant italic font-normal text-[#b08953]">Confirmed!</span>
          </h1>
          <p className="text-muted-foreground text-sm max-w-md mx-auto">
            Thank you for supporting traditional organic farming. We have received your order and our depot team in West Mambalam is preparing your package.
          </p>
        </div>
      </div>

      {/* Printable Invoice / Receipt Box */}
      <div className="bg-card border border-border rounded-3xl p-6 sm:p-8 shadow-md space-y-6 print:border-none print:shadow-none">
        {/* Receipt Header */}
        <div className="flex flex-wrap justify-between items-start gap-4 border-b border-border pb-6">
          <div>
            <span className="text-xs font-bold text-muted-foreground uppercase tracking-wider">Receipt for Order</span>
            <h2 className="text-2xl font-black font-mono text-primary">{order.orderNumber}</h2>
            <p className="text-xs text-muted-foreground mt-0.5 flex items-center gap-1">
              <Calendar className="h-3.5 w-3.5" />
              {new Date(order.createdAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })}
            </p>
          </div>

          <div className="flex gap-2 print:hidden">
            <Button
              onClick={handlePrint}
              variant="outline"
              size="sm"
              className="rounded-xl flex items-center gap-1.5 text-xs font-bold"
            >
              <Printer className="h-4 w-4" />
              Print Receipt
            </Button>
          </div>
        </div>

        {/* Customer & Shipping Summary */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 text-xs border-b border-border pb-6">
          <div className="space-y-1.5">
            <span className="font-bold text-muted-foreground uppercase tracking-wider flex items-center gap-1">
              <MapPin className="h-3.5 w-3.5 text-primary" /> Delivery Destination
            </span>
            <p className="font-bold text-sm text-foreground">{order.customerName}</p>
            <p className="text-muted-foreground leading-relaxed">
              {order.shippingAddress}<br />
              {order.shippingCity}, {order.shippingState} - {order.shippingZipCode}
            </p>
          </div>

          <div className="space-y-1.5">
            <span className="font-bold text-muted-foreground uppercase tracking-wider flex items-center gap-1">
              <CreditCard className="h-3.5 w-3.5 text-primary" /> Payment Method
            </span>
            <p className="font-bold text-sm text-foreground uppercase">{order.paymentMethod}</p>
            <p className="text-muted-foreground leading-relaxed">
              Payment Status:{' '}
              <span className="text-amber-600 dark:text-amber-400 font-bold uppercase">
                {order.paymentStatus}
              </span>
              <br />
              Order Status: <span className="text-emerald-600 font-bold">{order.status}</span>
            </p>
          </div>
        </div>

        {/* Itemized Table */}
        <div className="space-y-3">
          <h3 className="text-xs font-bold text-muted-foreground uppercase tracking-wider">
            Purchased Organic Products
          </h3>
          <div className="divide-y divide-border/60 border border-border rounded-2xl overflow-hidden">
            {order.items.map((item) => (
              <div key={item.id} className="p-4 flex justify-between items-center text-sm">
                <div>
                  <p className="font-bold text-foreground">{item.productName}</p>
                  <p className="text-xs text-muted-foreground font-mono">
                    {item.weight ? `${item.weight} • ` : ''}Qty: {item.quantity}
                  </p>
                </div>
                <span className="font-bold font-mono">
                  ₹{(item.productPrice * item.quantity).toFixed(2)}
                </span>
              </div>
            ))}
          </div>
        </div>

        {/* Price Calculations */}
        <div className="space-y-2 text-sm border-t border-border pt-4">
          <div className="flex justify-between text-muted-foreground">
            <span>Subtotal</span>
            <span className="font-mono font-semibold text-foreground">₹{order.subtotal.toFixed(2)}</span>
          </div>

          <div className="flex justify-between text-muted-foreground">
            <span>Shipping &amp; Handling</span>
            <span className="font-mono font-semibold text-foreground">
              {order.shippingCost === 0 ? <span className="text-emerald-600 font-bold">FREE</span> : `₹${order.shippingCost.toFixed(2)}`}
            </span>
          </div>

          {order.discountAmount > 0 && (
            <div className="flex justify-between text-emerald-600 dark:text-emerald-400">
              <span>
                Promotional Discount{order.couponCode ? ` (${order.couponCode})` : ''}
              </span>
              <span className="font-mono font-bold">-₹{order.discountAmount.toFixed(2)}</span>
            </div>
          )}

          <div className="flex justify-between text-base font-black border-t border-border pt-3">
            <span>Total {order.paymentStatus === 'paid' ? 'Paid' : 'Payable'}</span>
            <span className="text-primary text-xl font-mono">₹{order.totalAmount.toFixed(2)}</span>
          </div>
        </div>

        {/* Notification note */}
        <div className="bg-muted/30 border border-border rounded-2xl p-4 flex items-center gap-3 text-xs text-muted-foreground">
          <Mail className="h-5 w-5 text-primary flex-shrink-0" />
          <span>Please keep your order number <strong className="font-mono text-foreground">{order.orderNumber}</strong> for reference and delivery verification.</span>
        </div>
      </div>

      {/* Action CTA Buttons */}
      <div className="flex flex-col sm:flex-row justify-center gap-4 print:hidden">
        <Link
          href={`/track-order?orderNumber=${encodeURIComponent(order.orderNumber)}`}
          className="w-full sm:w-auto inline-flex items-center justify-center font-bold rounded-2xl px-6 py-4 text-sm border border-primary/30 text-primary hover:bg-primary/5 transition-colors"
        >
          <Truck className="h-4 w-4 mr-2" />
          Track Shipment
        </Link>
        <Link
          href="/shop"
          className="w-full sm:w-auto inline-flex items-center justify-center bg-primary hover:bg-primary/95 text-primary-foreground font-bold rounded-2xl px-8 py-4 text-sm shadow-md transition-colors"
        >
          Continue Shopping
          <ArrowRight className="h-4 w-4 ml-2" />
        </Link>
      </div>
    </div>
  );
}

export default function OrderConfirmationPage() {
  return (
    <Suspense fallback={<div className="text-center py-20 font-bold">Loading order receipt...</div>}>
      <OrderConfirmationContent />
    </Suspense>
  );
}
