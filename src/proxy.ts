import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';

/**
 * Next.js 16 Proxy
 *
 * Runs before requests to matching routes are rendered.
 * Responsibilities:
 * 1. Synchronizes and refreshes Supabase auth cookies using @supabase/ssr.
 * 2. Early edge redirect for unauthenticated access to /admin/* (excluding /admin/login).
 * 3. Early edge redirect for authenticated admins visiting /admin/login to /admin/dashboard.
 *
 * NOTE: Defense-in-depth requires that server layouts, Route Handlers, and Server Actions
 * also enforce authorization independently.
 */
export async function proxy(request: NextRequest) {
  let response = NextResponse.next({
    request: {
      headers: request.headers,
    },
  });

  const supabaseUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  const supabaseKey = (
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    ''
  ).trim();

  // If Supabase credentials are missing, let request pass through to standard server handling
  if (!supabaseUrl || !supabaseKey) {
    return response;
  }

  const supabase = createServerClient(supabaseUrl, supabaseKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
        response = NextResponse.next({
          request,
        });
        cookiesToSet.forEach(({ name, value, options }) =>
          response.cookies.set(name, value, options)
        );
      },
    },
  });

  // getUser() validates the JWT on Supabase Auth server, avoiding spoofing
  const { data: { user } } = await supabase.auth.getUser();
  const pathname = request.nextUrl.pathname;

  // 1. Protected Admin Routes (/admin/* except /admin/login)
  if (pathname.startsWith('/admin') && pathname !== '/admin/login') {
    if (!user) {
      const loginUrl = new URL('/admin/login', request.url);
      loginUrl.searchParams.set('next', pathname);
      const redirectResponse = NextResponse.redirect(loginUrl);
      response.cookies.getAll().forEach((c) =>
        redirectResponse.cookies.set(c.name, c.value, c)
      );
      return redirectResponse;
    }

    // Verify admin flag from profiles table
    const { data: profile } = await supabase
      .from('profiles')
      .select('is_admin')
      .eq('id', user.id)
      .maybeSingle();

    if (!profile?.is_admin) {
      // Non-admin customer attempting to access admin dashboard -> redirect to homepage
      const redirectResponse = NextResponse.redirect(new URL('/', request.url));
      response.cookies.getAll().forEach((c) =>
        redirectResponse.cookies.set(c.name, c.value, c)
      );
      return redirectResponse;
    }
  }

  // 2. Admin Login Page (/admin/login)
  // If user is already authenticated as admin, redirect directly to dashboard
  if (pathname === '/admin/login' && user) {
    const { data: profile } = await supabase
      .from('profiles')
      .select('is_admin')
      .eq('id', user.id)
      .maybeSingle();

    if (profile?.is_admin) {
      const redirectResponse = NextResponse.redirect(new URL('/admin/dashboard', request.url));
      response.cookies.getAll().forEach((c) =>
        redirectResponse.cookies.set(c.name, c.value, c)
      );
      return redirectResponse;
    }
  }

  return response;
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for the ones starting with:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - static asset extensions: svg, png, jpg, jpeg, gif, webp
     */
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|SVG|PNG|JPG|JPEG|GIF|WEBP)$).*)',
  ],
};
