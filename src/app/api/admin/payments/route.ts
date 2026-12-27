import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminSession } from '@/lib/admin/dashboard';
import { handleAdminPaymentsGet } from '@/lib/admin/payments';
import {
  ENDPOINT_RATE_LIMIT_POLICIES,
  enforceEndpointRateLimit,
  extractTrustedClientIp,
  resolveConfiguredDistributedRateLimitStore,
} from '@/lib/security/rate-limit';
import { createAdminSupabaseClient } from '@/lib/supabase/server';

export async function GET(request: NextRequest) {
  const rateStore = resolveConfiguredDistributedRateLimitStore({
    getAdminClient: createAdminSupabaseClient,
  });
  const limitRes = await enforceEndpointRateLimit({
    store: rateStore,
    policy: ENDPOINT_RATE_LIMIT_POLICIES.adminPaymentRead,
    identifier: extractTrustedClientIp(request.headers),
  });
  if (!limitRes.allowed) {
    return NextResponse.json(limitRes.body, {
      status: limitRes.status,
      headers: limitRes.headers,
    });
  }

  const result = await handleAdminPaymentsGet(request.nextUrl.searchParams, {
    verifyAdmin: verifyAdminSession,
    getAdminClient: createAdminSupabaseClient,
  });

  return NextResponse.json(result.body, {
    status: result.status,
    headers: { 'Cache-Control': 'no-store' },
  });
}
