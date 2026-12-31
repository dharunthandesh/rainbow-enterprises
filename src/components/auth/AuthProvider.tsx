'use client';

import { useEffect } from 'react';
import { AUTH_NOTICE_COOKIE_NAME, AUTH_NOTICE_EMAIL_CONFIRMED } from '@/lib/auth/redirect';
import { useToast } from '@/hooks/use-toast';
import { useAuth } from '@/store/useAuth';

function readAndClearNoticeCookie(): string | null {
  if (typeof document === 'undefined') return null;
  const pairs = document.cookie.split(';');
  const prefix = `${AUTH_NOTICE_COOKIE_NAME}=`;
  for (const pair of pairs) {
    const trimmed = pair.trim();
    if (trimmed.startsWith(prefix)) {
      const value = decodeURIComponent(trimmed.slice(prefix.length));
      document.cookie = `${AUTH_NOTICE_COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax`;
      return value;
    }
  }
  return null;
}

/**
 * AuthProvider
 *
 * A lightweight client component that must live inside the root layout.
 * It calls `initialize()` once on mount so that:
 *   1. `getSession()` restores any existing session from cookies/localStorage.
 *   2. `onAuthStateChange()` keeps the Zustand store in sync for the lifetime
 *      of the tab (handles SIGNED_IN fired after the /auth/callback redirect).
 *   3. Surfaces clear verification status or expired/invalid confirmation link notices.
 */
export function AuthProvider({ children }: { children: React.ReactNode }) {
  const { toast } = useToast();

  useEffect(() => {
    useAuth.getState().initialize();

    if (typeof window === 'undefined') return;

    const notice = readAndClearNoticeCookie();
    if (notice === AUTH_NOTICE_EMAIL_CONFIRMED) {
      toast({
        title: 'Email Verified!',
        description: 'Your email address has been confirmed and your account is signed in.',
      });
    }

    const currentUrl = new URL(window.location.href);
    const authError = currentUrl.searchParams.get('auth_error');
    const errorParam = currentUrl.searchParams.get('error');
    const errorCode = currentUrl.searchParams.get('error_code');

    const isResetPasswordRoute = currentUrl.pathname.startsWith('/reset-password');
    if (!isResetPasswordRoute && (authError || (errorParam && errorCode))) {
      const isExpired =
        authError === 'confirmation_link_expired' || errorCode === 'otp_expired';

      toast({
        variant: 'destructive',
        title: isExpired ? 'Confirmation Link Expired' : 'Email Verification Failed',
        description: isExpired
          ? 'This confirmation link has expired or was already used. If you already verified your account, try logging in; otherwise sign up again to receive a fresh verification email.'
          : 'This confirmation link is invalid or has already been used. If you already confirmed your email, please log in with your email and password.',
      });

      currentUrl.searchParams.delete('auth_error');
      currentUrl.searchParams.delete('error');
      currentUrl.searchParams.delete('error_code');
      currentUrl.searchParams.delete('error_description');
      const cleaned = `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`;
      window.history.replaceState({}, '', cleaned || '/');
    }
  }, [toast]);

  return <>{children}</>;
}
