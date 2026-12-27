import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminSession } from '@/lib/admin/dashboard';
import { handleAdminUnpaidCancelPost } from '@/lib/admin/payments';
import {
  createRazorpayClient,
  getRazorpayCredentials,
  hasRazorpayCredentialsConfigured,
} from '@/lib/payments/razorpay-client';
import {
  ENDPOINT_RATE_LIMIT_POLICIES,
  enforceEndpointRateLimit,
  extractTrustedClientIp,
  resolveConfiguredDistributedRateLimitStore,
} from '@/lib/security/rate-limit';
import { createAdminSupabaseClient } from '@/lib/supabase/server';

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function POST(request: NextRequest, context: RouteContext) {
  const rateStore = resolveConfiguredDistributedRateLimitStore({
    getAdminClient: createAdminSupabaseClient,
  });
  const limitRes = await enforceEndpointRateLimit({
    store: rateStore,
    policy: ENDPOINT_RATE_LIMIT_POLICIES.adminPaymentMutation,
    identifier: extractTrustedClientIp(request.headers),
  });
  if (!limitRes.allowed) {
    return NextResponse.json(limitRes.body, {
      status: limitRes.status,
      headers: limitRes.headers,
    });
  }

  const { id } = await context.params;
  const body = await request.json().catch(() => null);

  const result = await handleAdminUnpaidCancelPost(id, body, {
    verifyAdmin: verifyAdminSession,
    getAdminClient: createAdminSupabaseClient,
    getRazorpayClient: () => {
      if (!hasRazorpayCredentialsConfigured()) {
        throw new Error('RAZORPAY_CREDENTIALS_MISSING');
      }
      return createRazorpayClient(getRazorpayCredentials());
    },
    originHeader: request.headers.get('origin'),
    hostHeader: request.headers.get('host'),
    secFetchSiteHeader: request.headers.get('sec-fetch-site'),
  });

  return NextResponse.json(result.body, {
    status: result.status,
    headers: { 'Cache-Control': 'no-store' },
  });
}
