'use client';

import React, { useState } from 'react';
import { useRouter } from 'next/navigation';
import { motion, AnimatePresence } from 'framer-motion';
import { X, Mail, Lock, User, Eye, EyeOff, Loader2, CheckCircle2, ArrowLeft } from 'lucide-react';
import { useForm, type Resolver } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import * as z from 'zod';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/store/useAuth';
import { useToast } from '@/hooks/use-toast';

const loginSchema = z.object({
  email: z.string().email('Please enter a valid email address'),
  password: z.string().min(6, 'Password must be at least 6 characters'),
});

const signupSchema = z.object({
  name: z.string().min(2, 'Name must be at least 2 characters'),
  email: z.string().email('Please enter a valid email address'),
  password: z.string().min(6, 'Password must be at least 6 characters'),
});

const forgotSchema = z.object({
  name: z.string().optional(),
  email: z.string().email('Please enter a valid email address'),
  password: z.string().optional(),
});

type AuthFormValues = {
  name?: string;
  email: string;
  password?: string;
};

interface AuthModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialMode?: 'login' | 'signup' | 'forgot';
}

export function AuthModal({ isOpen, onClose, initialMode = 'login' }: AuthModalProps) {
  const [mode, setMode] = useState<'login' | 'signup' | 'forgot'>(initialMode);
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [forgotSuccessMessage, setForgotSuccessMessage] = useState<string | null>(null);
  const { toast } = useToast();
  const router = useRouter();

  const {
    register,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<AuthFormValues>({
    resolver: (values, context, options) => {
      if (mode === 'login') {
        return (zodResolver(loginSchema) as unknown as Resolver<AuthFormValues>)(
          values,
          context,
          options
        );
      }
      if (mode === 'signup') {
        return (zodResolver(signupSchema) as unknown as Resolver<AuthFormValues>)(
          values,
          context,
          options
        );
      }
      return (zodResolver(forgotSchema) as unknown as Resolver<AuthFormValues>)(
        values,
        context,
        options
      );
    },
    defaultValues: {
      name: '',
      email: '',
      password: '',
    },
  });

  const { login, signup, requestPasswordReset } = useAuth();

  const handleClose = () => {
    setForgotSuccessMessage(null);
    setMode(initialMode);
    reset();
    onClose();
  };

  const onSubmit = async (values: AuthFormValues) => {
    setIsLoading(true);
    try {
      if (mode === 'forgot') {
        setForgotSuccessMessage(null);
        const result = await requestPasswordReset(values.email);
        setForgotSuccessMessage(result.message);
        return;
      }

      if (mode === 'signup') {
        const result = await signup(values.name || '', values.email, values.password || '');
        if (result.needsEmailConfirmation) {
          toast({
            title: 'Verification Email Sent',
            description: `We sent a confirmation link to ${values.email}. Please verify your email to log in.`,
          });
        } else {
          toast({
            title: 'Welcome to Rainbow Enterprises!',
            description: 'Your account has been created successfully.',
          });
        }
      } else {
        const loggedInUser = await login(values.email, values.password || '');
        toast({
          title: 'Welcome Back!',
          description: `Signed in as ${loggedInUser.name || loggedInUser.email}.`,
        });
        if (loggedInUser?.isAdmin) {
          router.push('/admin/dashboard');
        }
      }
      handleClose();
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : 'Something went wrong. Please try again.';
      toast({
        title: mode === 'forgot' ? 'Reset Request Error' : 'Authentication Error',
        description: message,
        variant: 'destructive',
      });
    } finally {
      setIsLoading(false);
    }
  };

  const switchMode = (nextMode: 'login' | 'signup' | 'forgot') => {
    setMode(nextMode);
    setForgotSuccessMessage(null);
    reset();
  };

  const toggleMode = () => {
    switchMode(mode === 'login' ? 'signup' : 'login');
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <>
          {/* Overlay */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 0.5 }}
            exit={{ opacity: 0 }}
            onClick={handleClose}
            className="fixed inset-0 bg-black/60 z-[70] backdrop-blur-sm"
          />

          {/* Modal Card */}
          <div className="fixed inset-0 flex items-center justify-center z-[70] p-3 sm:p-4">
            <motion.div
              initial={{ scale: 0.95, opacity: 0, y: 15 }}
              animate={{ scale: 1, opacity: 1, y: 0 }}
              exit={{ scale: 0.95, opacity: 0, y: 15 }}
              transition={{ duration: 0.25 }}
              className="w-full max-w-md max-h-[90vh] overflow-y-auto bg-background border border-border rounded-2xl shadow-2xl p-5 sm:p-8 relative"
            >
              {/* Top Accent Bar */}
              <div className="absolute top-0 left-0 right-0 h-1.5 bg-gradient-to-r from-primary via-secondary to-accent" />

              {/* Close Button */}
              <Button
                variant="ghost"
                size="icon"
                onClick={handleClose}
                aria-label="Close authentication modal"
                className="absolute top-4 right-4 rounded-full text-muted-foreground hover:text-foreground"
              >
                <X className="h-5 w-5" />
              </Button>

              {/* Title & Description */}
              <div className="text-center mb-6">
                <h2 className="text-2xl font-bold tracking-tight">
                  {mode === 'login'
                    ? 'Welcome Back'
                    : mode === 'signup'
                      ? 'Create Account'
                      : 'Reset Password'}
                </h2>
                <p className="text-sm text-muted-foreground mt-1.5">
                  {mode === 'login'
                    ? 'Log in to manage orders and checkout fast'
                    : mode === 'signup'
                      ? 'Join Rainbow Enterprises for organic & healthy groceries'
                      : 'Enter your email address to receive password reset instructions'}
                </p>
              </div>

              {mode === 'forgot' && forgotSuccessMessage ? (
                <div className="space-y-5">
                  <div
                    role="status"
                    className="p-4 rounded-xl bg-primary/10 border border-primary/20 flex items-start gap-3 text-sm text-foreground"
                  >
                    <CheckCircle2 className="h-5 w-5 text-primary shrink-0 mt-0.5" />
                    <p className="leading-relaxed">{forgotSuccessMessage}</p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => switchMode('login')}
                    className="w-full py-5 rounded-xl font-semibold flex items-center justify-center gap-2"
                  >
                    <ArrowLeft className="h-4 w-4" />
                    Back to Log In
                  </Button>
                </div>
              ) : (
                /* Form */
                <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
                  {mode === 'signup' && (
                    <div className="space-y-1.5">
                      <label htmlFor="auth-name" className="text-xs font-bold text-muted-foreground uppercase tracking-wider">
                        Full Name
                      </label>
                      <div className="relative">
                        <User className="absolute left-3 top-3 h-5 w-5 text-muted-foreground" aria-hidden="true" />
                        <input
                          id="auth-name"
                          {...register('name')}
                          type="text"
                          aria-invalid={Boolean(errors.name)}
                          placeholder="John Doe"
                          className="w-full pl-10 pr-4 py-2.5 bg-muted/50 border border-border rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/50 text-sm"
                        />
                      </div>
                      {errors.name && (
                        <p role="alert" className="text-xs text-destructive mt-0.5">{errors.name.message}</p>
                      )}
                    </div>
                  )}

                  <div className="space-y-1.5">
                    <label htmlFor="auth-email" className="text-xs font-bold text-muted-foreground uppercase tracking-wider">
                      Email Address
                    </label>
                    <div className="relative">
                      <Mail className="absolute left-3 top-3 h-5 w-5 text-muted-foreground" aria-hidden="true" />
                      <input
                        id="auth-email"
                        {...register('email')}
                        type="email"
                        aria-invalid={Boolean(errors.email)}
                        placeholder="you@example.com"
                        className="w-full pl-10 pr-4 py-2.5 bg-muted/50 border border-border rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/50 text-sm"
                      />
                    </div>
                    {errors.email && (
                      <p role="alert" className="text-xs text-destructive mt-0.5">{errors.email.message}</p>
                    )}
                  </div>

                  {mode !== 'forgot' && (
                    <div className="space-y-1.5">
                      <div className="flex justify-between items-center">
                        <label htmlFor="auth-password" className="text-xs font-bold text-muted-foreground uppercase tracking-wider">
                          Password
                        </label>
                        {mode === 'login' && (
                          <button
                            type="button"
                            onClick={() => switchMode('forgot')}
                            className="text-xs font-semibold text-primary hover:underline cursor-pointer"
                          >
                            Forgot?
                          </button>
                        )}
                      </div>
                      <div className="relative">
                        <Lock className="absolute left-3 top-3 h-5 w-5 text-muted-foreground" aria-hidden="true" />
                        <input
                          id="auth-password"
                          {...register('password')}
                          type={showPassword ? 'text' : 'password'}
                          aria-invalid={Boolean(errors.password)}
                          placeholder="••••••••"
                          className="w-full pl-10 pr-10 py-2.5 bg-muted/50 border border-border rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/50 text-sm"
                        />
                        <button
                          type="button"
                          onClick={() => setShowPassword(!showPassword)}
                          aria-label={showPassword ? 'Hide password' : 'Show password'}
                          className="absolute right-3 top-3 text-muted-foreground hover:text-foreground"
                        >
                          {showPassword ? <EyeOff className="h-5 w-5" /> : <Eye className="h-5 w-5" />}
                        </button>
                      </div>
                      {errors.password && (
                        <p role="alert" className="text-xs text-destructive mt-0.5">{errors.password.message}</p>
                      )}
                    </div>
                  )}

                  <Button
                    type="submit"
                    disabled={isLoading}
                    className="w-full bg-primary hover:bg-primary/90 text-primary-foreground py-6 rounded-xl font-semibold mt-6"
                  >
                    {isLoading ? (
                      <Loader2 className="h-5 w-5 animate-spin mx-auto" />
                    ) : mode === 'login' ? (
                      'Log In'
                    ) : mode === 'signup' ? (
                      'Create Account'
                    ) : (
                      'Send Reset Instructions'
                    )}
                  </Button>
                </form>
              )}

              {/* Mode Toggle */}
              <div className="text-center mt-6 text-sm">
                {mode === 'forgot' ? (
                  <button
                    type="button"
                    onClick={() => switchMode('login')}
                    className="font-bold text-primary hover:underline inline-flex items-center gap-1"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                    Back to Log In
                  </button>
                ) : (
                  <>
                    <span className="text-muted-foreground">
                      {mode === 'login' ? "Don't have an account?" : 'Already have an account?'}
                    </span>{' '}
                    <button
                      type="button"
                      onClick={toggleMode}
                      className="font-bold text-primary hover:underline"
                    >
                      {mode === 'login' ? 'Sign Up' : 'Log In'}
                    </button>
                  </>
                )}
              </div>
            </motion.div>
          </div>
        </>
      )}
    </AnimatePresence>
  );
}
