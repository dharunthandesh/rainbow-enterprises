import { NextRequest, NextResponse } from 'next/server';
import {
  createRazorpayClient,
  getRazorpayCredentials,
  hasRazorpayCredentialsConfigured,
} from '@/lib/payments/razorpay-client';
import { handlePaymentReconcileWorkerPost } from '@/lib/payments/reconciliation';
import { createAdminSupabaseClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function parseBoundedIntParam(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

function buildWorkerDeps(request: NextRequest) {
  return {
    authorizationHeader: request.headers.get('authorization'),
    getAdminClient: createAdminSupabaseClient,
    getRazorpayClient: () => {
      if (!hasRazorpayCredentialsConfigured()) {
        return null;
      }
      return createRazorpayClient(getRazorpayCredentials());
    },
  };
}

/**
 * HTTP GET handler for schedulers such as Legacy Vercel Cron Jobs.
 * Supports bounded query parameters alongside strict Bearer authentication.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const queryPayload = {
    maxExpiredOrders: parseBoundedIntParam(searchParams.get('maxExpiredOrders')),
    maxReconcileOrders: parseBoundedIntParam(searchParams.get('maxReconcileOrders')),
    maxRefunds: parseBoundedIntParam(searchParams.get('maxRefunds')),
    maxWebhookEvents: parseBoundedIntParam(searchParams.get('maxWebhookEvents')),
    deadlineMs: parseBoundedIntParam(searchParams.get('deadlineMs')),
    requireGateway: searchParams.get('requireGateway') === 'true',
  };

  const result = await handlePaymentReconcileWorkerPost(queryPayload, buildWorkerDeps(request));

  return NextResponse.json(result.body, {
    status: result.status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

/**
 * HTTP POST handler for Vercel Schedules path targets, pg_cron/pg_net, or operator runs.
 */
export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);
  const result = await handlePaymentReconcileWorkerPost(body, buildWorkerDeps(request));

  return NextResponse.json(result.body, {
    status: result.status,
    headers: { 'Cache-Control': 'no-store' },
  });
}
