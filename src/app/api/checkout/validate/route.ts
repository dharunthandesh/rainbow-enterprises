import { NextRequest, NextResponse } from 'next/server';
import {
  getCheckoutRetrySecret,
  getGuestCookieOptions,
  GUEST_SESSION_COOKIE_NAME,
  hasCheckoutRetrySecretConfigured,
  resolveValidateGuestSession,
  validateCheckoutOrigin,
} from '@/lib/checkout/orders';
import { handleCheckoutValidatePost } from '@/lib/checkout/pricing';
import {
  hasRazorpayCredentialsConfigured,
  isOnlinePaymentsEnabled,
} from '@/lib/payments/razorpay-client';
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

  const validateLimit = await enforceEndpointRateLimit({
    store: rateStore,
    policy: ENDPOINT_RATE_LIMIT_POLICIES.checkoutValidate,
    identifier: clientIp,
  });
  if (!validateLimit.allowed) {
    return NextResponse.json(validateLimit.body, {
      status: validateLimit.status,
      headers: validateLimit.headers,
    });
  }

  const body = (await request.json().catch(() => null)) as
    | (Record<string, unknown> & { preserveGuestSessionOnly?: boolean })
    | null;

  if (body && typeof body.couponCode === 'string' && body.couponCode.trim().length > 0) {
    const couponLimit = await enforceEndpointRateLimit({
      store: rateStore,
      policy: ENDPOINT_RATE_LIMIT_POLICIES.couponValidate,
      identifier: clientIp,
    });
    if (!couponLimit.allowed) {
      return NextResponse.json(couponLimit.body, {
        status: couponLimit.status,
        headers: couponLimit.headers,
      });
    }
  }
  const preserveGuestSessionOnly = Boolean(
    body && typeof body === 'object' && body.preserveGuestSessionOnly === true
  );

  const result = await handleCheckoutValidatePost(body, {
    getAdminClient: createAdminSupabaseClient,
  });

  let userId: string | null = null;
  try {
    const supabase = await createServerSupabaseClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    userId = user?.id ?? null;
  } catch {
    userId = null;
  }

  let guestSessionValid = false;
  let newGuestCookie: string | null = null;
  let callerIdentityId: string | null = null;

  if (result.status === 200 && hasCheckoutRetrySecretConfigured()) {
    const existingGuestCookie = request.cookies.get(GUEST_SESSION_COOKIE_NAME)?.value;
    let allowNewGuestMint = true;
    if (!userId && !existingGuestCookie && !preserveGuestSessionOnly) {
      const mintLimit = await enforceEndpointRateLimit({
        store: rateStore,
        policy: ENDPOINT_RATE_LIMIT_POLICIES.guestSessionInit,
        identifier: clientIp,
      });
      allowNewGuestMint = mintLimit.allowed;
    }

    if (allowNewGuestMint) {
      const resolved = resolveValidateGuestSession({
        userId,
        existingCookie: existingGuestCookie,
        preserveGuestSessionOnly,
        secret: getCheckoutRetrySecret(),
      });
      guestSessionValid = resolved.guestSessionValid;
      newGuestCookie = resolved.newGuestCookie;
      callerIdentityId = resolved.callerIdentityId;
    }
  }

  const onlinePaymentsEnabledFlag = isOnlinePaymentsEnabled();
  const credentialsConfigured = hasRazorpayCredentialsConfigured();
  const onlinePaymentsAvailable = onlinePaymentsEnabledFlag && credentialsConfigured;
  const onlinePaymentsUnavailableReason = onlinePaymentsAvailable
    ? null
    : onlinePaymentsEnabledFlag
      ? 'Online payment gateway credentials are not yet configured.'
      : 'Online payment via Razorpay is not yet enabled.';

  const responsePayload =
    result.status === 200
      ? {
          ...result.body,
          guestSessionValid,
          callerIdentityId,
          onlinePaymentsAvailable,
          onlinePaymentsUnavailableReason,
        }
      : result.body;

  const response = NextResponse.json(responsePayload, {
    status: result.status,
    headers: { 'Cache-Control': 'no-store' },
  });

  if (newGuestCookie) {
    response.cookies.set(GUEST_SESSION_COOKIE_NAME, newGuestCookie, getGuestCookieOptions());
  }

  return response;
}
