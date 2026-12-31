import type { EmailOtpType } from '@supabase/supabase-js';
import { NextRequest, NextResponse } from 'next/server';
import { handleAuthCallbackGet } from '@/lib/auth/callback';
import { RECOVERY_COOKIE_NAME } from '@/lib/auth/recovery-cookie';
import { AUTH_NOTICE_COOKIE_NAME } from '@/lib/auth/redirect';
import { createServerSupabaseClient, type PendingSupabaseCookie } from '@/lib/supabase/server';

/**
 * Auth Callback Route Handler
 */
export async function GET(request: NextRequest) {
  const requestUrl = new URL(request.url);
  const pendingCookies: PendingSupabaseCookie[] = [];

  const result = await handleAuthCallbackGet(requestUrl, {
    exchangeCode: async (code) => {
      const supabase = await createServerSupabaseClient(pendingCookies);
      const { data, error } = await supabase.auth.exchangeCodeForSession(code);
      return {
        error: error ? { message: error.message } : null,
        userId: data?.user?.id ?? data?.session?.user?.id ?? null,
        accessToken: data?.session?.access_token ?? null,
      };
    },
    verifyOtp: async ({ tokenHash, type }) => {
      const supabase = await createServerSupabaseClient(pendingCookies);
      const { data, error } = await supabase.auth.verifyOtp({
        token_hash: tokenHash,
        type: type as EmailOtpType,
      });
      return {
        error: error ? { message: error.message } : null,
        userId: data?.user?.id ?? data?.session?.user?.id ?? null,
        accessToken: data?.session?.access_token ?? null,
      };
    },
  });

  const response = NextResponse.redirect(result.redirectUrl);
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('Referrer-Policy', 'no-referrer');

  for (const cookie of pendingCookies) {
    response.cookies.set(cookie.name, cookie.value, cookie.options);
  }

  if (result.setRecoveryCookieValue && result.recoveryCookieOptions) {
    response.cookies.set(
      RECOVERY_COOKIE_NAME,
      result.setRecoveryCookieValue,
      result.recoveryCookieOptions
    );
  }

  if (result.setAuthNoticeCookieValue && result.authNoticeCookieOptions) {
    response.cookies.set(
      AUTH_NOTICE_COOKIE_NAME,
      result.setAuthNoticeCookieValue,
      result.authNoticeCookieOptions
    );
  }

  return response;
}
