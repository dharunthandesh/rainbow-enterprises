import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminSession } from '@/lib/admin/dashboard';
import { handleAdminOrdersGet } from '@/lib/admin/orders';
import { createAdminSupabaseClient } from '@/lib/supabase/server';

export async function GET(request: NextRequest) {
  const result = await handleAdminOrdersGet(request.nextUrl.searchParams, {
    verifyAdmin: verifyAdminSession,
    getAdminClient: createAdminSupabaseClient,
  });

  return NextResponse.json(result.body, {
    status: result.status,
    headers: { 'Cache-Control': 'no-store' },
  });
}
