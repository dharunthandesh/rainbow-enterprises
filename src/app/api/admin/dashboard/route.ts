import { NextResponse } from 'next/server';
import {
  fetchAdminDashboardDataFromClient,
  verifyAdminSession,
} from '@/lib/admin/dashboard';

export async function GET() {
  try {
    const auth = await verifyAdminSession();

    if (auth.status === 'unauthenticated') {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    if (auth.status === 'forbidden') {
      return NextResponse.json(
        { error: 'Administrative access required' },
        { status: 403, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const data = await fetchAdminDashboardDataFromClient(auth.supabase);
    return NextResponse.json(data, {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Unable to load dashboard statistics.';
    console.error('[GET /api/admin/dashboard error]:', message);
    return NextResponse.json(
      { error: 'Failed to load live dashboard data.' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
