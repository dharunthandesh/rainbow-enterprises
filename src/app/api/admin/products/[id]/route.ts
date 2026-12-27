import { NextRequest, NextResponse } from 'next/server';
import { revalidatePath } from 'next/cache';
import { verifyAdminSession } from '@/lib/admin/dashboard';
import { handleAdminProductPatch } from '@/lib/admin/products';
import { createAdminSupabaseClient } from '@/lib/supabase/server';

interface RouteContext {
  params: Promise<{ id: string }>;
}

function revalidateStorefront(slug?: string) {
  revalidatePath('/');
  revalidatePath('/shop');
  revalidatePath('/shop/[slug]', 'page');
  if (slug) {
    revalidatePath(`/shop/${slug}`);
  }
}

export async function PATCH(request: NextRequest, context: RouteContext) {
  const { id } = await context.params;
  const body = await request.json().catch(() => null);
  const result = await handleAdminProductPatch(id, body, {
    verifyAdmin: verifyAdminSession,
    getAdminClient: createAdminSupabaseClient,
    revalidateStorefront,
  });

  return NextResponse.json(result.body, {
    status: result.status,
    headers: { 'Cache-Control': 'no-store' },
  });
}
