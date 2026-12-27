import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AdminRouteResponsePayload } from '@/lib/admin/products';
import {
  RazorpayApiError,
  isValidRazorpayOrderId,
  isValidRazorpayPaymentId,
  isValidRazorpayRefundId,
  normalizeRazorpayNotes,
  type RazorpayClient,
  type RazorpayRefundEntity,
} from '@/lib/payments/razorpay-client';
import { UUID_REGEX } from '@/lib/payments/razorpay-service';

const MAX_WORKER_BATCH = 100;
const MAX_GATEWAY_BATCH = 25;
const DEFAULT_DEADLINE_MS = 45_000;
const DEADLINE_SAFETY_MARGIN_MS = 1_500;

function assertServerOnly(context: string) {
  if (typeof window !== 'undefined') {
    throw new Error(`SECURITY VIOLATION: ${context} cannot execute in a browser environment.`);
  }
}

function hasRemainingBudget(deadlineAtMs: number | undefined, nowFn: () => number = Date.now): boolean {
  if (deadlineAtMs === undefined) return true;
  return deadlineAtMs - nowFn() > DEADLINE_SAFETY_MARGIN_MS;
}

function mapGatewayRefundStatus(
  status: unknown
): 'pending' | 'ambiguous' | 'processed' | 'failed' {
  const norm = String(status || '').trim().toLowerCase();
  if (norm === 'processed') return 'processed';
  if (norm === 'failed') return 'failed';
  if (norm === 'pending') return 'pending';
  return 'ambiguous';
}

export function verifyWorkerAuthorization(
  authorizationHeader: string | null | undefined,
  env: Record<string, string | undefined> = process.env
): { ok: true } | { ok: false; status: 401 | 503; code: string; error: string } {
  assertServerOnly('verifyWorkerAuthorization');

  const configuredSecret = (
    env.PAYMENT_RECONCILIATION_CRON_SECRET ||
    env.CRON_SECRET ||
    ''
  ).trim();

  if (!configuredSecret || configuredSecret.length < 32) {
    return {
      ok: false,
      status: 503,
      code: 'WORKER_SECRET_MISSING',
      error: 'Payment reconciliation worker secret is not configured.',
    };
  }

  const rawHeader = (authorizationHeader || '').trim();
  const match = rawHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return {
      ok: false,
      status: 401,
      code: 'WORKER_UNAUTHORIZED',
      error: 'Valid Bearer authorization token is required.',
    };
  }

  const providedHash = crypto.createHash('sha256').update(match[1].trim()).digest();
  const expectedHash = crypto.createHash('sha256').update(configuredSecret).digest();
  if (!crypto.timingSafeEqual(providedHash, expectedHash)) {
    return {
      ok: false,
      status: 401,
      code: 'WORKER_UNAUTHORIZED',
      error: 'Invalid worker authorization credentials.',
    };
  }

  return { ok: true };
}

export interface ExpiredReservationCleanupResult {
  attemptedOrders: number;
  releasedOrders: number;
  skippedUnverifiedGatewayOrders: number;
  stoppedEarlyByDeadline: boolean;
  failedOrders: Array<{ orderId: string; error: string }>;
}

/**
 * Releases expired pending Razorpay reservations one order per database transaction.
 * Strictly refuses to release any gateway-linked order unless it was individually
 * verified unpaid at Razorpay in the current reconciliation pass (or has zero gateway attempts).
 */
export async function runExpiredReservationCleanup(params: {
  getAdminClient: () => SupabaseClient;
  maxOrders?: number;
  now?: Date;
  onlyUnclaimed?: boolean;
  verifiedUnpaidGatewayOrderIds?: Set<string> | ReadonlyArray<string>;
  deadlineAtMs?: number;
  nowMsFn?: () => number;
}): Promise<ExpiredReservationCleanupResult> {
  assertServerOnly('runExpiredReservationCleanup');
  const adminClient = params.getAdminClient();
  const limit = Math.max(1, Math.min(MAX_WORKER_BATCH, Math.floor(params.maxOrders ?? 20)));
  const nowIso = (params.now || new Date()).toISOString();
  const verifiedSet =
    params.verifiedUnpaidGatewayOrderIds instanceof Set
      ? params.verifiedUnpaidGatewayOrderIds
      : new Set(params.verifiedUnpaidGatewayOrderIds || []);

  let query = adminClient
    .from('orders')
    .select('id, gateway_order_state, active_razorpay_order_id')
    .eq('payment_status', 'pending')
    .eq('status', 'New')
    .eq('reservation_status', 'active')
    .not('reservation_expires_at', 'is', null)
    .lte('reservation_expires_at', nowIso)
    .order('reservation_expires_at', { ascending: true })
    .limit(limit);

  if (params.onlyUnclaimed) {
    query = query.eq('gateway_order_state', 'unclaimed');
  }

  const { data: candidates, error: fetchErr } = await query;

  if (fetchErr) {
    throw new Error(`EXPIRED_CLEANUP_QUERY_FAILED: ${fetchErr.message}`);
  }

  const rows = candidates || [];
  const gatewayLinkedByAttempt = new Set<string>();
  if (rows.length > 0) {
    const candidateIds = rows.map((r) => String(r.id));
    const { data: attemptRows } = await adminClient
      .from('razorpay_order_attempts')
      .select('order_id, razorpay_order_id, status')
      .in('order_id', candidateIds);

    if (Array.isArray(attemptRows)) {
      for (const att of attemptRows) {
        const st = String(att.status || '');
        if (
          st === 'creating' ||
          st === 'reconciling' ||
          st === 'created' ||
          st === 'ambiguous' ||
          st === 'reconciled_absent' ||
          isValidRazorpayOrderId(att.razorpay_order_id)
        ) {
          gatewayLinkedByAttempt.add(String(att.order_id));
        }
      }
    }
  }

  let attemptedOrders = 0;
  let releasedOrders = 0;
  let skippedUnverifiedGatewayOrders = 0;
  let stoppedEarlyByDeadline = false;
  const failedOrders: Array<{ orderId: string; error: string }> = [];

  for (const row of rows) {
    if (!hasRemainingBudget(params.deadlineAtMs, params.nowMsFn)) {
      stoppedEarlyByDeadline = true;
      break;
    }

    const orderId = String(row.id);
    const isGatewayLinked =
      Boolean(row.active_razorpay_order_id) ||
      (row.gateway_order_state != null && String(row.gateway_order_state) !== 'unclaimed') ||
      gatewayLinkedByAttempt.has(orderId);

    if (isGatewayLinked && (params.onlyUnclaimed || !verifiedSet.has(orderId))) {
      skippedUnverifiedGatewayOrders += 1;
      continue;
    }

    attemptedOrders += 1;

    const { data, error } = await adminClient.rpc('release_expired_razorpay_reservations_atomic', {
      p_batch_size: 1,
      p_order_id: orderId,
    });

    if (error) {
      failedOrders.push({ orderId, error: error.message });
      continue;
    }

    const releasedCount =
      data && typeof data === 'object'
        ? Number((data as Record<string, unknown>).releasedCount ?? 0)
        : 0;
    if (releasedCount > 0) {
      releasedOrders += releasedCount;
    }
  }

  return {
    attemptedOrders,
    releasedOrders,
    skippedUnverifiedGatewayOrders,
    stoppedEarlyByDeadline,
    failedOrders,
  };
}

export interface GatewayReconciliationSummary {
  attemptsChecked: number;
  attemptsReconciledCreated: number;
  attemptsReconciledAbsent: number;
  capturedPaymentsFinalized: number;
  authorizedPaymentsRecorded: number;
  duplicateCapturesRecorded: number;
  verifiedUnpaidGatewayOrderIds: string[];
  stoppedEarlyByDeadline: boolean;
  errors: Array<{ orderId: string; error: string }>;
}

/**
 * Safely reconciles ambiguous gateway creation leases and checks unconfirmed / duplicate
 * gateway payments against Razorpay, processing one order at a time in bounded batches.
 */
export async function reconcilePendingGatewayAttempts(params: {
  getAdminClient: () => SupabaseClient;
  razorpayClient: RazorpayClient;
  maxOrders?: number;
  now?: Date;
  deadlineAtMs?: number;
  nowMsFn?: () => number;
}): Promise<GatewayReconciliationSummary> {
  assertServerOnly('reconcilePendingGatewayAttempts');
  const adminClient = params.getAdminClient();
  const limit = Math.max(1, Math.min(MAX_GATEWAY_BATCH, Math.floor(params.maxOrders ?? 10)));
  const nowIso = (params.now || new Date()).toISOString();

  const { data: attempts, error: queryErr } = await adminClient
    .from('razorpay_order_attempts')
    .select('id, order_id, receipt, razorpay_order_id, amount_paise, status, lease_expires_at')
    .in('status', ['creating', 'reconciling', 'ambiguous', 'reconciled_absent', 'created'])
    .order('created_at', { ascending: true })
    .limit(limit * 3);

  if (queryErr) {
    throw new Error(`RECONCILE_QUERY_FAILED: ${queryErr.message}`);
  }

  let attemptsChecked = 0;
  let attemptsReconciledCreated = 0;
  let attemptsReconciledAbsent = 0;
  let capturedPaymentsFinalized = 0;
  let authorizedPaymentsRecorded = 0;
  let duplicateCapturesRecorded = 0;
  let stoppedEarlyByDeadline = false;
  const errors: Array<{ orderId: string; error: string }> = [];
  const seenOrders = new Set<string>();
  const verifiedUnpaidSet = new Set<string>();
  const ineligibleForExpiry = new Set<string>();

  async function syncPaymentsForGatewayOrder(
    orderId: string,
    receipt: string,
    rzpOrderId: string,
    expectedPaise: number,
    orderPaymentStatus: string
  ): Promise<'CAPTURED' | 'AUTHORIZED' | 'UNPAID' | 'ERROR'> {
    const payments = await params.razorpayClient.fetchOrderPayments(rzpOrderId);
    const validCaptured = payments.filter(
      (p) =>
        isValidRazorpayPaymentId(p.id) &&
        p.status === 'captured' &&
        p.currency === 'INR' &&
        p.order_id === rzpOrderId &&
        Number(p.amount) === expectedPaise
    );

    if (validCaptured.length > 0) {
      let recordedTxIds = new Set<string>();
      if (orderPaymentStatus === 'paid' || orderPaymentStatus === 'partially_refunded') {
        const { data: existingTxRows } = await adminClient
          .from('payment_transactions')
          .select('razorpay_payment_id, status')
          .eq('order_id', orderId);
        if (Array.isArray(existingTxRows)) {
          recordedTxIds = new Set(
            existingTxRows
              .filter(
                (t) =>
                  t.razorpay_payment_id &&
                  (t.status === 'captured' ||
                    t.status === 'partially_refunded' ||
                    t.status === 'refunded')
              )
              .map((t) => String(t.razorpay_payment_id))
          );
        }
      }

      let hadError = false;
      for (const cap of validCaptured) {
        if (recordedTxIds.has(cap.id)) {
          continue;
        }
        const { data: finData, error: finErr } = await adminClient.rpc(
          'finalize_razorpay_payment_atomic',
          {
            p_order_id: orderId,
            p_receipt: receipt,
            p_razorpay_order_id: rzpOrderId,
            p_razorpay_payment_id: cap.id,
            p_razorpay_signature: null,
            p_amount_paise: cap.amount,
            p_currency: 'INR',
            p_gateway_status: 'captured',
            p_payment_method: cap.method ? String(cap.method) : null,
            p_verification_source: 'reconcile_poll',
            p_signature_verified: true,
            p_gateway_response: cap,
          }
        );
        if (finErr) {
          errors.push({ orderId, error: finErr.message });
          hadError = true;
        } else {
          recordedTxIds.add(cap.id);
          const outcome =
            finData && typeof finData === 'object'
              ? String((finData as Record<string, unknown>).outcome || '')
              : '';
          if (outcome === 'DUPLICATE_CAPTURE_ANOMALY') {
            duplicateCapturesRecorded += 1;
          } else if (outcome !== 'ALREADY_CAPTURED') {
            capturedPaymentsFinalized += 1;
          }
        }
      }
      return hadError ? 'ERROR' : 'CAPTURED';
    }

    if (orderPaymentStatus === 'pending') {
      const authorized = payments.find(
        (p) =>
          isValidRazorpayPaymentId(p.id) &&
          p.status === 'authorized' &&
          p.currency === 'INR' &&
          p.order_id === rzpOrderId &&
          Number(p.amount) === expectedPaise
      );
      if (authorized) {
        const { error: finErr } = await adminClient.rpc('finalize_razorpay_payment_atomic', {
          p_order_id: orderId,
          p_receipt: receipt,
          p_razorpay_order_id: rzpOrderId,
          p_razorpay_payment_id: authorized.id,
          p_razorpay_signature: null,
          p_amount_paise: authorized.amount,
          p_currency: 'INR',
          p_gateway_status: 'authorized',
          p_payment_method: authorized.method ? String(authorized.method) : null,
          p_verification_source: 'reconcile_poll',
          p_signature_verified: true,
          p_gateway_response: authorized,
        });
        if (finErr) {
          errors.push({ orderId, error: finErr.message });
          return 'ERROR';
        }
        authorizedPaymentsRecorded += 1;
        return 'AUTHORIZED';
      }
    }

    return 'UNPAID';
  }

  for (const row of attempts || []) {
    if (seenOrders.size >= limit) break;
    if (!hasRemainingBudget(params.deadlineAtMs, params.nowMsFn)) {
      stoppedEarlyByDeadline = true;
      break;
    }

    const orderId = String(row.order_id);
    if (seenOrders.has(orderId)) continue;

    // Skip live in-flight leases that have not expired yet
    if (
      (row.status === 'creating' || row.status === 'reconciling') &&
      row.lease_expires_at &&
      String(row.lease_expires_at) > nowIso
    ) {
      continue;
    }

    seenOrders.add(orderId);
    attemptsChecked += 1;

    try {
      const { data: orderRow, error: orderErr } = await adminClient
        .from('orders')
        .select(
          'id, order_number, user_id, guest_session_hash, status, payment_status, reservation_status, reservation_expires_at, cancellation_source, amount_paise'
        )
        .eq('id', orderId)
        .maybeSingle();

      if (orderErr || !orderRow) {
        if (orderErr) errors.push({ orderId, error: orderErr.message });
        continue;
      }

      const orderPaymentStatus = String(orderRow.payment_status || 'pending');
      const expectedPaise = Number(orderRow.amount_paise);
      const attemptReceipt = String(row.receipt || orderRow.order_number);

      if (row.status === 'created' && isValidRazorpayOrderId(row.razorpay_order_id)) {
        const syncOutcome = await syncPaymentsForGatewayOrder(
          orderId,
          attemptReceipt,
          row.razorpay_order_id,
          expectedPaise,
          orderPaymentStatus
        );
        if (syncOutcome === 'UNPAID' && !ineligibleForExpiry.has(orderId)) {
          verifiedUnpaidSet.add(orderId);
        } else {
          verifiedUnpaidSet.delete(orderId);
          ineligibleForExpiry.add(orderId);
        }
        continue;
      }

      if (orderPaymentStatus !== 'pending' && orderPaymentStatus !== 'failed') {
        continue;
      }

      const isActiveUnexpired =
        String(orderRow.reservation_status) === 'active' &&
        (!orderRow.reservation_expires_at || String(orderRow.reservation_expires_at) > nowIso);

      if (isActiveUnexpired) {
        const { data: claimData, error: claimErr } = await adminClient.rpc(
          'claim_razorpay_order_lease_atomic',
          {
            p_order_id: orderId,
            p_user_id: orderRow.user_id ?? null,
            p_guest_session_hash: orderRow.guest_session_hash ?? null,
            p_lease_ttl_seconds: 25,
          }
        );

        if (claimErr || !claimData || typeof claimData !== 'object') {
          if (claimErr) errors.push({ orderId, error: claimErr.message });
          continue;
        }

        const claim = claimData as Record<string, unknown>;
        if (claim.action !== 'RECONCILE_AT_GATEWAY') {
          continue;
        }

        const receipt = String(claim.receipt || attemptReceipt);
        const orders = await params.razorpayClient.fetchOrdersByReceipt(receipt);
        const matched = orders.find(
          (o) =>
            isValidRazorpayOrderId(o.id) &&
            (o.receipt ?? '').trim() === receipt &&
            o.currency === 'INR' &&
            Number(o.amount) === expectedPaise
        );

        if (matched) {
          const { error: compErr } = await adminClient.rpc('complete_razorpay_order_lease_atomic', {
            p_order_id: orderId,
            p_attempt_id: String(claim.attemptId),
            p_fencing_token: Number(claim.fencingToken),
            p_lease_token: String(claim.leaseToken),
            p_outcome: 'created',
            p_razorpay_order_id: matched.id,
            p_amount_paise: matched.amount,
            p_currency: 'INR',
            p_gateway_response: matched,
          });
          if (compErr) {
            errors.push({ orderId, error: compErr.message });
          } else {
            attemptsReconciledCreated += 1;
            await syncPaymentsForGatewayOrder(
              orderId,
              receipt,
              matched.id,
              expectedPaise,
              orderPaymentStatus
            );
          }
        } else if (orders.length === 0) {
          const { error: compErr } = await adminClient.rpc('complete_razorpay_order_lease_atomic', {
            p_order_id: orderId,
            p_attempt_id: String(claim.attemptId),
            p_fencing_token: Number(claim.fencingToken),
            p_lease_token: String(claim.leaseToken),
            p_outcome: 'reconciled_absent',
            p_error_code: 'WORKER_RECONCILED_ABSENT',
            p_error_description: 'Worker reconciliation lookup found zero gateway orders.',
          });
          if (compErr) {
            errors.push({ orderId, error: compErr.message });
          } else {
            attemptsReconciledAbsent += 1;
          }
        }
      } else if (attemptReceipt) {
        // Order expired or was system-cancelled while attempt remained without persisted gateway order ID:
        // Perform read-only receipt check so late/missed captures are still safely settled or flagged.
        const orders = await params.razorpayClient.fetchOrdersByReceipt(attemptReceipt);
        const matchingOrders = orders.filter(
          (o) =>
            isValidRazorpayOrderId(o.id) &&
            (o.receipt ?? '').trim() === attemptReceipt &&
            o.currency === 'INR' &&
            Number(o.amount) === expectedPaise
        );
        if (matchingOrders.length === 0 && orders.length === 0) {
          if (!ineligibleForExpiry.has(orderId)) {
            verifiedUnpaidSet.add(orderId);
          }
        } else {
          let allUnpaid = matchingOrders.length > 0;
          for (const matched of matchingOrders) {
            const syncOutcome = await syncPaymentsForGatewayOrder(
              orderId,
              attemptReceipt,
              matched.id,
              expectedPaise,
              orderPaymentStatus
            );
            if (syncOutcome !== 'UNPAID') {
              allUnpaid = false;
            }
          }
          if (allUnpaid && !ineligibleForExpiry.has(orderId)) {
            verifiedUnpaidSet.add(orderId);
          } else {
            verifiedUnpaidSet.delete(orderId);
            ineligibleForExpiry.add(orderId);
          }
        }
      }
    } catch (err) {
      verifiedUnpaidSet.delete(orderId);
      ineligibleForExpiry.add(orderId);
      errors.push({
        orderId,
        error: err instanceof Error ? err.message : 'Unexpected reconciliation error',
      });
    }
  }

  return {
    attemptsChecked,
    attemptsReconciledCreated,
    attemptsReconciledAbsent,
    capturedPaymentsFinalized,
    authorizedPaymentsRecorded,
    duplicateCapturesRecorded,
    verifiedUnpaidGatewayOrderIds: Array.from(verifiedUnpaidSet),
    stoppedEarlyByDeadline,
    errors,
  };
}

export interface ExecuteRefundInput {
  orderId: string;
  amountPaise: number;
  idempotencyKey: string;
  reason?: string | null;
  actorAdminId?: string | null;
  allowSystemRefund?: boolean;
  paymentTransactionId?: string | null;
  leaseTtlSeconds?: number;
}

/**
 * Executes or reconciles an idempotent Razorpay refund using deployed refund RPCs
 * and exact correlation metadata (internal_refund_id + idempotency_key).
 */
export async function executeRazorpayRefund(
  input: ExecuteRefundInput,
  deps: {
    getAdminClient: () => SupabaseClient;
    razorpayClient: RazorpayClient;
  }
): Promise<{
  outcome: string;
  refundId: string;
  razorpayRefundId?: string | null;
  refundStatus?: string | null;
  transactionStatus?: string | null;
}> {
  assertServerOnly('executeRazorpayRefund');

  if (!UUID_REGEX.test(input.orderId)) {
    throw new Error('REFUND_VALIDATION: Valid orderId UUID is required.');
  }
  if (!Number.isInteger(input.amountPaise) || input.amountPaise <= 0) {
    throw new Error('REFUND_VALIDATION: Positive integer paise amount is required.');
  }
  if (!input.idempotencyKey || input.idempotencyKey.trim().length < 10) {
    throw new Error('REFUND_VALIDATION: Idempotency key must be at least 10 characters.');
  }

  const adminClient = deps.getAdminClient();
  const cleanIdem = input.idempotencyKey.trim();

  const { data: claimRaw, error: claimErr } = await adminClient.rpc('claim_razorpay_refund_atomic', {
    p_order_id: input.orderId,
    p_refund_amount_paise: input.amountPaise,
    p_idempotency_key: cleanIdem,
    p_reason: input.reason ?? null,
    p_actor_admin_id: input.actorAdminId ?? null,
    p_allow_system_refund: Boolean(input.allowSystemRefund),
    p_payment_transaction_id: input.paymentTransactionId ?? null,
    p_lease_ttl_seconds: input.leaseTtlSeconds ?? 25,
  });

  if (claimErr || !claimRaw || typeof claimRaw !== 'object') {
    throw new Error(claimErr?.message || 'Failed to claim refund lease.');
  }

  const claim = claimRaw as Record<string, unknown>;
  const action = String(claim.action || '');
  const refundId = String(claim.refundId || '');

  if (action === 'ALREADY_PROCESSED' || action === 'IN_FLIGHT') {
    return {
      outcome: action,
      refundId,
      razorpayRefundId: claim.razorpayRefundId ? String(claim.razorpayRefundId) : null,
    };
  }

  const fencingToken = Number(claim.fencingToken);
  const leaseToken = String(claim.leaseToken || '');
  const razorpayPaymentId = String(claim.razorpayPaymentId || '');
  const expectedPaise = Number(claim.amountPaise ?? input.amountPaise);

  if (action === 'CALL_GATEWAY_REFUND') {
    let gwRefund: RazorpayRefundEntity;
    try {
      gwRefund = await deps.razorpayClient.createRefund(razorpayPaymentId, {
        amountPaise: expectedPaise,
        speed: 'normal',
        receipt: refundId,
        idempotencyKey: cleanIdem,
        notes: {
          internal_refund_id: refundId,
          idempotency_key: cleanIdem,
          order_id: input.orderId,
        },
      });
    } catch (err) {
      const apiErr = err instanceof RazorpayApiError ? err : null;
      const failOutcome = apiErr?.isDefinitiveRejection ? 'failed' : 'ambiguous';
      await adminClient.rpc('reconcile_razorpay_refund_atomic', {
        p_refund_id: refundId,
        p_fencing_token: fencingToken,
        p_lease_token: leaseToken,
        p_razorpay_payment_id: razorpayPaymentId,
        p_razorpay_refund_id: null,
        p_amount_paise: expectedPaise,
        p_outcome: failOutcome,
        p_error_code: apiErr?.gatewayCode ?? apiErr?.kind ?? 'REFUND_GATEWAY_ERROR',
        p_error_description: apiErr?.message ?? 'Razorpay refund request failed.',
        p_currency: 'INR',
      });
      return { outcome: failOutcome.toUpperCase(), refundId, refundStatus: failOutcome };
    }

    const mappedOutcome = mapGatewayRefundStatus(gwRefund.status);

    const { data: recData, error: recErr } = await adminClient.rpc(
      'reconcile_razorpay_refund_atomic',
      {
        p_refund_id: refundId,
        p_fencing_token: fencingToken,
        p_lease_token: leaseToken,
        p_razorpay_payment_id: gwRefund.payment_id,
        p_razorpay_refund_id: gwRefund.id,
        p_amount_paise: gwRefund.amount,
        p_outcome: mappedOutcome,
        p_gateway_response: gwRefund,
        p_currency: gwRefund.currency,
      }
    );

    if (recErr) {
      throw new Error(recErr.message);
    }

    const rec = (recData || {}) as Record<string, unknown>;
    return {
      outcome: String(rec.outcome || mappedOutcome.toUpperCase()),
      refundId,
      razorpayRefundId: gwRefund.id,
      refundStatus: rec.refundStatus ? String(rec.refundStatus) : mappedOutcome,
      transactionStatus: rec.transactionStatus ? String(rec.transactionStatus) : null,
    };
  }

  if (action === 'RECONCILE_AT_GATEWAY') {
    const existingRzpRefundId = claim.razorpayRefundId ? String(claim.razorpayRefundId) : null;
    let matched: RazorpayRefundEntity | undefined;
    try {
      if (existingRzpRefundId && isValidRazorpayRefundId(existingRzpRefundId)) {
        const fetched = await deps.razorpayClient.fetchRefund(existingRzpRefundId);
        const notes = normalizeRazorpayNotes(fetched.notes);
        const noteInternalConflict =
          notes.internal_refund_id && notes.internal_refund_id !== refundId;
        const noteIdemConflict =
          notes.idempotency_key && notes.idempotency_key !== cleanIdem;
        if (!noteInternalConflict && !noteIdemConflict) {
          matched = fetched;
        }
      } else {
        const paymentRefunds = await deps.razorpayClient.fetchPaymentRefunds(razorpayPaymentId);
        // Deterministic match ONLY by notes.internal_refund_id or notes.idempotency_key (never by amount)
        matched = paymentRefunds.find((r) => {
          const notes = normalizeRazorpayNotes(r.notes);
          return notes.internal_refund_id === refundId || notes.idempotency_key === cleanIdem;
        });
      }
    } catch (err) {
      const apiErr = err instanceof RazorpayApiError ? err : null;
      await adminClient.rpc('reconcile_razorpay_refund_atomic', {
        p_refund_id: refundId,
        p_fencing_token: fencingToken,
        p_lease_token: leaseToken,
        p_razorpay_payment_id: razorpayPaymentId,
        p_razorpay_refund_id: existingRzpRefundId,
        p_amount_paise: expectedPaise,
        p_outcome: 'ambiguous',
        p_error_code: apiErr?.gatewayCode ?? apiErr?.kind ?? 'REFUND_RECONCILE_ERROR',
        p_error_description: apiErr?.message ?? 'Failed to fetch refunds from Razorpay.',
        p_currency: 'INR',
      });
      return { outcome: 'AMBIGUOUS', refundId, refundStatus: 'ambiguous' };
    }

    if (!matched) {
      // Keep ambiguous until exact correlation or operator check confirms absence
      await adminClient.rpc('reconcile_razorpay_refund_atomic', {
        p_refund_id: refundId,
        p_fencing_token: fencingToken,
        p_lease_token: leaseToken,
        p_razorpay_payment_id: razorpayPaymentId,
        p_razorpay_refund_id: existingRzpRefundId,
        p_amount_paise: expectedPaise,
        p_outcome: 'ambiguous',
        p_error_code: 'REFUND_NOT_CORRELATED_AT_GATEWAY',
        p_error_description:
          'No correlated refund found at Razorpay for internal_refund_id/idempotency_key.',
        p_currency: 'INR',
      });
      return { outcome: 'AMBIGUOUS_NOT_FOUND', refundId, refundStatus: 'ambiguous' };
    }

    const mappedOutcome = mapGatewayRefundStatus(matched.status);

    const { data: recData, error: recErr } = await adminClient.rpc(
      'reconcile_razorpay_refund_atomic',
      {
        p_refund_id: refundId,
        p_fencing_token: fencingToken,
        p_lease_token: leaseToken,
        p_razorpay_payment_id: matched.payment_id,
        p_razorpay_refund_id: matched.id,
        p_amount_paise: matched.amount,
        p_outcome: mappedOutcome,
        p_gateway_response: matched,
        p_currency: matched.currency,
      }
    );

    if (recErr) {
      throw new Error(recErr.message);
    }

    const rec = (recData || {}) as Record<string, unknown>;
    return {
      outcome: String(rec.outcome || mappedOutcome.toUpperCase()),
      refundId,
      razorpayRefundId: matched.id,
      refundStatus: rec.refundStatus ? String(rec.refundStatus) : mappedOutcome,
      transactionStatus: rec.transactionStatus ? String(rec.transactionStatus) : null,
    };
  }

  throw new Error(`Unexpected refund claim action: ${action}`);
}

export interface RefundReconciliationSummary {
  checked: number;
  resolvedProcessed: number;
  resolvedFailed: number;
  stillAmbiguousOrPending: number;
  stoppedEarlyByDeadline: boolean;
  errors: Array<{ refundId: string; error: string }>;
}

/**
 * Recovers incomplete, pending, ambiguous, or expired-lease refunds using persisted
 * refund identities, original idempotency keys, fencing tokens, and authoritative
 * Razorpay refund state without creating duplicate refunds or matching by amount alone.
 */
export async function reconcilePendingRefunds(params: {
  getAdminClient: () => SupabaseClient;
  razorpayClient: RazorpayClient;
  maxRefunds?: number;
  now?: Date;
  deadlineAtMs?: number;
  nowMsFn?: () => number;
}): Promise<RefundReconciliationSummary> {
  assertServerOnly('reconcilePendingRefunds');
  const adminClient = params.getAdminClient();
  const limit = Math.max(1, Math.min(MAX_GATEWAY_BATCH, Math.floor(params.maxRefunds ?? 10)));
  const nowIso = (params.now || new Date()).toISOString();

  const { data: rows, error } = await adminClient
    .from('payment_refunds')
    .select(
      'id, order_id, payment_transaction_id, razorpay_payment_id, razorpay_refund_id, idempotency_key, requested_amount_paise, status, lease_expires_at, reason'
    )
    .in('status', ['requested', 'submitting', 'reconciling', 'pending', 'ambiguous'])
    .order('created_at', { ascending: true })
    .limit(limit * 2);

  if (error) {
    throw new Error(`REFUND_RECONCILE_QUERY_FAILED: ${error.message}`);
  }

  let checked = 0;
  let resolvedProcessed = 0;
  let resolvedFailed = 0;
  let stillAmbiguousOrPending = 0;
  let stoppedEarlyByDeadline = false;
  const errors: Array<{ refundId: string; error: string }> = [];

  for (const row of rows || []) {
    if (checked >= limit) break;
    if (!hasRemainingBudget(params.deadlineAtMs, params.nowMsFn)) {
      stoppedEarlyByDeadline = true;
      break;
    }

    const rowStatus = String(row.status || '');
    if (
      (rowStatus === 'submitting' || rowStatus === 'reconciling') &&
      row.lease_expires_at &&
      String(row.lease_expires_at) > nowIso
    ) {
      continue;
    }

    const refundId = String(row.id);
    const orderId = String(row.order_id || '');
    const idempotencyKey = String(row.idempotency_key || '');
    const amountPaise = Number(row.requested_amount_paise ?? 0);

    if (!UUID_REGEX.test(orderId) || !Number.isInteger(amountPaise) || amountPaise <= 0 || idempotencyKey.trim().length < 10) {
      errors.push({ refundId, error: 'Malformed persisted refund metadata.' });
      continue;
    }

    checked += 1;

    try {
      const outcome = await executeRazorpayRefund(
        {
          orderId,
          paymentTransactionId: row.payment_transaction_id ? String(row.payment_transaction_id) : null,
          amountPaise,
          idempotencyKey,
          reason: row.reason ? String(row.reason) : null,
          allowSystemRefund: true,
        },
        {
          getAdminClient: params.getAdminClient,
          razorpayClient: params.razorpayClient,
        }
      );

      if (outcome.refundStatus === 'processed' || outcome.outcome === 'ALREADY_PROCESSED') {
        resolvedProcessed += 1;
      } else if (outcome.refundStatus === 'failed') {
        resolvedFailed += 1;
      } else {
        stillAmbiguousOrPending += 1;
      }
    } catch (err) {
      errors.push({
        refundId,
        error: err instanceof Error ? err.message : 'Unexpected refund recovery failure.',
      });
    }
  }

  return {
    checked,
    resolvedProcessed,
    resolvedFailed,
    stillAmbiguousOrPending,
    stoppedEarlyByDeadline,
    errors,
  };
}

/**
 * Replays parked webhook events ('ambiguous_reconciliation', 'unmatched_order', 'failed')
 * by fetching authoritative Razorpay refund/payment entities and binding strictly via IDs/notes.
 */
export async function reconcileAmbiguousRefundWebhooks(params: {
  getAdminClient: () => SupabaseClient;
  razorpayClient: RazorpayClient;
  maxEvents?: number;
  deadlineAtMs?: number;
  nowMsFn?: () => number;
}): Promise<{
  checked: number;
  reconciled: number;
  stoppedEarlyByDeadline: boolean;
  errors: Array<{ eventId: string; error: string }>;
}> {
  assertServerOnly('reconcileAmbiguousRefundWebhooks');
  const adminClient = params.getAdminClient();
  const limit = Math.max(1, Math.min(MAX_GATEWAY_BATCH, Math.floor(params.maxEvents ?? 10)));

  const { data: events, error } = await adminClient
    .from('payment_webhook_events')
    .select('event_id, event_type, razorpay_order_id, razorpay_refund_id, razorpay_payment_id, payload_sha256, processing_status')
    .in('processing_status', ['ambiguous_reconciliation', 'unmatched_order', 'failed'])
    .order('received_at', { ascending: true })
    .limit(limit);

  if (error) {
    throw new Error(`AMBIGUOUS_WEBHOOK_QUERY_FAILED: ${error.message}`);
  }

  let checked = 0;
  let reconciled = 0;
  let stoppedEarlyByDeadline = false;
  const errors: Array<{ eventId: string; error: string }> = [];

  for (const evt of events || []) {
    if (!hasRemainingBudget(params.deadlineAtMs, params.nowMsFn)) {
      stoppedEarlyByDeadline = true;
      break;
    }

    const eventId = String(evt.event_id);
    const eventType = String(evt.event_type || '');
    const rfndId = evt.razorpay_refund_id ? String(evt.razorpay_refund_id) : '';
    const payId = evt.razorpay_payment_id ? String(evt.razorpay_payment_id) : '';

    if (isValidRazorpayRefundId(rfndId)) {
      checked += 1;
      try {
        const authRefund = await params.razorpayClient.fetchRefund(rfndId);
        const notes = normalizeRazorpayNotes(authRefund.notes);
        const internalRefundId =
          typeof notes.internal_refund_id === 'string' && UUID_REGEX.test(notes.internal_refund_id)
            ? notes.internal_refund_id
            : null;
        const idempotencyKey =
          typeof notes.idempotency_key === 'string' && notes.idempotency_key.trim().length >= 10
            ? notes.idempotency_key.trim()
            : null;

        const mappedOutcome = mapGatewayRefundStatus(authRefund.status);

        const { data: res, error: recErr } = await adminClient.rpc(
          'reconcile_razorpay_refund_atomic',
          {
            p_refund_id: internalRefundId,
            p_fencing_token: null,
            p_lease_token: null,
            p_razorpay_payment_id: authRefund.payment_id,
            p_razorpay_refund_id: authRefund.id,
            p_amount_paise: authRefund.amount,
            p_outcome: mappedOutcome,
            p_webhook_event_id: eventId,
            p_webhook_event_type: eventType || 'refund.processed',
            p_payload_sha256: String(evt.payload_sha256),
            p_gateway_response: authRefund,
            p_currency: authRefund.currency,
            p_idempotency_key: idempotencyKey,
          }
        );

        if (recErr) {
          errors.push({ eventId, error: recErr.message });
        } else if (
          res &&
          typeof res === 'object' &&
          (res as Record<string, unknown>).outcome !== 'AMBIGUOUS_REFUND_RECONCILIATION_REQUIRED'
        ) {
          reconciled += 1;
        }
      } catch (err) {
        errors.push({
          eventId,
          error: err instanceof Error ? err.message : 'Failed to reconcile ambiguous refund webhook.',
        });
      }
      continue;
    }

    if (isValidRazorpayPaymentId(payId)) {
      checked += 1;
      try {
        const authPayment = await params.razorpayClient.fetchPayment(payId);
        const rzpOrderId =
          isValidRazorpayOrderId(authPayment.order_id)
            ? authPayment.order_id
            : isValidRazorpayOrderId(evt.razorpay_order_id)
              ? String(evt.razorpay_order_id)
              : null;

        if (!rzpOrderId || authPayment.currency !== 'INR') {
          continue;
        }

        const authStatus = String(authPayment.status || '').toLowerCase();
        if (authStatus !== 'captured' && authStatus !== 'authorized' && authStatus !== 'failed') {
          continue;
        }

        const { data: finData, error: finErr } = await adminClient.rpc(
          'finalize_razorpay_payment_atomic',
          {
            p_order_id: null,
            p_receipt: null,
            p_razorpay_order_id: rzpOrderId,
            p_razorpay_payment_id: payId,
            p_razorpay_signature: null,
            p_amount_paise: authPayment.amount,
            p_currency: 'INR',
            p_gateway_status: authStatus,
            p_payment_method: authPayment.method ? String(authPayment.method) : null,
            p_verification_source: 'reconcile_poll',
            p_signature_verified: true,
            p_webhook_event_id: eventId,
            p_webhook_event_type: eventType || `payment.${authStatus}`,
            p_payload_sha256: String(evt.payload_sha256),
            p_error_code: authPayment.error_code ?? null,
            p_error_description: authPayment.error_description ?? null,
            p_gateway_response: authPayment,
          }
        );

        if (finErr) {
          errors.push({ eventId, error: finErr.message });
        } else if (
          finData &&
          typeof finData === 'object' &&
          (finData as Record<string, unknown>).outcome !== 'UNMATCHED_GATEWAY_ORDER'
        ) {
          reconciled += 1;
        }
      } catch (err) {
        errors.push({
          eventId,
          error: err instanceof Error ? err.message : 'Failed to replay parked payment webhook.',
        });
      }
    }
  }

  return {
    checked,
    reconciled,
    stoppedEarlyByDeadline,
    errors,
  };
}

async function detectPendingGatewayWorkWithoutCredentials(
  adminClient: SupabaseClient
): Promise<boolean> {
  const [attemptsRes, refundsRes, webhooksRes] = await Promise.all([
    adminClient
      .from('razorpay_order_attempts')
      .select('id')
      .in('status', ['creating', 'reconciling', 'ambiguous', 'reconciled_absent', 'created'])
      .limit(1),
    adminClient
      .from('payment_refunds')
      .select('id')
      .in('status', ['requested', 'submitting', 'reconciling', 'pending', 'ambiguous'])
      .limit(1),
    adminClient
      .from('payment_webhook_events')
      .select('event_id')
      .in('processing_status', ['ambiguous_reconciliation', 'unmatched_order', 'failed'])
      .limit(1),
  ]);

  const hasAttempts = Array.isArray(attemptsRes.data) && attemptsRes.data.length > 0;
  const hasRefunds = Array.isArray(refundsRes.data) && refundsRes.data.length > 0;
  const hasWebhooks = Array.isArray(webhooksRes.data) && webhooksRes.data.length > 0;

  return hasAttempts || hasRefunds || hasWebhooks;
}

export async function handlePaymentReconcileWorkerPost(
  rawBody: unknown,
  deps: {
    authorizationHeader: string | null | undefined;
    getAdminClient: () => SupabaseClient;
    getRazorpayClient?: () => RazorpayClient | null;
    env?: Record<string, string | undefined>;
    now?: Date;
    nowMsFn?: () => number;
  }
): Promise<AdminRouteResponsePayload> {
  assertServerOnly('handlePaymentReconcileWorkerPost');

  const auth = verifyWorkerAuthorization(deps.authorizationHeader, deps.env);
  if (!auth.ok) {
    return { status: auth.status, body: { code: auth.code, error: auth.error } };
  }

  const nowMs = deps.nowMsFn ?? Date.now;
  const startedAtMs = nowMs();
  const runId = crypto.randomUUID();

  const body =
    rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? (rawBody as Record<string, unknown>)
      : {};
  const maxExpiredOrders =
    typeof body.maxExpiredOrders === 'number' ? body.maxExpiredOrders : 20;
  const maxReconcileOrders =
    typeof body.maxReconcileOrders === 'number' ? body.maxReconcileOrders : 10;
  const maxRefunds =
    typeof body.maxRefunds === 'number' ? body.maxRefunds : 10;
  const maxWebhookEvents =
    typeof body.maxWebhookEvents === 'number' ? body.maxWebhookEvents : 10;
  const requireGateway = body.requireGateway === true;
  const requestedDeadlineMs =
    typeof body.deadlineMs === 'number' ? body.deadlineMs : DEFAULT_DEADLINE_MS;
  const boundedDeadlineMs = Math.max(5_000, Math.min(55_000, Math.floor(requestedDeadlineMs)));
  const deadlineAtMs = startedAtMs + boundedDeadlineMs;

  try {
    const rzpClient = (() => {
      try {
        return deps.getRazorpayClient?.() ?? null;
      } catch {
        return null;
      }
    })();

    const adminClient = deps.getAdminClient();

    if (!rzpClient) {
      const pendingGatewayOrRefundWork = await detectPendingGatewayWorkWithoutCredentials(adminClient);
      const expiredCleanup = await runExpiredReservationCleanup({
        getAdminClient: () => adminClient,
        maxOrders: maxExpiredOrders,
        now: deps.now,
        onlyUnclaimed: true,
        deadlineAtMs,
        nowMsFn: nowMs,
      });

      const durationMs = Math.max(0, nowMs() - startedAtMs);
      const failClosed = requireGateway || pendingGatewayOrRefundWork;

      console.info(
        '[PaymentReconciliationWorker]',
        JSON.stringify({
          runId,
          status: failClosed ? 503 : 200,
          credentialsConfigured: false,
          pendingGatewayOrRefundWork,
          expiredReleased: expiredCleanup.releasedOrders,
          expiredAttempted: expiredCleanup.attemptedOrders,
          stoppedEarlyByDeadline: expiredCleanup.stoppedEarlyByDeadline,
          durationMs,
        })
      );

      if (failClosed) {
        return {
          status: 503,
          body: {
            ok: false,
            code: 'RAZORPAY_CREDENTIALS_MISSING',
            credentialsConfigured: false,
            error:
              'Razorpay credentials are not configured; pending gateway, refund, or webhook reconciliation cannot run.',
            expiredCleanup,
            gatewayReconciliation: { skipped: true, reason: 'RAZORPAY_CREDENTIALS_MISSING' },
            refundReconciliation: { skipped: true, reason: 'RAZORPAY_CREDENTIALS_MISSING' },
            ambiguousRefundWebhooks: { skipped: true, reason: 'RAZORPAY_CREDENTIALS_MISSING' },
            durationMs,
          },
        };
      }

      return {
        status: 200,
        body: {
          ok: true,
          credentialsConfigured: false,
          expiredCleanup,
          gatewayReconciliation: { skipped: true, reason: 'RAZORPAY_CREDENTIALS_MISSING' },
          refundReconciliation: { skipped: true, reason: 'RAZORPAY_CREDENTIALS_MISSING' },
          ambiguousRefundWebhooks: { skipped: true, reason: 'RAZORPAY_CREDENTIALS_MISSING' },
          durationMs,
        },
      };
    }

    // 1. Reconcile gateway attempts & recover missed captured/authorized/duplicate payments BEFORE expiry cleanup
    const gatewayReconciliation = await reconcilePendingGatewayAttempts({
      getAdminClient: () => adminClient,
      razorpayClient: rzpClient,
      maxOrders: maxReconcileOrders,
      now: deps.now,
      deadlineAtMs,
      nowMsFn: nowMs,
    });

    // 2. Release remaining expired unpaid inventory reservations (one atomic RPC per order).
    // Gateway-linked orders are ONLY eligible if individually verified unpaid above.
    const expiredCleanup = hasRemainingBudget(deadlineAtMs, nowMs)
      ? await runExpiredReservationCleanup({
          getAdminClient: () => adminClient,
          maxOrders: maxExpiredOrders,
          now: deps.now,
          onlyUnclaimed: false,
          verifiedUnpaidGatewayOrderIds: gatewayReconciliation.verifiedUnpaidGatewayOrderIds,
          deadlineAtMs,
          nowMsFn: nowMs,
        })
      : {
          attemptedOrders: 0,
          releasedOrders: 0,
          skippedUnverifiedGatewayOrders: 0,
          stoppedEarlyByDeadline: true,
          failedOrders: [],
        };

    // 3. Recover incomplete / ambiguous / pending refunds deterministically
    const refundReconciliation = hasRemainingBudget(deadlineAtMs, nowMs)
      ? await reconcilePendingRefunds({
          getAdminClient: () => adminClient,
          razorpayClient: rzpClient,
          maxRefunds,
          now: deps.now,
          deadlineAtMs,
          nowMsFn: nowMs,
        })
      : {
          checked: 0,
          resolvedProcessed: 0,
          resolvedFailed: 0,
          stillAmbiguousOrPending: 0,
          stoppedEarlyByDeadline: true,
          errors: [],
        };

    // 4. Replay parked refund & payment webhooks
    const ambiguousRefundWebhooks = hasRemainingBudget(deadlineAtMs, nowMs)
      ? await reconcileAmbiguousRefundWebhooks({
          getAdminClient: () => adminClient,
          razorpayClient: rzpClient,
          maxEvents: maxWebhookEvents,
          deadlineAtMs,
          nowMsFn: nowMs,
        })
      : {
          checked: 0,
          reconciled: 0,
          stoppedEarlyByDeadline: true,
          errors: [],
        };

    const stoppedEarlyByDeadline =
      gatewayReconciliation.stoppedEarlyByDeadline ||
      expiredCleanup.stoppedEarlyByDeadline ||
      refundReconciliation.stoppedEarlyByDeadline ||
      ambiguousRefundWebhooks.stoppedEarlyByDeadline;

    const durationMs = Math.max(0, nowMs() - startedAtMs);

    console.info(
      '[PaymentReconciliationWorker]',
      JSON.stringify({
        runId,
        status: 200,
        credentialsConfigured: true,
        attemptsChecked: gatewayReconciliation.attemptsChecked,
        capturedPaymentsFinalized: gatewayReconciliation.capturedPaymentsFinalized,
        authorizedPaymentsRecorded: gatewayReconciliation.authorizedPaymentsRecorded,
        duplicateCapturesRecorded: gatewayReconciliation.duplicateCapturesRecorded,
        expiredReleased: expiredCleanup.releasedOrders,
        skippedUnverifiedGatewayOrders: expiredCleanup.skippedUnverifiedGatewayOrders,
        refundsChecked: refundReconciliation.checked,
        refundsProcessed: refundReconciliation.resolvedProcessed,
        webhooksReconciled: ambiguousRefundWebhooks.reconciled,
        stoppedEarlyByDeadline,
        durationMs,
      })
    );

    return {
      status: 200,
      body: {
        ok: true,
        runId,
        credentialsConfigured: true,
        stoppedEarlyByDeadline,
        durationMs,
        expiredCleanup,
        gatewayReconciliation,
        refundReconciliation,
        ambiguousRefundWebhooks,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Worker execution failed.';
    console.error('[POST /api/internal/payments/reconcile error]:', {
      runId,
      error: msg,
    });
    return {
      status: 500,
      body: { error: 'Payment reconciliation worker encountered an error.' },
    };
  }
}
