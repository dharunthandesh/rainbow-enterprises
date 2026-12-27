import { NextRequest, NextResponse } from 'next/server';
import {
  GUEST_SESSION_COOKIE_NAME,
  handleOrderConfirmationGet,
  ORDER_CONFIRM_COOKIE_NAME,
} from '@/lib/checkout/orders';
import {
  ENDPOINT_RATE_LIMIT_POLICIES,
  enforceEndpointRateLimit,
  extractTrustedClientIp,
  resolveConfiguredDistributedRateLimitStore,
} from '@/lib/security/rate-limit';
import { createAdminSupabaseClient, createServerSupabaseClient } from '@/lib/supabase/server';

export async function GET(request: NextRequest) {
  const orderNumber = request.nextUrl.searchParams.get('orderNumber');
  const rateStore = resolveConfiguredDistributedRateLimitStore({
    getAdminClient: createAdminSupabaseClient,
  });
  const clientIp = extractTrustedClientIp(request.headers);

  const limitRes = await enforceEndpointRateLimit({
    store: rateStore,
    policy: ENDPOINT_RATE_LIMIT_POLICIES.orderConfirmation,
    identifier: clientIp,
  });
  if (!limitRes.allowed) {
    return NextResponse.json(limitRes.body, {
      status: limitRes.status,
      headers: limitRes.headers,
    });
  }

  const result = await handleOrderConfirmationGet({
    getAdminClient: createAdminSupabaseClient,
    getCallerSession: async () => {
      const supabase = await createServerSupabaseClient();
      const {
        data: { user },
      } = await supabase.auth.getUser();

      if (!user) {
        return { userId: null, isAdmin: false };
      }

      const { data: profile } = await supabase
        .from('profiles')
        .select('is_admin')
        .eq('id', user.id)
        .maybeSingle();

      return {
        userId: user.id,
        isAdmin: Boolean(profile?.is_admin),
      };
    },
    orderNumber,
    rawConfirmCookie: request.cookies.get(ORDER_CONFIRM_COOKIE_NAME)?.value ?? null,
    rawGuestCookie: request.cookies.get(GUEST_SESSION_COOKIE_NAME)?.value ?? null,
  });

  return NextResponse.json(result.body, {
    status: result.status,
    headers: { 'Cache-Control': 'no-store' },
  });
}
