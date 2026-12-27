import { NextRequest, NextResponse } from 'next/server';
import { handleOrderTrackPost } from '@/lib/account/orders';
import {
  createEndpointRateLimiter,
  ENDPOINT_RATE_LIMIT_POLICIES,
  extractTrustedClientIp,
  resolveConfiguredDistributedRateLimitStore,
} from '@/lib/security/rate-limit';
import { createAdminSupabaseClient, createServerSupabaseClient } from '@/lib/supabase/server';

async function getVerifiedCustomerUserId(): Promise<string | null> {
  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return user?.id ?? null;
}

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);
  const clientIp = extractTrustedClientIp(request.headers);
  const rateStore = resolveConfiguredDistributedRateLimitStore({
    getAdminClient: createAdminSupabaseClient,
  });
  const guestLimiter = createEndpointRateLimiter(
    rateStore,
    ENDPOINT_RATE_LIMIT_POLICIES.orderTrackGuest
  );

  // Guest credential-based tracking remains disabled unless explicitly enabled AND backed by a durable distributed limiter.
  const result = await handleOrderTrackPost({
    getVerifiedUserId: getVerifiedCustomerUserId,
    getServerClient: createServerSupabaseClient,
    getAdminClient: createAdminSupabaseClient,
    rateLimiter: guestLimiter,
    originHeader: request.headers.get('origin'),
    hostHeader: request.headers.get('host'),
    secFetchSiteHeader: request.headers.get('sec-fetch-site'),
    clientIp,
    body,
  });

  return NextResponse.json(result.body, {
    status: result.status,
    headers: {
      'Cache-Control': 'no-store',
      ...(result.headers ?? {}),
    },
  });
}
