'use client';

import React, { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Eye,
  EyeOff,
  Loader2,
  Lock,
  ShieldCheck,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { AuthModal } from '@/components/auth/AuthModal';
import { formatPasswordResetError, validatePasswordResetInput } from '@/lib/auth/redirect';
import { supabase } from '@/lib/supabase';
import { useAuth } from '@/store/useAuth';

type RecoveryState = 'checking' | 'ready' | 'invalid' | 'success';

function ResetPasswordContent() {
  const searchParams = useSearchParams();
  const errorParam = searchParams.get('error');
  const errorCode = searchParams.get('error_code');

  const confirmPasswordReset = useAuth((state) => state.confirmPasswordReset);

  const [recoveryState, setRecoveryState] = useState<RecoveryState>(() =>
    errorParam || errorCode ? 'invalid' : 'checking'
  );
  const [linkErrorMessage, setLinkErrorMessage] = useState<string>(() =>
    errorParam || errorCode
      ? 'This password reset link is invalid or has expired. Please request a new reset email.'
      : ''
  );

  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [isForgotModalOpen, setIsForgotModalOpen] = useState(false);

  useEffect(() => {
    if (errorParam || errorCode) {
      return;
    }

    let cancelled = false;

    const verifyRecoverySession = async () => {
      try {
        const res = await fetch('/api/auth/recovery-status', {
          method: 'GET',
          cache: 'no-store',
          credentials: 'same-origin',
        });
        if (cancelled) return;

        const body = (await res.json().catch(() => null)) as {
          isRecoverySession?: boolean;
          error?: string;
        } | null;

        if (res.status === 503) {
          setRecoveryState('invalid');
          setLinkErrorMessage(
            body?.error ||
              'Password recovery verification is temporarily unavailable. Please try again shortly.'
          );
          return;
        }

        if (res.ok && body?.isRecoverySession) {
          setRecoveryState((prev) => (prev === 'success' ? prev : 'ready'));
          setLinkErrorMessage('');
          return;
        }

        setRecoveryState('invalid');
        setLinkErrorMessage(
          'Your password recovery session is missing, expired, or was not initiated from a valid recovery link. Please request a fresh password reset email.'
        );
      } catch {
        if (!cancelled) {
          setRecoveryState('invalid');
          setLinkErrorMessage(
            'Unable to verify your password reset session right now. Please request a new reset link.'
          );
        }
      }
    };

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event) => {
      if (cancelled) return;
      if (event === 'PASSWORD_RECOVERY') {
        void verifyRecoverySession();
      } else if (event === 'SIGNED_OUT') {
        setRecoveryState((prev) => (prev === 'success' ? prev : 'invalid'));
      }
    });

    void verifyRecoverySession();

    return () => {
      cancelled = true;
      subscription.unsubscribe();
    };
  }, [errorParam, errorCode]);

  const handleResetSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (isSubmitting) return;

    const validation = validatePasswordResetInput(password, confirmPassword);
    if (!validation.ok) {
      setSubmitError(validation.error);
      return;
    }

    setIsSubmitting(true);
    setSubmitError(null);
    try {
      const claimRes = await fetch('/api/auth/recovery-status', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
      });
      const claimBody = (await claimRes.json().catch(() => null)) as {
        authorized?: boolean;
        error?: string;
      } | null;

      if (!claimRes.ok || !claimBody?.authorized) {
        const message =
          claimBody?.error ||
          'Your password recovery session is invalid, expired, or has already been used.';
        if (claimRes.status === 401 || claimRes.status === 403) {
          setRecoveryState('invalid');
          setLinkErrorMessage(message);
        }
        setSubmitError(message);
        return;
      }

      await confirmPasswordReset(password, confirmPassword);
      await fetch('/api/auth/recovery-status', {
        method: 'DELETE',
        credentials: 'same-origin',
      }).catch(() => undefined);
      setPassword('');
      setConfirmPassword('');
      setRecoveryState('success');
    } catch (error) {
      // Because single-use recovery authorization was already consumed above, exit the recovery
      // session cleanly on update failure so the user requests a fresh link safely.
      await supabase.auth.signOut().catch(() => undefined);
      const formatted = formatPasswordResetError(error);
      setRecoveryState('invalid');
      setLinkErrorMessage(
        `${formatted} For security, this one-time recovery authorization cannot be reused—please request a fresh password reset email.`
      );
      setSubmitError(formatted);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="min-h-[70vh] flex items-center justify-center px-4 py-12">
      <div className="w-full max-w-md bg-background border border-border rounded-2xl shadow-xl p-6 sm:p-8 relative overflow-hidden space-y-6">
        <div className="absolute top-0 left-0 right-0 h-1.5 bg-gradient-to-r from-primary via-secondary to-accent" />

        <div className="text-center space-y-2">
          <div className="w-12 h-12 rounded-full bg-primary/10 text-primary flex items-center justify-center mx-auto">
            <ShieldCheck className="h-6 w-6" />
          </div>
          <h1 className="text-2xl font-brand font-bold tracking-tight text-[#1e3b26]">
            {recoveryState === 'success'
              ? 'Password Updated'
              : recoveryState === 'invalid'
                ? 'Reset Link Expired'
                : 'Set New Password'}
          </h1>
          <p className="text-sm text-muted-foreground">
            {recoveryState === 'success'
              ? 'Your account password has been changed securely.'
              : recoveryState === 'invalid'
                ? 'For your security, password recovery links expire quickly and can only be used once.'
                : 'Choose a strong new password of at least 8 characters.'}
          </p>
        </div>

        {recoveryState === 'checking' && (
          <div className="py-8 flex flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
            <Loader2 className="h-7 w-7 animate-spin text-primary" />
            <span>Verifying your recovery link...</span>
          </div>
        )}

        {recoveryState === 'invalid' && (
          <div className="space-y-5">
            <div
              role="alert"
              className="p-4 rounded-xl bg-destructive/10 border border-destructive/20 flex items-start gap-3 text-xs text-destructive font-medium"
            >
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{linkErrorMessage}</span>
            </div>

            <div className="space-y-3">
              <Button
                type="button"
                onClick={() => setIsForgotModalOpen(true)}
                className="w-full bg-primary hover:bg-primary/90 text-primary-foreground py-6 rounded-xl font-semibold"
              >
                Request New Reset Link
              </Button>
              <Link
                href="/"
                className="w-full inline-flex items-center justify-center border border-border bg-background hover:bg-muted py-3.5 px-4 rounded-xl text-sm font-semibold transition-colors"
              >
                Return to Home
              </Link>
            </div>
          </div>
        )}

        {recoveryState === 'success' && (
          <div className="space-y-5">
            <div
              role="status"
              className="p-4 rounded-xl bg-primary/10 border border-primary/20 flex items-start gap-3 text-sm text-foreground"
            >
              <CheckCircle2 className="h-5 w-5 text-primary shrink-0 mt-0.5" />
              <span>
                You are now signed in with your new password and can continue shopping or manage your account.
              </span>
            </div>

            <div className="space-y-3">
              <Link
                href="/dashboard"
                className="w-full bg-primary hover:bg-primary/90 text-primary-foreground py-4 px-4 rounded-xl text-sm font-semibold flex items-center justify-center gap-2 transition-colors"
              >
                Go to Your Dashboard
                <ArrowRight className="h-4 w-4" />
              </Link>
              <Link
                href="/shop"
                className="w-full inline-flex items-center justify-center border border-border bg-background hover:bg-muted py-3.5 px-4 rounded-xl text-sm font-semibold transition-colors"
              >
                Browse Organic Storefront
              </Link>
            </div>
          </div>
        )}

        {recoveryState === 'ready' && (
          <form onSubmit={handleResetSubmit} className="space-y-4">
            {submitError && (
              <div
                role="alert"
                className="p-3.5 rounded-xl bg-destructive/10 border border-destructive/20 flex items-start gap-2.5 text-xs text-destructive font-semibold"
              >
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                <span>{submitError}</span>
              </div>
            )}

            <div className="space-y-1.5">
              <label
                htmlFor="new-password"
                className="text-xs font-bold text-muted-foreground uppercase tracking-wider"
              >
                New Password
              </label>
              <div className="relative">
                <Lock className="absolute left-3 top-3 h-5 w-5 text-muted-foreground" />
                <input
                  id="new-password"
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="new-password"
                  placeholder="At least 8 characters"
                  className="w-full pl-10 pr-10 py-2.5 bg-muted/50 border border-border rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/50 text-sm"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  className="absolute right-3 top-3 text-muted-foreground hover:text-foreground"
                >
                  {showPassword ? <EyeOff className="h-5 w-5" /> : <Eye className="h-5 w-5" />}
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="confirm-password"
                className="text-xs font-bold text-muted-foreground uppercase tracking-wider"
              >
                Confirm New Password
              </label>
              <div className="relative">
                <Lock className="absolute left-3 top-3 h-5 w-5 text-muted-foreground" />
                <input
                  id="confirm-password"
                  type={showConfirmPassword ? 'text' : 'password'}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  autoComplete="new-password"
                  placeholder="Re-enter your new password"
                  className="w-full pl-10 pr-10 py-2.5 bg-muted/50 border border-border rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/50 text-sm"
                />
                <button
                  type="button"
                  onClick={() => setShowConfirmPassword((v) => !v)}
                  aria-label={showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'}
                  className="absolute right-3 top-3 text-muted-foreground hover:text-foreground"
                >
                  {showConfirmPassword ? <EyeOff className="h-5 w-5" /> : <Eye className="h-5 w-5" />}
                </button>
              </div>
            </div>

            <Button
              type="submit"
              disabled={isSubmitting}
              className="w-full bg-primary hover:bg-primary/90 text-primary-foreground py-6 rounded-xl font-semibold mt-4"
            >
              {isSubmitting ? (
                <span className="inline-flex items-center gap-2">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Updating Password...
                </span>
              ) : (
                'Update Password'
              )}
            </Button>
          </form>
        )}
      </div>

      <AuthModal
        isOpen={isForgotModalOpen}
        onClose={() => setIsForgotModalOpen(false)}
        initialMode="forgot"
      />
    </div>
  );
}

export default function ResetPasswordPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-[60vh] flex flex-col items-center justify-center gap-3">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
          <p className="text-sm text-muted-foreground font-semibold">Loading password reset...</p>
        </div>
      }
    >
      <ResetPasswordContent />
    </Suspense>
  );
}
