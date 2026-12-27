import { redirect } from 'next/navigation';
import {
  emptyAdminDashboardData,
  fetchAdminDashboardDataFromClient,
  verifyAdminSession,
} from '@/lib/admin/dashboard';
import { AdminDashboardClient } from './AdminDashboardClient';

export const dynamic = 'force-dynamic';

export default async function AdminDashboardPage() {
  const auth = await verifyAdminSession();

  if (auth.status === 'unauthenticated') {
    redirect('/admin/login');
  }

  if (auth.status === 'forbidden') {
    redirect('/');
  }

  let initialDashboardData = emptyAdminDashboardData();
  let initialError: string | null = null;

  try {
    initialDashboardData = await fetchAdminDashboardDataFromClient(auth.supabase);
  } catch (err) {
    console.error('[AdminDashboardPage SSR error]:', err);
    initialError = 'Unable to load live dashboard metrics right now. Please retry.';
  }

  return (
    <AdminDashboardClient
      initialDashboardData={initialDashboardData}
      initialError={initialError}
      adminName={auth.adminName || 'Admin'}
    />
  );
}
