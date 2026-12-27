import { NextRequest, NextResponse } from 'next/server';
import {
  consumeRecoveryAuthorization,
  extractSessionIdFromJwt,
  getRecoveryCookieOptions,
  getRecoveryCookieSecret,
  invalidateRecoveryNonce,
  isVerifiedRecoverySession,
  RECOVERY_COOKIE_NAME,
  RecoveryReplayStoreError,
} from '@/lib/auth/recovery-cookie';
import {
  ENDPOINT_RATE_LIMIT_POLICIES,
  enforceEndpointRateLimit,
  extractTrustedClientIp,
  resolveConfiguredDistributedRateLimitStore,
} from '@/lib/security/rate-limit';
import { createAdminSupabaseClient, createServerSupabaseClient } from '@/lib/supabase/server';

function getSafeRecoverySecret(): string | null {
  try {
    return getRecoveryCookieSecret();
  } catch {
    return null;
  }
}

export async function GET(request: NextRequest) {
  try {
    const rateStore = resolveConfiguredDistributedRateLimitStore({
      getAdminClient: createAdminSupabaseClient,
    });
    const clientIp = extractTrustedClientIp(request.headers);
    const rateResult = await enforceEndpointRateLimit({
      store: rateStore,
      policy: ENDPOINT_RATE_LIMIT_POLICIES.authRecoveryStatus,
      identifier: clientIp,
    });

    if (!rateResult.allowed) {
      return NextResponse.json(rateResult.body, {
        status: rateResult.status,
        headers: rateResult.headers,
      });
    }

    const requireReplayStore = process.env.NODE_ENV === 'production' || Boolean(rateStore);
    const hasReplayChecker = Boolean(rateStore?.isAnyNonceConsumed || rateStore?.isNonceConsumed);
    if (requireReplayStore && !hasReplayChecker) {
      return NextResponse.json(
        {
          isRecoverySession: false,
          code: 'RECOVERY_REPLAY_STORE_UNAVAILABLE',
          error: 'Password recovery verification is temporarily unavailable. Please try again shortly.',
        },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const supabase = await createServerSupabaseClient();
    const {
      data: { user },
      error: userError,
    } = await supabase.auth.getUser();

    if (userError || !user?.id) {
      return NextResponse.json(
        { isRecoverySession: false },
        { status: 401, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const {
      data: { session },
    } = await supabase.auth.getSession();

    const rawRecoveryCookie = request.cookies.get(RECOVERY_COOKIE_NAME)?.value ?? null;
    const isRecoverySession = await isVerifiedRecoverySession({
      verifiedUserId: user.id,
      accessToken: session?.access_token ?? null,
      rawRecoveryCookie,
      secret: getSafeRecoverySecret(),
      replayStore: rateStore,
      requireReplayStore,
    });

    return NextResponse.json(
      { isRecoverySession },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    if (error instanceof RecoveryReplayStoreError) {
      return NextResponse.json(
        {
          isRecoverySession: false,
          code: error.code,
          error: 'Password recovery verification is temporarily unavailable. Please try again shortly.',
        },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    return NextResponse.json(
      { isRecoverySession: false },
      { status: 500, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const rateStore = resolveConfiguredDistributedRateLimitStore({
      getAdminClient: createAdminSupabaseClient,
    });
    const clientIp = extractTrustedClientIp(request.headers);
    const rateResult = await enforceEndpointRateLimit({
      store: rateStore,
      policy: ENDPOINT_RATE_LIMIT_POLICIES.authRecoveryStatus,
      identifier: clientIp,
    });

    if (!rateResult.allowed) {
      return NextResponse.json(rateResult.body, {
        status: rateResult.status,
        headers: rateResult.headers,
      });
    }

    const requireReplayStore = process.env.NODE_ENV === 'production' || Boolean(rateStore);
    const hasReplayConsumer = Boolean(rateStore?.consumeNoncePairOnce || rateStore?.consumeNonceOnce);
    if (requireReplayStore && !hasReplayConsumer) {
      return NextResponse.json(
        {
          authorized: false,
          code: 'RECOVERY_REPLAY_STORE_UNAVAILABLE',
          error: 'Password recovery verification is temporarily unavailable. Please try again shortly.',
        },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const supabase = await createServerSupabaseClient();
    const {
      data: { user },
      error: userError,
    } = await supabase.auth.getUser();

    if (userError || !user?.id) {
      return NextResponse.json(
        { authorized: false, error: 'Your password recovery session has expired.' },
        { status: 401, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const {
      data: { session },
    } = await supabase.auth.getSession();

    const rawRecoveryCookie = request.cookies.get(RECOVERY_COOKIE_NAME)?.value ?? null;
    const authorized = await consumeRecoveryAuthorization({
      verifiedUserId: user.id,
      accessToken: session?.access_token ?? null,
      rawRecoveryCookie,
      secret: getSafeRecoverySecret(),
      replayStore: rateStore,
      requireReplayStore,
    });

    if (!authorized) {
      const denied = NextResponse.json(
        {
          authorized: false,
          code: 'RECOVERY_SESSION_INVALID',
          error: 'This password recovery link is invalid, expired, or has already been used. Please request a fresh reset email.',
        },
        { status: 403, headers: { 'Cache-Control': 'no-store' } }
      );
      denied.cookies.set(RECOVERY_COOKIE_NAME, '', {
        ...getRecoveryCookieOptions(),
        maxAge: 0,
      });
      return denied;
    }

    const response = NextResponse.json(
      { authorized: true },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
    response.cookies.set(RECOVERY_COOKIE_NAME, '', {
      ...getRecoveryCookieOptions(),
      maxAge: 0,
    });
    return response;
  } catch (error) {
    if (error instanceof RecoveryReplayStoreError) {
      return NextResponse.json(
        {
          authorized: false,
          code: error.code,
          error: 'Password recovery verification is temporarily unavailable. Please try again shortly.',
        },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    return NextResponse.json(
      { authorized: false, error: 'Unable to authorize password reset right now.' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const rateStore = resolveConfiguredDistributedRateLimitStore({
      getAdminClient: createAdminSupabaseClient,
    });
    const supabase = await createServerSupabaseClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    const {
      data: { session },
    } = await supabase.auth.getSession();

    const rawRecoveryCookie = request.cookies.get(RECOVERY_COOKIE_NAME)?.value ?? null;
    await invalidateRecoveryNonce({
      rawRecoveryCookie,
      expectedUserId: user?.id ?? null,
      expectedSessionId: extractSessionIdFromJwt(session?.access_token ?? null),
      accessToken: session?.access_token ?? null,
      secret: getSafeRecoverySecret(),
      replayStore: rateStore,
      requireReplayStore: Boolean(rateStore),
    });
  } catch {
    // Always expire the recovery cookie even if session/store inspection fails
  }

  const response = NextResponse.json(
    { cleared: true },
    { status: 200, headers: { 'Cache-Control': 'no-store' } }
  );
  response.cookies.set(RECOVERY_COOKIE_NAME, '', {
    ...getRecoveryCookieOptions(),
    maxAge: 0,
  });
  return response;
}
