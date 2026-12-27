'use client';

import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  CreditCard,
  Search,
  RefreshCw,
  AlertTriangle,
  CheckCircle2,
  X,
  RotateCcw,
  ShieldAlert,
  Clock,
  ChevronRight,
  Ban,
} from 'lucide-react';
import type {
  AdminPaymentDetailResult,
  AdminPaymentListItem,
  AdminPaymentsListResult,
  AdminTransactionStatusFilter,
} from '@/lib/admin/payments';
import { Button } from '@/components/ui/button';

const formatCurrencyFromInr = (n: number) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: n % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(n);

const formatPaise = (paise: number) => formatCurrencyFromInr(paise / 100);

const formatDateTime = (iso: string) =>
  new Date(iso).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

const TX_STATUS_BADGE: Record<string, { label: string; color: string }> = {
  captured: { label: 'Captured', color: 'bg-green-500/20 text-green-400 border-green-500/30' },
  authorized: { label: 'Authorized', color: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/30' },
  created: { label: 'Created', color: 'bg-amber-500/20 text-amber-300 border-amber-500/30' },
  failed: { label: 'Failed', color: 'bg-red-500/20 text-red-400 border-red-500/30' },
  partially_refunded: {
    label: 'Partially Refunded',
    color: 'bg-purple-500/20 text-purple-300 border-purple-500/30',
  },
  refunded: { label: 'Refunded', color: 'bg-purple-500/20 text-purple-400 border-purple-500/30' },
};

const REFUND_STATUS_BADGE: Record<string, string> = {
  processed: 'bg-green-500/20 text-green-300 border-green-500/30',
  pending: 'bg-amber-500/20 text-amber-300 border-amber-500/30',
  submitting: 'bg-amber-500/20 text-amber-300 border-amber-500/30',
  reconciling: 'bg-amber-500/20 text-amber-300 border-amber-500/30',
  ambiguous: 'bg-red-500/20 text-red-300 border-red-500/30',
  requested: 'bg-blue-500/20 text-blue-300 border-blue-500/30',
  failed: 'bg-red-500/10 text-red-300 border-red-500/30',
};

function generateClientRefundIdemKey(): string {
  const randomPart =
    typeof window !== 'undefined' && window.crypto?.randomUUID
      ? window.crypto.randomUUID().replace(/-/g, '')
      : `${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
  return `adm_ref_${randomPart}`;
}

export function PaymentDetailDrawer({
  paymentId,
  onClose,
  onMutated,
  onOpenOrder,
}: {
  paymentId: string;
  onClose: () => void;
  onMutated: () => Promise<void> | void;
  onOpenOrder?: (orderId: string) => void;
}) {
  const [detail, setDetail] = useState<AdminPaymentDetailResult | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [refundMode, setRefundMode] = useState<'full' | 'partial'>('full');
  const [partialAmountInr, setPartialAmountInr] = useState('');
  const [refundReason, setRefundReason] = useState('');
  const [refundConfirmed, setRefundConfirmed] = useState(false);
  const [refundIdemKey, setRefundIdemKey] = useState(generateClientRefundIdemKey);
  const [isSubmittingRefund, setIsSubmittingRefund] = useState(false);
  const [isReconciling, setIsReconciling] = useState(false);
  const [actionNotice, setActionNotice] = useState<{
    type: 'success' | 'warning' | 'error';
    text: string;
  } | null>(null);

  useEffect(() => {
    let active = true;
    fetch(`/api/admin/payments/${paymentId}`, { cache: 'no-store' })
      .then(async (response) => {
        const body = (await response.json().catch(() => null)) as
          | (AdminPaymentDetailResult & { error?: string })
          | null;
        if (!active) return;
        if (!response.ok || !body?.payment) {
          throw new Error(body?.error || 'Unable to load payment details.');
        }
        setDetail(body);
        setError(null);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Unable to load payment details.');
      })
      .finally(() => {
        if (active) {
          setIsLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [paymentId, reloadNonce]);

  const handleReconcile = async () => {
    setActionNotice(null);
    setIsReconciling(true);
    try {
      const response = await fetch(`/api/admin/payments/${paymentId}/reconcile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const body = (await response.json().catch(() => null)) as {
        error?: string;
        detail?: AdminPaymentDetailResult;
        paymentSynced?: boolean;
        refundsSynced?: number;
      } | null;

      if (!response.ok || !body?.detail) {
        throw new Error(body?.error || 'Unable to refresh status from Razorpay.');
      }

      setDetail(body.detail);
      setActionNotice({
        type: 'success',
        text: `Gateway status refreshed (${body.paymentSynced ? 'payment updated' : 'payment up to date'}, ${body.refundsSynced ?? 0} refund(s) synced).`,
      });
      await onMutated();
    } catch (err) {
      setActionNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to reconcile gateway status.',
      });
    } finally {
      setIsReconciling(false);
    }
  };

  const handleSubmitRefund = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail) return;
    setActionNotice(null);

    const remainingPaise = detail.refundEligibility.remainingRefundablePaise;
    const requestedPaise =
      refundMode === 'full'
        ? remainingPaise
        : Math.round(Number(partialAmountInr) * 100);

    if (!Number.isSafeInteger(requestedPaise) || requestedPaise <= 0) {
      setActionNotice({
        type: 'error',
        text: 'Enter a valid positive refund amount in INR.',
      });
      return;
    }

    if (requestedPaise > remainingPaise) {
      setActionNotice({
        type: 'error',
        text: `Requested refund (${formatPaise(requestedPaise)}) exceeds remaining refundable balance (${formatPaise(remainingPaise)}).`,
      });
      return;
    }

    if (refundReason.trim().length < 5) {
      setActionNotice({
        type: 'error',
        text: 'Please provide a clear refund reason (minimum 5 characters).',
      });
      return;
    }

    if (!refundConfirmed) {
      setActionNotice({
        type: 'error',
        text: 'Please check the confirmation box before initiating a refund.',
      });
      return;
    }

    setIsSubmittingRefund(true);
    try {
      const response = await fetch(`/api/admin/payments/${paymentId}/refund`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amountPaise: requestedPaise,
          reason: refundReason.trim(),
          idempotencyKey: refundIdemKey,
          confirmed: true,
        }),
      });
      const body = (await response.json().catch(() => null)) as {
        code?: string;
        message?: string;
        error?: string;
        detail?: AdminPaymentDetailResult;
      } | null;

      if (body?.detail) {
        setDetail(body.detail);
      }

      if (response.status === 200) {
        setActionNotice({
          type: 'success',
          text: body?.message || 'Refund processed cleanly by Razorpay.',
        });
        setRefundReason('');
        setPartialAmountInr('');
        setRefundConfirmed(false);
        setRefundIdemKey(generateClientRefundIdemKey());
        await onMutated();
        return;
      }

      if (response.status === 202) {
        setActionNotice({
          type: 'warning',
          text:
            body?.message ||
            'Refund request submitted and awaiting Razorpay confirmation. Use Refresh Gateway Status before trying again.',
        });
        setRefundConfirmed(false);
        setRefundIdemKey(generateClientRefundIdemKey());
        await onMutated();
        return;
      }

      throw new Error(body?.error || 'Unable to submit refund request.');
    } catch (err) {
      setActionNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Unable to submit refund request.',
      });
    } finally {
      setIsSubmittingRefund(false);
    }
  };

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="fixed inset-0 z-50 flex"
    >
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={onClose} />
      <motion.div
        initial={{ x: '100%' }}
        animate={{ x: 0 }}
        exit={{ x: '100%' }}
        transition={{ type: 'spring', damping: 30, stiffness: 300 }}
        className="ml-auto relative w-full max-w-xl h-full bg-[#0d1f13] border-l border-white/10 overflow-y-auto"
      >
        <div className="sticky top-0 bg-[#0d1f13]/95 backdrop-blur border-b border-white/10 px-6 py-4 flex items-center justify-between z-10">
          <div>
            <p className="text-xs text-white/40 font-bold uppercase tracking-wider">
              Payment &amp; Refund Detail
            </p>
            <h2 className="text-lg font-black text-white font-mono">
              {detail ? detail.order.order_number : 'Loading transaction...'}
            </h2>
          </div>
          <div className="flex items-center gap-2">
            {detail && onOpenOrder && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenOrder(detail.order.id);
                }}
                className="px-3 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-bold text-[#4ade80] cursor-pointer"
              >
                View Order
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="w-8 h-8 rounded-full bg-white/5 hover:bg-white/10 flex items-center justify-center text-white/50 hover:text-white cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {isLoading && !detail ? (
          <div className="flex flex-col items-center justify-center py-24 text-white/40 gap-3">
            <div className="h-8 w-8 border-2 border-white/10 border-t-[#4ade80] rounded-full animate-spin" />
            <p className="text-xs font-bold uppercase tracking-wider">Loading payment ledger...</p>
          </div>
        ) : error && !detail ? (
          <div className="p-6">
            <div className="bg-red-500/10 border border-red-500/30 rounded-2xl p-4 space-y-3 text-xs text-red-300">
              <div className="flex items-center gap-2 font-medium">
                <AlertTriangle className="h-4 w-4 text-red-400" />
                <span>{error}</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setIsLoading(true);
                  setError(null);
                  setReloadNonce((n) => n + 1);
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-500/20 font-bold text-red-200 cursor-pointer"
              >
                <RefreshCw className="h-3.5 w-3.5" /> Retry
              </button>
            </div>
          </div>
        ) : detail ? (
          <div className="p-6 space-y-6">
            {/* Anomaly / Review Warnings */}
            {(!detail.payment.is_primary_settlement || detail.order.requires_manual_review) && (
              <div className="bg-amber-500/10 border border-amber-500/30 rounded-2xl p-4 space-y-1.5 text-xs text-amber-200">
                <div className="flex items-center gap-2 font-bold text-amber-300">
                  <ShieldAlert className="h-4 w-4 shrink-0" />
                  <span>
                    {!detail.payment.is_primary_settlement
                      ? 'Duplicate Capture Transaction (Excluded from Ordinary Revenue)'
                      : 'Manual Financial Review Required'}
                  </span>
                </div>
                {detail.order.manual_review_reason && (
                  <p className="text-amber-100/80 pl-6">{detail.order.manual_review_reason}</p>
                )}
              </div>
            )}

            {detail.order.fulfillment_block_reason && (
              <div className="bg-white/5 border border-white/10 rounded-2xl p-3.5 text-xs text-white/75 flex items-start gap-2">
                <Ban className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
                <div>
                  <span className="font-bold text-white block">Fulfillment Protection Active</span>
                  <span>{detail.order.fulfillment_block_reason}</span>
                </div>
              </div>
            )}

            {/* 4 Financial Breakdown Figures */}
            <div className="grid grid-cols-2 gap-3">
              <div className="bg-white/5 border border-white/10 rounded-xl p-3.5">
                <p className="text-[10px] font-bold text-white/40 uppercase">Original Captured</p>
                <p className="text-lg font-black text-white mt-0.5">
                  {formatPaise(detail.refundEligibility.originalCapturedPaise)}
                </p>
              </div>
              <div className="bg-white/5 border border-white/10 rounded-xl p-3.5">
                <p className="text-[10px] font-bold text-white/40 uppercase">Processed Refunds</p>
                <p className="text-lg font-black text-purple-300 mt-0.5">
                  {formatPaise(detail.refundEligibility.processedRefundsPaise)}
                </p>
              </div>
              <div className="bg-white/5 border border-white/10 rounded-xl p-3.5">
                <p className="text-[10px] font-bold text-white/40 uppercase">Pending Refunds</p>
                <p className="text-lg font-black text-amber-300 mt-0.5">
                  {formatPaise(detail.refundEligibility.pendingRefundsPaise)}
                </p>
              </div>
              <div className="bg-white/5 border border-white/10 rounded-xl p-3.5">
                <p className="text-[10px] font-bold text-white/40 uppercase">Remaining Refundable</p>
                <p className="text-lg font-black text-[#4ade80] mt-0.5">
                  {formatPaise(detail.refundEligibility.remainingRefundablePaise)}
                </p>
              </div>
            </div>

            {/* Transaction Identifiers & Reconciliation */}
            <div className="bg-white/5 border border-white/10 rounded-2xl p-4 space-y-2.5 text-xs">
              <div className="flex items-center justify-between gap-2 pb-2 border-b border-white/10">
                <span className="font-black text-white/40 uppercase tracking-wider">
                  Gateway Metadata
                </span>
                <button
                  type="button"
                  disabled={isReconciling || !detail.refundEligibility.credentialsConfigured}
                  onClick={() => void handleReconcile()}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-white/80 font-bold disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  <RefreshCw className={`h-3 w-3 ${isReconciling ? 'animate-spin' : ''}`} />
                  Refresh Status
                </button>
              </div>
              <div className="grid grid-cols-2 gap-y-2 text-white/70">
                <span className="text-white/40">Customer</span>
                <span className="font-semibold text-right">{detail.payment.customer_name}</span>
                <span className="text-white/40">Method &amp; Source</span>
                <span className="font-semibold text-right uppercase">
                  {detail.payment.payment_method || 'razorpay'} ({detail.payment.verification_source || 'pending'})
                </span>
                <span className="text-white/40">Razorpay Order ID</span>
                <span className="font-mono text-right truncate">
                  {detail.payment.razorpay_order_id || '—'}
                </span>
                <span className="text-white/40">Razorpay Payment ID</span>
                <span className="font-mono text-right truncate">
                  {detail.payment.razorpay_payment_id || '—'}
                </span>
                <span className="text-white/40">Reconciliation Status</span>
                <span className="font-bold text-right text-[#b08953]">
                  {detail.payment.reconciliation_status}
                </span>
                <span className="text-white/40">Payment Date</span>
                <span className="text-right">{formatDateTime(detail.payment.payment_date)}</span>
              </div>
              {detail.payment.error_description && (
                <p className="text-red-300 bg-red-500/10 border border-red-500/20 rounded-xl px-3 py-2 mt-2">
                  Gateway Error: {detail.payment.error_description}
                </p>
              )}
            </div>

            {actionNotice && (
              <div
                className={`rounded-2xl p-3.5 text-xs border flex items-start gap-2 ${
                  actionNotice.type === 'success'
                    ? 'bg-green-500/10 border-green-500/30 text-green-300'
                    : actionNotice.type === 'warning'
                      ? 'bg-amber-500/10 border-amber-500/30 text-amber-200'
                      : 'bg-red-500/10 border-red-500/30 text-red-300'
                }`}
              >
                {actionNotice.type === 'success' ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
                ) : (
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                )}
                <span>{actionNotice.text}</span>
              </div>
            )}

            {/* Full / Partial Refund Form */}
            <form
              onSubmit={handleSubmitRefund}
              className="bg-white/5 border border-white/10 rounded-2xl p-4 space-y-4"
            >
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-black text-white/50 uppercase tracking-wider flex items-center gap-1.5">
                  <RotateCcw className="h-3.5 w-3.5 text-[#b08953]" /> Issue Razorpay Refund
                </h3>
                <span className="text-[11px] font-bold text-[#4ade80]">
                  Available: {formatPaise(detail.refundEligibility.remainingRefundablePaise)}
                </span>
              </div>

              {!detail.refundEligibility.eligible ? (
                <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/25 text-xs text-amber-200">
                  {detail.refundEligibility.unavailableReason ||
                    'Refunds are currently unavailable for this transaction.'}
                </div>
              ) : (
                <>
                  {(detail.order.status === 'Shipped' || detail.order.status === 'Delivered') && (
                    <div className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/25 text-[11px] text-amber-200">
                      Note: Because this order is already <strong>{detail.order.status}</strong>,
                      issuing a full refund will not automatically restore product stock until a physical return is confirmed.
                    </div>
                  )}

                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setRefundMode('full')}
                      className={`py-2 px-3 rounded-xl text-xs font-bold border transition-all cursor-pointer ${
                        refundMode === 'full'
                          ? 'bg-[#1e3b26] border-[#4ade80]/40 text-[#4ade80]'
                          : 'bg-white/5 border-white/10 text-white/60'
                      }`}
                    >
                      Full ({formatPaise(detail.refundEligibility.remainingRefundablePaise)})
                    </button>
                    <button
                      type="button"
                      onClick={() => setRefundMode('partial')}
                      className={`py-2 px-3 rounded-xl text-xs font-bold border transition-all cursor-pointer ${
                        refundMode === 'partial'
                          ? 'bg-[#1e3b26] border-[#4ade80]/40 text-[#4ade80]'
                          : 'bg-white/5 border-white/10 text-white/60'
                      }`}
                    >
                      Partial Refund
                    </button>
                  </div>

                  {refundMode === 'partial' && (
                    <div className="space-y-1">
                      <label className="text-[11px] font-bold text-white/50 uppercase">
                        Requested Refund Amount (INR)
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="1"
                        max={detail.refundEligibility.remainingRefundablePaise / 100}
                        value={partialAmountInr}
                        onChange={(e) => setPartialAmountInr(e.target.value)}
                        placeholder={`Max ${(detail.refundEligibility.remainingRefundablePaise / 100).toFixed(2)}`}
                        className="w-full px-3.5 py-2 bg-white/5 border border-white/10 rounded-xl text-sm text-white focus:outline-none focus:ring-2 focus:ring-[#4ade80]/30"
                      />
                    </div>
                  )}

                  <div className="space-y-1">
                    <label className="text-[11px] font-bold text-white/50 uppercase">
                      Mandatory Refund Reason
                    </label>
                    <textarea
                      rows={2}
                      value={refundReason}
                      onChange={(e) => setRefundReason(e.target.value)}
                      placeholder="e.g. Customer cancelled before dispatch / Damaged bottle reported"
                      className="w-full px-3.5 py-2 bg-white/5 border border-white/10 rounded-xl text-xs text-white focus:outline-none focus:ring-2 focus:ring-[#4ade80]/30"
                    />
                  </div>

                  <label className="flex items-start gap-2 text-[11px] text-white/70 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={refundConfirmed}
                      onChange={(e) => setRefundConfirmed(e.target.checked)}
                      className="mt-0.5 rounded border-white/20"
                    />
                    <span>
                      I confirm sending{' '}
                      <strong>
                        {refundMode === 'full'
                          ? formatPaise(detail.refundEligibility.remainingRefundablePaise)
                          : partialAmountInr
                            ? formatCurrencyFromInr(Number(partialAmountInr) || 0)
                            : '₹0'}
                      </strong>{' '}
                      refund via Razorpay for order <strong>{detail.order.order_number}</strong>.
                    </span>
                  </label>

                  <Button
                    type="submit"
                    disabled={isSubmittingRefund || !detail.refundEligibility.credentialsConfigured}
                    className="w-full bg-gradient-to-r from-[#1e3b26] to-[#2d5a3d] hover:from-[#2d5a3d] hover:to-[#3d7a53] border border-[#4ade80]/30 text-white font-bold py-2.5 rounded-xl disabled:opacity-50 cursor-pointer"
                  >
                    {isSubmittingRefund ? 'Submitting Refund to Razorpay...' : 'Confirm & Process Refund'}
                  </Button>
                </>
              )}
            </form>

            {/* Refund History */}
            <div className="bg-white/5 border border-white/10 rounded-2xl p-4 space-y-3">
              <h3 className="text-xs font-black text-white/40 uppercase tracking-wider">
                Refund History ({detail.refunds.length})
              </h3>
              {detail.refunds.length === 0 ? (
                <p className="text-xs text-white/30">No refunds recorded for this payment.</p>
              ) : (
                <div className="space-y-2.5">
                  {detail.refunds.map((ref) => (
                    <div
                      key={ref.id}
                      className="rounded-xl bg-white/5 border border-white/10 p-3 text-xs space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-black text-white">
                          {formatPaise(ref.requested_amount_paise)}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded-full border text-[10px] font-bold uppercase ${
                            REFUND_STATUS_BADGE[ref.status] || 'bg-white/10 text-white/60 border-white/10'
                          }`}
                        >
                          {ref.status}
                        </span>
                      </div>
                      <p className="font-mono text-[11px] text-white/50">
                        Refund ID: {ref.razorpay_refund_id || 'Pending gateway ID'}
                      </p>
                      {ref.reason && <p className="text-white/70">{ref.reason}</p>}
                      {ref.gateway_error_description && (
                        <p className="text-red-300 text-[11px]">{ref.gateway_error_description}</p>
                      )}
                      <p className="text-[10px] text-white/35">
                        Requested {formatDateTime(ref.created_at)}
                        {ref.processed_at ? ` · Processed ${formatDateTime(ref.processed_at)}` : ''}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Audit Trail */}
            {detail.auditLogs.length > 0 && (
              <div className="bg-white/5 border border-white/10 rounded-2xl p-4 space-y-2.5">
                <h3 className="text-xs font-black text-white/40 uppercase tracking-wider flex items-center gap-1.5">
                  <Clock className="h-3.5 w-3.5" /> Lifecycle Audit Log ({detail.auditLogs.length})
                </h3>
                <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                  {detail.auditLogs.map((log) => (
                    <div
                      key={log.id}
                      className="flex items-center justify-between gap-2 text-[11px] py-1.5 border-b border-white/5 last:border-0"
                    >
                      <div className="min-w-0">
                        <span className="font-mono font-bold text-white/80">{log.event_type}</span>
                        <span className="text-white/40 ml-1.5">({log.actor_type})</span>
                      </div>
                      <span className="text-white/35 shrink-0">{formatDateTime(log.created_at)}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : null}
      </motion.div>
    </motion.div>
  );
}

export function AdminPaymentsTabPanel({
  onMutated,
  onOpenOrder,
  externalPaymentId,
  onClearExternalPaymentId,
}: {
  onMutated: () => Promise<void> | void;
  onOpenOrder: (orderId: string) => void;
  externalPaymentId: string | null;
  onClearExternalPaymentId: () => void;
}) {
  const [payments, setPayments] = useState<AdminPaymentListItem[]>([]);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [totalCount, setTotalCount] = useState(0);
  const [credentialsConfigured, setCredentialsConfigured] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<AdminTransactionStatusFilter>('all');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [anomaliesOnly, setAnomaliesOnly] = useState(false);
  const [activePaymentId, setActivePaymentId] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const triggerRefresh = () => {
    setIsLoading(true);
    setError(null);
    setReloadNonce((n) => n + 1);
  };

  useEffect(() => {
    const timer = setTimeout(() => {
      if (search !== debouncedSearch) {
        setIsLoading(true);
        setDebouncedSearch(search);
        setPage(1);
      }
    }, 250);
    return () => clearTimeout(timer);
  }, [search, debouncedSearch]);

  useEffect(() => {
    let active = true;
    const params = new URLSearchParams({
      page: String(page),
      pageSize: '20',
      search: debouncedSearch,
      status: statusFilter,
      ...(dateFrom ? { dateFrom } : {}),
      ...(dateTo ? { dateTo } : {}),
      ...(anomaliesOnly ? { anomaliesOnly: 'true' } : {}),
    });

    fetch(`/api/admin/payments?${params.toString()}`, {
      cache: 'no-store',
    })
      .then(async (response) => {
        const body = (await response.json().catch(() => null)) as
          | (AdminPaymentsListResult & { error?: string })
          | null;
        if (!active) return;
        if (!response.ok || !body?.payments) {
          throw new Error(body?.error || 'Unable to load payment transactions.');
        }
        setPayments(body.payments);
        setTotalCount(body.totalCount);
        setTotalPages(body.totalPages);
        setCredentialsConfigured(body.credentialsConfigured);
        setError(null);
        if (body.page !== page) {
          setPage(body.page);
        }
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Unable to load payment transactions.');
      })
      .finally(() => {
        if (active) {
          setIsLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [page, debouncedSearch, statusFilter, dateFrom, dateTo, anomaliesOnly, reloadNonce]);

  const effectiveDrawerPaymentId = externalPaymentId || activePaymentId;

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-2xl font-black text-white">
            Payments &amp;{' '}
            <span className="text-[#b08953] font-serif italic font-normal">Refunds</span>
          </h1>
          <p className="text-sm text-white/30 mt-0.5">
            {totalCount} gateway transaction record(s) — inspect captures, anomalies, and refunds
          </p>
        </div>
        <button
          type="button"
          onClick={triggerRefresh}
          disabled={isLoading}
          className="flex items-center gap-1.5 px-3.5 py-2 bg-white/5 hover:bg-white/10 border border-white/10 rounded-xl text-xs font-bold text-white/60 hover:text-white transition-all cursor-pointer self-start sm:self-auto disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${isLoading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {!isLoading && !credentialsConfigured && (
        <div className="bg-amber-500/10 border border-amber-500/30 rounded-2xl p-4 flex items-start gap-3 text-xs text-amber-200">
          <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
          <div>
            <p className="font-bold text-amber-300">Razorpay Gateway Credentials Not Configured</p>
            <p className="text-amber-100/70 mt-0.5">
              Payment ledger inspection remains active. Refund initiation and live gateway status refreshes are disabled until merchant Razorpay keys are configured on the server.
            </p>
          </div>
        </div>
      )}

      {error && (
        <div className="bg-red-500/10 border border-red-500/30 rounded-2xl p-4 flex items-center justify-between gap-3 text-xs text-red-300">
          <div className="flex items-center gap-2 font-medium">
            <AlertTriangle className="h-4 w-4 shrink-0 text-red-400" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={triggerRefresh}
            className="inline-flex items-center gap-1 font-bold text-red-200 hover:underline cursor-pointer"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Retry
          </button>
        </div>
      )}

      {/* Search & Filters */}
      <div className="flex flex-col lg:flex-row gap-3">
        <div className="relative flex-1">
          <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-white/30" />
          <input
            type="text"
            placeholder="Search order #, customer, Razorpay order ID or payment ID..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full pl-10 pr-4 py-2.5 bg-white/5 border border-white/10 rounded-xl text-sm text-white placeholder-white/25 focus:outline-none focus:ring-2 focus:ring-[#4ade80]/30"
          />
        </div>
        <div className="flex flex-wrap gap-2 items-center">
          <select
            aria-label="Filter by transaction status"
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value as AdminTransactionStatusFilter);
              setPage(1);
            }}
            className="px-3.5 py-2.5 bg-[#0d1f13] border border-white/10 rounded-xl text-xs font-bold text-white/70 focus:outline-none focus:ring-2 focus:ring-[#4ade80]/30 cursor-pointer"
          >
            <option value="all">All Statuses</option>
            <option value="captured">Captured</option>
            <option value="authorized">Authorized</option>
            <option value="created">Created</option>
            <option value="partially_refunded">Partially Refunded</option>
            <option value="refunded">Refunded</option>
            <option value="failed">Failed</option>
          </select>

          <input
            type="date"
            aria-label="Filter from date"
            value={dateFrom}
            onChange={(e) => {
              setDateFrom(e.target.value);
              setPage(1);
            }}
            className="px-3 py-2 bg-[#0d1f13] border border-white/10 rounded-xl text-xs text-white/70"
          />
          <input
            type="date"
            aria-label="Filter to date"
            value={dateTo}
            onChange={(e) => {
              setDateTo(e.target.value);
              setPage(1);
            }}
            className="px-3 py-2 bg-[#0d1f13] border border-white/10 rounded-xl text-xs text-white/70"
          />

          <label className="flex items-center gap-1.5 px-3 py-2 bg-white/5 border border-white/10 rounded-xl text-xs font-bold text-white/70 cursor-pointer">
            <input
              type="checkbox"
              checked={anomaliesOnly}
              onChange={(e) => {
                setAnomaliesOnly(e.target.checked);
                setPage(1);
              }}
              className="rounded border-white/20"
            />
            Anomalies / Review
          </label>
        </div>
      </div>

      {/* Payments Table */}
      <div className="bg-white/5 border border-white/10 rounded-2xl overflow-hidden">
        {isLoading ? (
          <div className="flex items-center justify-center py-20">
            <div className="h-8 w-8 border-2 border-white/10 border-t-[#4ade80] rounded-full animate-spin" />
          </div>
        ) : payments.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-20 text-white/25 space-y-2">
            <CreditCard className="h-12 w-12 opacity-30" />
            <p className="font-bold text-lg">No payment transactions recorded</p>
            <p className="text-xs text-white/30">
              Verified Razorpay payment attempts, captures, and refunds will appear here.
            </p>
          </div>
        ) : (
          <>
            <div className="hidden lg:grid grid-cols-12 gap-3 px-6 py-3 border-b border-white/10 text-[10px] font-black text-white/30 uppercase tracking-wider">
              <div className="col-span-2">Order &amp; Customer</div>
              <div className="col-span-3">Gateway IDs</div>
              <div className="col-span-2">Status &amp; Settlement</div>
              <div className="col-span-2 text-right">Captured / Refunded</div>
              <div className="col-span-2 text-right">Dates</div>
              <div className="col-span-1 text-right">Detail</div>
            </div>

            <div className="divide-y divide-white/5">
              {payments.map((tx) => {
                const badge = TX_STATUS_BADGE[tx.tx_status] || TX_STATUS_BADGE.created;
                return (
                  <div
                    key={tx.id}
                    onClick={() => setActivePaymentId(tx.id)}
                    className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3 px-6 py-4 hover:bg-white/[0.03] cursor-pointer transition-colors items-center"
                  >
                    <div className="lg:col-span-2 min-w-0">
                      <p className="font-mono text-sm font-bold text-white truncate">
                        {tx.order_number}
                      </p>
                      <p className="text-xs text-white/45 truncate">{tx.customer_name}</p>
                      <p className="text-[10px] text-white/30 uppercase mt-0.5">
                        {tx.payment_method || 'razorpay'} · {formatCurrencyFromInr(tx.order_total_amount)}
                      </p>
                    </div>

                    <div className="lg:col-span-3 min-w-0 space-y-0.5">
                      <p className="font-mono text-[11px] text-white/70 truncate">
                        Order: {tx.razorpay_order_id || '—'}
                      </p>
                      <p className="font-mono text-[11px] text-white/50 truncate">
                        Pay: {tx.razorpay_payment_id || '—'}
                      </p>
                    </div>

                    <div className="lg:col-span-2 flex flex-wrap items-center gap-1.5">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded-full border text-[10px] font-bold ${badge.color}`}
                      >
                        {badge.label}
                      </span>
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded-full border text-[10px] font-bold ${
                          !tx.is_primary_settlement || tx.requires_manual_review
                            ? 'bg-amber-500/20 text-amber-300 border-amber-500/30'
                            : 'bg-white/5 text-white/50 border-white/10'
                        }`}
                      >
                        {tx.is_primary_settlement ? tx.reconciliation_status : 'Duplicate Capture'}
                      </span>
                    </div>

                    <div className="lg:col-span-2 text-left lg:text-right space-y-0.5">
                      <p className="text-sm font-bold text-[#b08953]">
                        {formatPaise(tx.captured_amount_paise || tx.amount_paise)}
                      </p>
                      <p className="text-[10px] text-white/45">
                        Ref: {formatPaise(tx.refunded_amount_paise)} · Avail:{' '}
                        {formatPaise(tx.available_refundable_paise)}
                      </p>
                    </div>

                    <div className="lg:col-span-2 text-left lg:text-right space-y-0.5">
                      <p className="text-[11px] text-white/60">
                        Paid: {formatDateTime(tx.payment_date)}
                      </p>
                      <p className="text-[10px] text-white/35">
                        Upd: {formatDateTime(tx.updated_at)}
                      </p>
                    </div>

                    <div className="lg:col-span-1 flex justify-end">
                      <ChevronRight className="h-4 w-4 text-white/30" />
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}

        {!isLoading && totalCount > 0 && (
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 px-6 py-4 border-t border-white/10 text-xs text-white/50">
            <span>
              Page {page} of {totalPages} ({totalCount} payment record(s))
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-white/70 font-bold disabled:opacity-40 cursor-pointer"
              >
                Previous
              </button>
              <button
                type="button"
                disabled={page >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="px-3 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-white/70 font-bold disabled:opacity-40 cursor-pointer"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>

      <AnimatePresence>
        {effectiveDrawerPaymentId && (
          <PaymentDetailDrawer
            key={effectiveDrawerPaymentId}
            paymentId={effectiveDrawerPaymentId}
            onClose={() => {
              setActivePaymentId(null);
              onClearExternalPaymentId();
            }}
            onOpenOrder={onOpenOrder}
            onMutated={async () => {
              triggerRefresh();
              await onMutated();
            }}
          />
        )}
      </AnimatePresence>
    </motion.div>
  );
}
