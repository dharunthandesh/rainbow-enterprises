import { NextRequest, NextResponse } from 'next/server';
import {
  getConfirmationCookieOptions,
  GUEST_SESSION_COOKIE_NAME,
  handleCheckoutCreateOrderPost,
  ORDER_CONFIRM_COOKIE_NAME,
} from '@/lib/checkout/orders';
import { createAdminSupabaseClient, createServerSupabaseClient } from '@/lib/supabase/server';

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);

  const result = await handleCheckoutCreateOrderPost(body, {
    getAdminClient: createAdminSupabaseClient,
    getAuthenticatedUserId: async () => {
      const supabase = await createServerSupabaseClient();
      const {
        data: { user },
      } = await supabase.auth.getUser();
      return user?.id ?? null;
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
