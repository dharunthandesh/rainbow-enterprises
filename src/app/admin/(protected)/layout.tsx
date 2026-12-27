import { redirect } from 'next/navigation';
import { createServerSupabaseClient } from '@/lib/supabase/server';

/**
 * Protected Admin Route Group Layout
 *
 * Enforces independent server-side authorization for all routes inside (protected)
 * such as /admin/dashboard.
 *
 * Defense-in-depth: Even if proxy.ts is bypassed, this server component executes
 * on the Node.js server, validates the session cookie with Supabase Auth,
 * verifies public.profiles.is_admin === true, and redirects unauthorized clients
 * before any dashboard UI or data is rendered.
 */
export default async function ProtectedAdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const supabase = await createServerSupabaseClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    redirect('/admin/login');
  }

  // Verify administrative status from public.profiles
  const { data: profile } = await supabase
    .from('profiles')
    .select('is_admin')
    .eq('id', user.id)
    .maybeSingle();

  if (!profile?.is_admin) {
    redirect('/');
  }

  return <>{children}</>;
}
