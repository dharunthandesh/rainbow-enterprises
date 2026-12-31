import { createServerClient, type CookieOptions } from '@supabase/ssr';
import { createClient } from '@supabase/supabase-js';
import { cookies } from 'next/headers';

export interface PendingSupabaseCookie {
  name: string;
  value: string;
  options?: CookieOptions;
}

const supabaseUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
const supabasePublishableKey = (
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
  ''
).trim();

/**
 * Server-side Supabase client for Server Components, Server Actions, and Route Handlers.
 * Automatically synchronizes user sessions using Next.js async cookies store, and optionally
 * captures written cookies so redirect Route Handlers can attach them explicitly to NextResponse.
 */
export async function createServerSupabaseClient(pendingCookies?: PendingSupabaseCookie[]) {
  const cookieStore = await cookies();

  return createServerClient(
    supabaseUrl || 'https://placeholder-project-id.supabase.co',
    supabasePublishableKey || 'placeholder-anon-key',
    {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          if (pendingCookies) {
            for (const cookie of cookiesToSet) {
              pendingCookies.push(cookie);
            }
          }
          try {
            cookiesToSet.forEach(({ name, value, options }) => {
              cookieStore.set(name, value, options);
            });
          } catch {
            // `setAll` can be safely ignored in Server Components where headers are immutable.
          }
        },
      },
    }
  );
}

/**
 * Privileged Admin Supabase Client using the SUPABASE_SECRET_KEY.
 * Restricted STRICTLY to trusted server-side execution.
 * Never exposes the secret key to browser bundles or client components.
 */
export function createAdminSupabaseClient() {
  if (typeof window !== 'undefined') {
    throw new Error('SECURITY VIOLATION: createAdminSupabaseClient cannot be invoked from the browser.');
  }

  const secretKey = (process.env.SUPABASE_SECRET_KEY || '').trim();

  if (!secretKey || !supabaseUrl) {
    throw new Error('Supabase admin credentials (SUPABASE_SECRET_KEY, NEXT_PUBLIC_SUPABASE_URL) are not configured.');
  }

  return createClient(supabaseUrl, secretKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}
