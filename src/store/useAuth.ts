import { create } from 'zustand';
import { executeValidatedProfileUpdate } from '@/lib/account/profile';
import {
  GENERIC_FORGOT_PASSWORD_MESSAGE,
  getRecoveryRedirectUrl,
  getSignupRedirectUrl,
  resolveAuthSiteOrigin,
  validatePasswordResetInput,
} from '@/lib/auth/redirect';

function getClientAuthOrigin(): string {
  return resolveAuthSiteOrigin({
    browserOrigin: typeof window !== 'undefined' ? window.location.origin : undefined,
    env: {
      NEXT_PUBLIC_SITE_URL: process.env.NEXT_PUBLIC_SITE_URL,
      NEXT_PUBLIC_VERCEL_ENV: process.env.NEXT_PUBLIC_VERCEL_ENV,
      NEXT_PUBLIC_VERCEL_URL: process.env.NEXT_PUBLIC_VERCEL_URL,
    },
  });
}
import { supabase } from '@/lib/supabase';
import type { User, AuthChangeEvent, Session } from '@supabase/supabase-js';

export interface UserProfile {
  id: string;
  name: string;
  email: string;
  phone?: string;
  memberSince?: string;
  isAdmin?: boolean;
}

interface SignUpResult {
  needsEmailConfirmation: boolean;
}

interface PasswordResetRequestResult {
  message: string;
}

interface AuthState {
  user: UserProfile | null;
  authSessionSeq: number;
  isLoading: boolean;
  isUpdatingProfile: boolean;
  isInitialized: boolean;
  initialize: () => Promise<void>;
  login: (email: string, password: string) => Promise<UserProfile>;
  signup: (name: string, email: string, password: string, phone?: string) => Promise<SignUpResult>;
  logout: () => Promise<void>;
  updateProfile: (updatedProfile: { name: string; phone: string }) => Promise<{ name: string; phone: string }>;
  requestPasswordReset: (email: string) => Promise<PasswordResetRequestResult>;
  confirmPasswordReset: (password: string, confirmPassword: string) => Promise<void>;
}

async function fetchUserProfile(user: User): Promise<UserProfile> {
  try {
    const { data: profile } = await supabase
      .from('profiles')
      .select('name, email, phone, is_admin, created_at')
      .eq('id', user.id)
      .maybeSingle();

    return {
      id: user.id,
      name: profile?.name || user.user_metadata?.full_name || user.email || '',
      email: user.email || '',
      phone: profile?.phone || user.user_metadata?.phone || '',
      memberSince: new Date(profile?.created_at || user.created_at).toLocaleDateString('en-US', {
        month: 'long',
        year: 'numeric',
      }),
      isAdmin: profile?.is_admin || false,
    };
  } catch (err) {
    console.warn('[useAuth] Profile fetch failed, using auth user metadata:', err);
    return {
      id: user.id,
      name: user.user_metadata?.full_name || user.email || '',
      email: user.email || '',
      phone: user.user_metadata?.phone || '',
      memberSince: new Date(user.created_at).toLocaleDateString('en-US', {
        month: 'long',
        year: 'numeric',
      }),
      isAdmin: false,
    };
  }
}

let initPromise: Promise<void> | null = null;
let authListenerSubscribed = false;
let authMutationCounter = 0;
let authEventFetchCounter = 0;
let profileUpdateSeq = 0;
let inFlightLoginCount = 0;
let authTransitionChain: Promise<void> = Promise.resolve();

function enqueueAuthTransition<T>(task: () => Promise<T>): Promise<T> {
  const next = authTransitionChain.then(task, task);
  authTransitionChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

export const useAuth = create<AuthState>((set, get) => ({
  user: null,
  authSessionSeq: 0,
  isLoading: false,
  isUpdatingProfile: false,
  isInitialized: false,

  initialize: async () => {
    if (get().isInitialized) return;
    if (initPromise) return initPromise;

    initPromise = (async () => {
      const startMutationSeq = authMutationCounter;
      set({ isLoading: true });

      try {
        // 1. Set up reactive auth state change subscription first so no events are lost
        if (!authListenerSubscribed) {
          authListenerSubscribed = true;
          supabase.auth.onAuthStateChange(async (event: AuthChangeEvent, session: Session | null) => {
            if (event === 'SIGNED_OUT') {
              const hadUser = get().user !== null;
              if (hadUser) {
                authMutationCounter += 1;
                authEventFetchCounter += 1;
                set((state) => ({
                  user: null,
                  isUpdatingProfile: false,
                  isLoading: false,
                  authSessionSeq: state.authSessionSeq + 1,
                }));
              }
              return;
            }

            if (session?.user) {
              if (inFlightLoginCount > 0) {
                return;
              }
              const mutAtEvent = authMutationCounter;
              const fetchSeq = ++authEventFetchCounter;
              const userProfile = await fetchUserProfile(session.user);
              if (mutAtEvent !== authMutationCounter || fetchSeq !== authEventFetchCounter) {
                return;
              }
              if (inFlightLoginCount > 0) {
                return;
              }
              set((state) => {
                const isSameActiveSession =
                  state.user?.id === userProfile.id && event !== 'PASSWORD_RECOVERY';
                return {
                  user: userProfile,
                  isLoading: false,
                  authSessionSeq: isSameActiveSession
                    ? state.authSessionSeq
                    : state.authSessionSeq + 1,
                };
              });
            }
          });
        }

        // 2. Read local session from cookies (@supabase/ssr)
        const { data: { session } } = await supabase.auth.getSession();
        if (startMutationSeq !== authMutationCounter) {
          return;
        }

        if (session?.user) {
          const userProfile = await fetchUserProfile(session.user);
          if (startMutationSeq !== authMutationCounter) {
            return;
          }
          set((state) => ({
            user: userProfile,
            authSessionSeq: state.user?.id === userProfile.id ? state.authSessionSeq : state.authSessionSeq + 1,
          }));
        } else {
          // 3. Fallback: verify with getUser()
          const { data: { user } } = await supabase.auth.getUser();
          if (startMutationSeq !== authMutationCounter) {
            return;
          }
          if (user) {
            const userProfile = await fetchUserProfile(user);
            if (startMutationSeq !== authMutationCounter) {
              return;
            }
            set((state) => ({
              user: userProfile,
              authSessionSeq: state.user?.id === userProfile.id ? state.authSessionSeq : state.authSessionSeq + 1,
            }));
          } else if (!get().user) {
            set({ user: null });
          }
        }
      } catch (error) {
        console.error('[useAuth.initialize] Error initializing Supabase auth:', error);
        if (startMutationSeq === authMutationCounter && !get().user) {
          set({ user: null });
        }
      } finally {
        set((state) => ({
          isInitialized: true,
          isLoading: startMutationSeq === authMutationCounter ? false : state.isLoading,
        }));
        initPromise = null;
      }
    })();

    return initPromise;
  },

  login: async (email, password) => {
    const myMutationSeq = ++authMutationCounter;
    authEventFetchCounter += 1;
    set({ isLoading: true });

    if (typeof window !== 'undefined' && typeof fetch === 'function') {
      void fetch('/api/auth/recovery-status', {
        method: 'DELETE',
        credentials: 'same-origin',
      }).catch(() => undefined);
    }

    return enqueueAuthTransition(async () => {
      if (myMutationSeq !== authMutationCounter) {
        throw new Error('Authentication request was superseded by a newer action.');
      }

      inFlightLoginCount += 1;
      try {
        const { data: authData, error } = await supabase.auth.signInWithPassword({
          email: email.trim(),
          password,
        });

        if (error) throw error;
        if (!authData.user) throw new Error('No user returned from authentication.');

        if (myMutationSeq !== authMutationCounter) {
          throw new Error('Authentication request was superseded by a newer action.');
        }

        const loggedInUser = await fetchUserProfile(authData.user);
        if (myMutationSeq !== authMutationCounter) {
          throw new Error('Authentication request was superseded by a newer action.');
        }

        set((state) => ({
          user: loggedInUser,
          isLoading: false,
          isUpdatingProfile: false,
          authSessionSeq: state.authSessionSeq + 1,
        }));
        return loggedInUser;
      } catch (err) {
        if (myMutationSeq === authMutationCounter) {
          set({ isLoading: false });
        }
        throw err;
      } finally {
        inFlightLoginCount = Math.max(0, inFlightLoginCount - 1);
      }
    });
  },

  signup: async (name, email, password, phone = '') => {
    const myMutationSeq = ++authMutationCounter;
    authEventFetchCounter += 1;
    set({ isLoading: true });

    if (typeof window !== 'undefined' && typeof fetch === 'function') {
      void fetch('/api/auth/recovery-status', {
        method: 'DELETE',
        credentials: 'same-origin',
      }).catch(() => undefined);
    }

    return enqueueAuthTransition(async () => {
      try {
        if (myMutationSeq !== authMutationCounter) {
          throw new Error('Authentication request was superseded by a newer action.');
        }

        const emailRedirectTo = getSignupRedirectUrl(getClientAuthOrigin());
        const { data, error } = await supabase.auth.signUp({
          email: email.trim(),
          password,
          options: {
            data: {
              full_name: name.trim(),
              phone: phone.trim(),
            },
            emailRedirectTo,
          },
        });

        if (error) throw error;

        const needsEmailConfirmation = !data.session;

        if (data.session && data.user && myMutationSeq === authMutationCounter) {
          const newUser = await fetchUserProfile(data.user);
          if (myMutationSeq === authMutationCounter) {
            set((state) => ({
              user: newUser,
              isUpdatingProfile: false,
              authSessionSeq: state.authSessionSeq + 1,
            }));
          }
        }

        return { needsEmailConfirmation };
      } finally {
        if (myMutationSeq === authMutationCounter) {
          set({ isLoading: false });
        }
      }
    });
  },

  logout: async () => {
    const myMutationSeq = ++authMutationCounter;
    authEventFetchCounter += 1;
    // Immediately revoke local session state and advance session generation so stale responses cannot apply.
    set((state) => ({
      user: null,
      isUpdatingProfile: false,
      isLoading: true,
      authSessionSeq: state.authSessionSeq + 1,
    }));

    if (typeof window !== 'undefined' && typeof fetch === 'function') {
      void fetch('/api/auth/recovery-status', {
        method: 'DELETE',
        credentials: 'same-origin',
      }).catch(() => undefined);
    }

    return enqueueAuthTransition(async () => {
      try {
        const { error } = await supabase.auth.signOut();
        if (error) throw error;
      } catch (err) {
        console.error('[useAuth.logout] Sign out error:', err);
      } finally {
        if (myMutationSeq === authMutationCounter) {
          set({ user: null, isUpdatingProfile: false, isLoading: false });
        }
      }
    });
  },

  updateProfile: async (updatedProfile) => {
    const currentUser = get().user;
    const startSessionSeq = get().authSessionSeq;
    if (!currentUser) throw new Error('No user is currently logged in.');
    if (get().isUpdatingProfile) {
      throw new Error('A profile update is already in progress.');
    }

    const myProfileSeq = ++profileUpdateSeq;
    set({ isLoading: true, isUpdatingProfile: true });
    try {
      const normalized = await executeValidatedProfileUpdate(updatedProfile, {
        userId: currentUser.id,
        persistProfileRow: async (userId, data) => {
          const { data: updatedRow, error: profileError } = await supabase
            .from('profiles')
            .update({
              name: data.name,
              phone: data.phone,
            })
            .eq('id', userId)
            .select('name, phone')
            .maybeSingle();

          if (profileError) {
            return { ok: false, error: profileError.message };
          }
          if (!updatedRow) {
            return {
              ok: false,
              error: 'Unable to save profile updates. Please sign in again and retry.',
            };
          }
          return { ok: true };
        },
        syncAuthMetadata: async (data) => {
          if (get().user?.id !== currentUser.id || get().authSessionSeq !== startSessionSeq) {
            return { ok: false, error: 'Account session changed while saving profile updates.' };
          }
          const { error: authError } = await supabase.auth.updateUser({
            data: {
              full_name: data.name,
              phone: data.phone,
            },
          });
          if (authError) {
            return { ok: false, error: authError.message };
          }
          return { ok: true };
        },
      });

      if (get().user?.id !== currentUser.id || get().authSessionSeq !== startSessionSeq) {
        throw new Error('Account session changed while saving profile updates.');
      }

      set({
        user: {
          ...currentUser,
          name: normalized.name,
          phone: normalized.phone,
        },
      });

      return normalized;
    } finally {
      if (myProfileSeq === profileUpdateSeq) {
        set({ isLoading: false, isUpdatingProfile: false });
      }
    }
  },

  requestPasswordReset: async (email) => {
    const trimmedEmail = email.trim().toLowerCase();
    if (!trimmedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmedEmail)) {
      throw new Error('Please enter a valid email address.');
    }

    const redirectTo = getRecoveryRedirectUrl(getClientAuthOrigin());

    const { error } = await supabase.auth.resetPasswordForEmail(trimmedEmail, {
      redirectTo,
    });

    if (error) {
      const msg = (error.message || '').toLowerCase();
      if (msg.includes('rate limit') || msg.includes('too many') || msg.includes('network') || msg.includes('fetch')) {
        throw new Error('Unable to process password reset requests right now. Please wait a moment and try again.');
      }
    }

    return {
      message: GENERIC_FORGOT_PASSWORD_MESSAGE,
    };
  },

  confirmPasswordReset: async (password, confirmPassword) => {
    const check = validatePasswordResetInput(password, confirmPassword);
    if (!check.ok) {
      throw new Error(check.error);
    }

    const { error } = await supabase.auth.updateUser({
      password: check.password,
    });

    if (error) {
      throw error;
    }
  },
}));
