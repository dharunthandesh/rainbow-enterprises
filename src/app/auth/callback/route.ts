import { NextRequest, NextResponse } from 'next/server';
import { handleAuthCallbackGet } from '@/lib/auth/callback';
import { RECOVERY_COOKIE_NAME } from '@/lib/auth/recovery-cookie';
import { createServerSupabaseClient } from '@/lib/supabase/server';

/**
 * Auth Callback Route Handler
 */
export async function GET(request: NextRequest) {
  const requestUrl = new URL(request.url);
  const result = await handleAuthCallbackGet(requestUrl, {
    exchangeCode: async (code) => {
      const supabase = await createServerSupabaseClient();
      const { data, error } = await supabase.auth.exchangeCodeForSession(code);
      return {
        error: error ? { message: error.message } : null,
        userId: data?.user?.id ?? data?.session?.user?.id ?? null,
        accessToken: data?.session?.access_token ?? null,
      };
    },
  });

  const response = NextResponse.redirect(result.redirectUrl);

  if (result.setRecoveryCookieValue && result.recoveryCookieOptions) {
    response.cookies.set(
      RECOVERY_COOKIE_NAME,
      result.setRecoveryCookieValue,
      result.recoveryCookieOptions
    );
  }

  return response;
}
