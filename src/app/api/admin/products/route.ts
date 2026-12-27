import { NextRequest, NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { verifyAdminSession } from '@/lib/admin/dashboard';
import {
  handleAdminProductsGet,
  handleAdminProductsPost,
} from '@/lib/admin/products';
import { createAdminSupabaseClient } from '@/lib/supabase/server';

function revalidateStorefront(slug?: string) {
  revalidatePath('/');
  revalidatePath('/shop');
  revalidatePath('/shop/[slug]', 'page');
  if (slug) {
    revalidatePath(`/shop/${slug}`);
  }
}

export async function GET(request: NextRequest) {
  const result = await handleAdminProductsGet(request.nextUrl.searchParams, {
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
  const result = await handleAdminProductsPost(body, {
    verifyAdmin: verifyAdminSession,
    getAdminClient: createAdminSupabaseClient,
    revalidateStorefront,
  });

  return NextResponse.json(result.body, {
    status: result.status,
    headers: { 'Cache-Control': 'no-store' },
  });
}
