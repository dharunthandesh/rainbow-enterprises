import { NextRequest, NextResponse } from 'next/server';
import {
  getConfirmationCookieOptions,
  GUEST_SESSION_COOKIE_NAME,
  ORDER_CONFIRM_COOKIE_NAME,
  validateCheckoutOrigin,
} from '@/lib/checkout/orders';
import {
  createRazorpayClient,
  getRazorpayCredentials,
  hasRazorpayCredentialsConfigured,
} from '@/lib/payments/razorpay-client';
import { handleRazorpayPaymentStatusPost } from '@/lib/payments/razorpay-service';
import {
  ENDPOINT_RATE_LIMIT_POLICIES,
  enforceEndpointRateLimit,
  extractTrustedClientIp,
  resolveConfiguredDistributedRateLimitStore,
} from '@/lib/security/rate-limit';
import { createAdminSupabaseClient, createServerSupabaseClient } from '@/lib/supabase/server';

export async function POST(request: NextRequest) {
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
  const clientIp = extractTrustedClientIp(request.headers);
  const limitRes = await enforceEndpointRateLimit({
    store: rateStore,
    policy: ENDPOINT_RATE_LIMIT_POLICIES.futureRazorpayVerify,
    identifier: clientIp,
  });
  if (!limitRes.allowed) {
    return NextResponse.json(limitRes.body, {
      status: limitRes.status,
      headers: limitRes.headers,
    });
  }

  const body = await request.json().catch(() => null);

  const result = await handleRazorpayPaymentStatusPost(body, {
    getAdminClient: createAdminSupabaseClient,
    getAuthenticatedUserId: async () => {
      const supabase = await createServerSupabaseClient();
      const {
        data: { user },
      } = await supabase.auth.getUser();
      return user?.id ?? null;
    },
    getRazorpayClient: () => {
      if (!hasRazorpayCredentialsConfigured()) return null;
      return createRazorpayClient(getRazorpayCredentials());
    },
    rawGuestCookie: request.cookies.get(GUEST_SESSION_COOKIE_NAME)?.value ?? null,
    originHeader: request.headers.get('origin'),
    hostHeader: request.headers.get('host'),
    secFetchSiteHeader: request.headers.get('sec-fetch-site'),
  });

  const response = NextResponse.json(result.body, {
    status: result.status,
    headers: { 'Cache-Control': 'no-store' },
  });

  if (result.setConfirmationCookieValue) {
    response.cookies.set(
      ORDER_CONFIRM_COOKIE_NAME,
      result.setConfirmationCookieValue,
      getConfirmationCookieOptions()
    );
  }

  return response;
}
