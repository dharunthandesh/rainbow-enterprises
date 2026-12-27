import type { SupabaseClient } from '@supabase/supabase-js';
import type { AdminRouteResponsePayload } from '@/lib/admin/products';
import {
  RazorpayApiError,
  getRazorpayWebhookSecret,
  hasRazorpayWebhookSecretConfigured,
  isValidRazorpayOrderId,
  isValidRazorpayPaymentId,
  isValidRazorpayRefundId,
  normalizeRazorpayNotes,
  sha256HexRawBody,
  verifyRazorpayWebhookSignature,
  type RazorpayClient,
} from '@/lib/payments/razorpay-client';
import { UUID_REGEX } from '@/lib/payments/razorpay-service';

export interface RazorpayWebhookDeps {
  getAdminClient: () => SupabaseClient;
  getRazorpayClient: () => RazorpayClient;
  getWebhookSecret?: () => string;
  env?: Record<string, string | undefined>;
  onUnsupportedFinancialEvent?: (details: {
    eventId: string;
    eventType: string;
    payloadSha256: string;
    paymentId: string | null;
    refundId: string | null;
  }) => void | Promise<void>;
}

const PAYMENT_OR_ORDER_EVENTS = new Set([
  'payment.captured',
  'payment.authorized',
  'payment.failed',
  'order.paid',
]);

const REFUND_EVENTS = new Set(['refund.created', 'refund.processed', 'refund.failed']);

/**
 * Processes Razorpay webhooks with strict raw-body HMAC verification and authoritative gateway refetch.
 * Runs independently of ONLINE_PAYMENTS_ENABLED so existing orders and refunds always reconcile safely.
 */
export async function handleRazorpayWebhookPost(
  params: {
    rawBody: string | Buffer;
    signatureHeader: string | null | undefined;
    eventIdHeader: string | null | undefined;
  },
  deps: RazorpayWebhookDeps
): Promise<AdminRouteResponsePayload> {
  try {
    const runtimeEnv = deps.env ?? process.env;
    let webhookSecret: string;
    try {
      if (deps.getWebhookSecret) {
        webhookSecret = deps.getWebhookSecret();
      } else {
        if (!hasRazorpayWebhookSecretConfigured(runtimeEnv)) {
          throw new Error('RAZORPAY_WEBHOOK_SECRET_MISSING');
        }
        webhookSecret = getRazorpayWebhookSecret(runtimeEnv);
      }
    } catch {
      return {
        status: 503,
        body: {
          code: 'RAZORPAY_WEBHOOK_SECRET_MISSING',
          error: 'Razorpay webhook verification is not configured on the server.',
        },
      };
    }

    const rawText = Buffer.isBuffer(params.rawBody)
      ? params.rawBody.toString('utf8')
      : String(params.rawBody ?? '');
    if (!rawText) {
      return { status: 400, body: { code: 'WEBHOOK_EMPTY_BODY', error: 'Empty webhook body.' } };
    }

    if (
      !verifyRazorpayWebhookSignature({
        rawBody: params.rawBody,
        signatureHeader: params.signatureHeader,
        webhookSecret,
      })
    ) {
      return {
        status: 401,
        body: { code: 'INVALID_WEBHOOK_SIGNATURE', error: 'Invalid Razorpay webhook signature.' },
      };
    }

    const eventId = (params.eventIdHeader || '').trim();
    if (eventId.length < 4 || eventId.length > 128) {
      return {
        status: 400,
        body: {
          code: 'WEBHOOK_EVENT_ID_REQUIRED',
          error: 'Valid X-Razorpay-Event-Id header is required.',
        },
      };
    }

    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { status: 400, body: { code: 'INVALID_WEBHOOK_JSON', error: 'Invalid webhook payload.' } };
      }
      payload = parsed as Record<string, unknown>;
    } catch {
      return { status: 400, body: { code: 'INVALID_WEBHOOK_JSON', error: 'Malformed JSON body.' } };
    }

    const eventType = typeof payload.event === 'string' ? payload.event.trim() : '';
    if (!eventType) {
      return { status: 400, body: { code: 'WEBHOOK_EVENT_REQUIRED', error: 'Webhook event name missing.' } };
    }

    let razorpayClient: RazorpayClient;
    try {
      razorpayClient = deps.getRazorpayClient();
    } catch {
      return {
        status: 503,
        body: {
          code: 'RAZORPAY_CREDENTIALS_MISSING',
          error: 'Razorpay API credentials required to verify webhook state at gateway.',
        },
      };
    }

    const payloadSha256 = sha256HexRawBody(params.rawBody);
    const adminClient = deps.getAdminClient();
    const entities =
      payload.payload && typeof payload.payload === 'object'
        ? (payload.payload as Record<string, unknown>)
        : {};

    if (PAYMENT_OR_ORDER_EVENTS.has(eventType)) {
      const paymentWrapper = entities.payment as Record<string, unknown> | undefined;
      const paymentEntity =
        paymentWrapper && typeof paymentWrapper.entity === 'object'
          ? (paymentWrapper.entity as Record<string, unknown>)
          : undefined;

      const orderWrapper = entities.order as Record<string, unknown> | undefined;
      const orderEntity =
        orderWrapper && typeof orderWrapper.entity === 'object'
          ? (orderWrapper.entity as Record<string, unknown>)
          : undefined;

      const rawPaymentId = paymentEntity?.id;
      const rawOrderId = paymentEntity?.order_id ?? orderEntity?.id;

      if (!isValidRazorpayPaymentId(rawPaymentId) || !isValidRazorpayOrderId(rawOrderId)) {
        return {
          status: 422,
          body: {
            code: 'WEBHOOK_FINANCIAL_ENTITY_INCOMPLETE',
            error: 'Payment webhook lacked valid gateway order/payment identifiers.',
          },
        };
      }

      // Refetch authoritative payment directly from Razorpay API
      let authPayment;
      try {
        authPayment = await razorpayClient.fetchPayment(rawPaymentId);
      } catch (err) {
        const apiErr = err instanceof RazorpayApiError ? err : null;
        return {
          status: 503,
          body: {
            code: 'GATEWAY_REFETCH_FAILED',
            error: apiErr?.message || 'Unable to refetch authoritative payment from Razorpay.',
          },
        };
      }

      if (authPayment.order_id !== rawOrderId) {
        return {
          status: 409,
          body: {
            code: 'WEBHOOK_PAYMENT_ORDER_MISMATCH',
            error: 'Fetched Razorpay payment order_id does not match webhook payload.',
          },
        };
      }

      if (authPayment.currency !== 'INR') {
        return {
          status: 409,
          body: {
            code: 'WEBHOOK_CURRENCY_MISMATCH',
            error: `Unsupported currency "${authPayment.currency}".`,
          },
        };
      }

      const authStatus = String(authPayment.status || '').toLowerCase();
      if (authStatus !== 'captured' && authStatus !== 'authorized' && authStatus !== 'failed') {
        if (deps.onUnsupportedFinancialEvent) {
          await deps.onUnsupportedFinancialEvent({
            eventId,
            eventType,
            payloadSha256,
            paymentId: rawPaymentId,
            refundId: null,
          });
        }
        return {
          status: 202,
          body: {
            received: true,
            code: 'WEBHOOK_STATUS_RECONCILED_EXTERNALLY',
            eventId,
            eventType,
            gatewayPaymentStatus: authStatus,
          },
        };
      }

      const receipt =
        typeof orderEntity?.receipt === 'string' && orderEntity.receipt.trim()
          ? orderEntity.receipt.trim()
          : null;

      const { data, error } = await adminClient.rpc('finalize_razorpay_payment_atomic', {
        p_order_id: null,
        p_receipt: receipt,
        p_razorpay_order_id: rawOrderId,
        p_razorpay_payment_id: rawPaymentId,
        p_razorpay_signature: params.signatureHeader?.trim() || null,
        p_amount_paise: authPayment.amount,
        p_currency: 'INR',
        p_gateway_status: authStatus,
        p_payment_method: authPayment.method ? String(authPayment.method) : null,
        p_verification_source: 'webhook',
        p_signature_verified: true,
        p_webhook_event_id: eventId,
        p_webhook_event_type: eventType,
        p_payload_sha256: payloadSha256,
        p_error_code: authPayment.error_code ?? null,
        p_error_description: authPayment.error_description ?? null,
        p_gateway_response: authPayment,
      });

      if (error) {
        if (error.message.startsWith('WEBHOOK_PAYLOAD_CONFLICT:')) {
          return {
            status: 409,
            body: { code: 'WEBHOOK_PAYLOAD_CONFLICT', error: error.message },
          };
        }
        console.error('[webhook finalize_razorpay_payment_atomic error]:', error.message);
        return {
          status: 500,
          body: { error: 'Failed to persist payment webhook event cleanly.' },
        };
      }

      return {
        status: 200,
        body: {
          received: true,
          eventId,
          eventType,
          result: data,
        },
      };
    }

    if (REFUND_EVENTS.has(eventType)) {
      const refundWrapper = entities.refund as Record<string, unknown> | undefined;
      const refundEntity =
        refundWrapper && typeof refundWrapper.entity === 'object'
          ? (refundWrapper.entity as Record<string, unknown>)
          : undefined;

      const rawRefundId = refundEntity?.id;
      const rawPaymentId = refundEntity?.payment_id;
      if (!isValidRazorpayRefundId(rawRefundId) || !isValidRazorpayPaymentId(rawPaymentId)) {
        return {
          status: 422,
          body: {
            code: 'WEBHOOK_REFUND_ENTITY_INCOMPLETE',
            error: 'Refund webhook lacked valid gateway refund/payment identifiers.',
          },
        };
      }

      // Refetch authoritative refund from Razorpay API
      let authRefund;
      try {
        authRefund = await razorpayClient.fetchRefund(rawRefundId);
      } catch (err) {
        const apiErr = err instanceof RazorpayApiError ? err : null;
        return {
          status: 503,
          body: {
            code: 'GATEWAY_REFETCH_FAILED',
            error: apiErr?.message || 'Unable to refetch authoritative refund from Razorpay.',
          },
        };
      }

      if (authRefund.payment_id !== rawPaymentId) {
        return {
          status: 409,
          body: {
            code: 'WEBHOOK_REFUND_PAYMENT_MISMATCH',
            error: 'Fetched Razorpay refund payment_id does not match webhook payload.',
          },
        };
      }

      if (authRefund.currency !== 'INR' || !Number.isInteger(authRefund.amount) || authRefund.amount <= 0) {
        return {
          status: 409,
          body: {
            code: 'WEBHOOK_REFUND_INVALID_AMOUNT',
            error: 'Refund currency must be INR with positive integer paise amount.',
          },
        };
      }

      const notes = normalizeRazorpayNotes(authRefund.notes);
      const internalRefundId =
        typeof notes.internal_refund_id === 'string' && UUID_REGEX.test(notes.internal_refund_id)
          ? notes.internal_refund_id
          : null;
      const idempotencyKey =
        typeof notes.idempotency_key === 'string' && notes.idempotency_key.trim().length >= 10
          ? notes.idempotency_key.trim()
          : null;

      const rawRefundStatus = String(authRefund.status || '').toLowerCase();
      const mappedOutcome: 'pending' | 'ambiguous' | 'processed' | 'failed' =
        rawRefundStatus === 'processed'
          ? 'processed'
          : rawRefundStatus === 'failed'
            ? 'failed'
            : rawRefundStatus === 'pending'
              ? 'pending'
              : 'ambiguous';

      const { data, error } = await adminClient.rpc('reconcile_razorpay_refund_atomic', {
        p_refund_id: internalRefundId,
        p_fencing_token: null,
        p_lease_token: null,
        p_razorpay_payment_id: authRefund.payment_id,
        p_razorpay_refund_id: authRefund.id,
        p_amount_paise: authRefund.amount,
        p_outcome: mappedOutcome,
        p_webhook_event_id: eventId,
        p_webhook_event_type: eventType,
        p_payload_sha256: payloadSha256,
        p_gateway_response: authRefund,
        p_currency: 'INR',
        p_idempotency_key: idempotencyKey,
      });

      if (error) {
        if (error.message.startsWith('WEBHOOK_PAYLOAD_CONFLICT:')) {
          return {
            status: 409,
            body: { code: 'WEBHOOK_PAYLOAD_CONFLICT', error: error.message },
          };
        }
        console.error('[webhook reconcile_razorpay_refund_atomic error]:', error.message);
        return {
          status: 500,
          body: { error: 'Failed to reconcile refund webhook event.' },
        };
      }

      return {
        status: 200,
        body: {
          received: true,
          eventId,
          eventType,
          result: data,
        },
      };
    }

    // Unsupported but authenticated webhook event: refetch/preserve financial link if present,
    // log durably, and acknowledge cleanly (202) to avoid infinite gateway retry loops.
    const disputeWrapper = entities.dispute as Record<string, unknown> | undefined;
    const disputeEntity =
      disputeWrapper && typeof disputeWrapper.entity === 'object'
        ? (disputeWrapper.entity as Record<string, unknown>)
        : undefined;
    const fallbackPaymentWrapper = entities.payment as Record<string, unknown> | undefined;
    const fallbackPaymentEntity =
      fallbackPaymentWrapper && typeof fallbackPaymentWrapper.entity === 'object'
        ? (fallbackPaymentWrapper.entity as Record<string, unknown>)
        : undefined;
    const fallbackRefundWrapper = entities.refund as Record<string, unknown> | undefined;
    const fallbackRefundEntity =
      fallbackRefundWrapper && typeof fallbackRefundWrapper.entity === 'object'
        ? (fallbackRefundWrapper.entity as Record<string, unknown>)
        : undefined;

    const candidatePaymentId = isValidRazorpayPaymentId(disputeEntity?.payment_id)
      ? disputeEntity.payment_id
      : isValidRazorpayPaymentId(fallbackPaymentEntity?.id)
        ? fallbackPaymentEntity.id
        : null;
    const candidateRefundId = isValidRazorpayRefundId(fallbackRefundEntity?.id)
      ? fallbackRefundEntity.id
      : null;

    let durableResult: unknown = null;
    if (candidateRefundId) {
      const authRefund = await razorpayClient.fetchRefund(candidateRefundId);
      const notes = normalizeRazorpayNotes(authRefund.notes);
      const mappedOutcome: 'pending' | 'ambiguous' | 'processed' | 'failed' =
        authRefund.status === 'processed'
          ? 'processed'
          : authRefund.status === 'failed'
            ? 'failed'
            : authRefund.status === 'pending'
              ? 'pending'
              : 'ambiguous';

      const { data: recData, error: recErr } = await adminClient.rpc(
        'reconcile_razorpay_refund_atomic',
        {
          p_refund_id:
            typeof notes.internal_refund_id === 'string' && UUID_REGEX.test(notes.internal_refund_id)
              ? notes.internal_refund_id
              : null,
          p_fencing_token: null,
          p_lease_token: null,
          p_razorpay_payment_id: authRefund.payment_id,
          p_razorpay_refund_id: authRefund.id,
          p_amount_paise: authRefund.amount,
          p_outcome: mappedOutcome,
          p_webhook_event_id: eventId,
          p_webhook_event_type: eventType,
          p_payload_sha256: payloadSha256,
          p_gateway_response: authRefund,
          p_currency: 'INR',
          p_idempotency_key:
            typeof notes.idempotency_key === 'string' && notes.idempotency_key.trim().length >= 10
              ? notes.idempotency_key.trim()
              : null,
        }
      );
      if (!recErr) {
        durableResult = recData;
      }
    } else if (candidatePaymentId) {
      const authPayment = await razorpayClient.fetchPayment(candidatePaymentId);
      const authStatus = String(authPayment.status || '').toLowerCase();
      if (
        isValidRazorpayOrderId(authPayment.order_id) &&
        authPayment.currency === 'INR' &&
        (authStatus === 'captured' || authStatus === 'authorized' || authStatus === 'failed')
      ) {
        const { data: finData, error: finErr } = await adminClient.rpc(
          'finalize_razorpay_payment_atomic',
          {
            p_order_id: null,
            p_receipt: null,
            p_razorpay_order_id: authPayment.order_id,
            p_razorpay_payment_id: authPayment.id,
            p_razorpay_signature: params.signatureHeader?.trim() || null,
            p_amount_paise: authPayment.amount,
            p_currency: 'INR',
            p_gateway_status: authStatus,
            p_payment_method: authPayment.method ? String(authPayment.method) : null,
            p_verification_source: 'webhook',
            p_signature_verified: true,
            p_webhook_event_id: eventId,
            p_webhook_event_type: eventType,
            p_payload_sha256: payloadSha256,
            p_gateway_response: authPayment,
          }
        );
        if (!finErr) {
          durableResult = finData;
        }
      }
    }

    if (deps.onUnsupportedFinancialEvent) {
      await deps.onUnsupportedFinancialEvent({
        eventId,
        eventType,
        payloadSha256,
        paymentId: candidatePaymentId,
        refundId: candidateRefundId,
      });
    }

    console.warn(
      `[Razorpay Webhook] Acknowledged unsupported event "${eventType}" (eventId=${eventId}, paymentId=${candidatePaymentId ?? 'none'}, refundId=${candidateRefundId ?? 'none'}).`
    );

    return {
      status: 202,
      body: {
        received: true,
        acknowledgedUnsupportedEvent: true,
        code: 'WEBHOOK_EVENT_ACKNOWLEDGED_UNSUPPORTED',
        eventId,
        eventType,
        durableReconciliationPersisted: durableResult !== null,
        result: durableResult,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Webhook processing failed.';
    console.error('[POST /api/webhooks/razorpay error]:', msg);
    return {
      status: 500,
      body: { error: 'Internal webhook processing error.' },
    };
  }
}
