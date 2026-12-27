import { NextRequest, NextResponse } from 'next/server';
import { handleCustomerOrderDetailGet } from '@/lib/account/orders';
import { createServerSupabaseClient } from '@/lib/supabase/server';

interface RouteContext {
  params: Promise<{ orderNumber: string }>;
}

async function getVerifiedCustomerUserId(): Promise<string | null> {
  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return user?.id ?? null;
}

export async function GET(_request: NextRequest, context: RouteContext) {
  const { orderNumber } = await context.params;
  const result = await handleCustomerOrderDetailGet({
    getVerifiedUserId: getVerifiedCustomerUserId,
    getServerClient: createServerSupabaseClient,
    orderNumber,
  });

  return NextResponse.json(result.body, {
    status: result.status,
    headers: {
      'Cache-Control': 'no-store',
      ...(result.headers ?? {}),
    },
  });
}
