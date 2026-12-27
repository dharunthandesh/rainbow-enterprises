import { NextRequest, NextResponse } from 'next/server';
import { handleCustomerOrdersGet } from '@/lib/account/orders';
import { createServerSupabaseClient } from '@/lib/supabase/server';

async function getVerifiedCustomerUserId(): Promise<string | null> {
  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return user?.id ?? null;
}

export async function GET(request: NextRequest) {
  const result = await handleCustomerOrdersGet({
    getVerifiedUserId: getVerifiedCustomerUserId,
    getServerClient: createServerSupabaseClient,
    pageParam: request.nextUrl.searchParams.get('page'),
    pageSizeParam: request.nextUrl.searchParams.get('pageSize'),
  });

  return NextResponse.json(result.body, {
    status: result.status,
    headers: {
      'Cache-Control': 'no-store',
      ...(result.headers ?? {}),
    },
  });
}
