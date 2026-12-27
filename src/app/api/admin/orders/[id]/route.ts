import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminSession } from '@/lib/admin/dashboard';
import {
  handleAdminOrderDetailGet,
  handleAdminOrderPatch,
} from '@/lib/admin/orders';
import { validateCheckoutOrigin } from '@/lib/checkout/orders';
import {
  ENDPOINT_RATE_LIMIT_POLICIES,
  enforceEndpointRateLimit,
  extractTrustedClientIp,
  resolveConfiguredDistributedRateLimitStore,
} from '@/lib/security/rate-limit';
import {
  createRazorpayClient,
  getRazorpayCredentials,
  hasRazorpayCredentialsConfigured,
} from '@/lib/payments/razorpay-client';
import { createAdminSupabaseClient } from '@/lib/supabase/server';

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function GET(_request: NextRequest, context: RouteContext) {
  const { id } = await context.params;
  const result = await handleAdminOrderDetailGet(id, {
    verifyAdmin: verifyAdminSession,
    getAdminClient: createAdminSupabaseClient,
  });

  return NextResponse.json(result.body, {
    status: result.status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

export async function PATCH(request: NextRequest, context: RouteContext) {
  const originCheck = validateCheckoutOrigin({
    originHeader: request.headers.get('origin'),
    hostHeader: request.headers.get('host'),
    secFetchSiteHeader: request.headers.get('sec-fetch-site'),
  });
  if (!originCheck.ok) {
    return NextResponse.json(
      { error: originCheck.error },
      { status: 403, headers: { 'Cache-Control': 'no-store' } }
    );
  }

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
  const result = await handleAdminOrderPatch(id, body, {
    verifyAdmin: verifyAdminSession,
    getAdminClient: createAdminSupabaseClient,
    getRazorpayClient: () => {
      if (!hasRazorpayCredentialsConfigured()) {
        return null;
      }
      return createRazorpayClient(getRazorpayCredentials());
    },
  });

  return NextResponse.json(result.body, {
    status: result.status,
    headers: { 'Cache-Control': 'no-store' },
  });
}
