import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminSession } from '@/lib/admin/dashboard';
import {
  handleAdminCouponsGet,
  handleAdminCouponsPost,
} from '@/lib/admin/coupons';
import { createAdminSupabaseClient } from '@/lib/supabase/server';

export async function GET(request: NextRequest) {
  const result = await handleAdminCouponsGet(request.nextUrl.searchParams, {
    verifyAdmin: verifyAdminSession,
    getAdminClient: createAdminSupabaseClient,
  });

  return NextResponse.json(result.body, {
    status: result.status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);
  const result = await handleAdminCouponsPost(body, {
    verifyAdmin: verifyAdminSession,
    getAdminClient: createAdminSupabaseClient,
  });

  return NextResponse.json(result.body, {
    status: result.status,
    headers: { 'Cache-Control': 'no-store' },
  });
}
