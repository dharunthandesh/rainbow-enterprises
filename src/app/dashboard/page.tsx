'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import {
  User,
  ShoppingBag,
  Heart,
  MapPin,
  LogOut,
  ChevronRight,
  Package,
  Calendar,
  Loader2,
  AlertCircle,
  RefreshCw,
  Eye,
  Receipt,
  Truck,
  X,
  CreditCard,
  ChevronLeft,
  Info,
} from 'lucide-react';
import type {
  CustomerOrderDetail,
  CustomerOrdersPagination,
  CustomerOrderSummary,
} from '@/lib/account/orders';
import {
  deriveRecentDeliveryAddresses,
  formatOrderDateOnly,
  formatOrderDateTime,
  getOrderStatusBadgeClasses,
  MAX_RECENT_ADDRESS_FETCH_ORDERS,
} from '@/lib/account/client';
import { normalizeIndianMobile, validateCustomerName } from '@/lib/account/profile';
import { Button } from '@/components/ui/button';
import { useToast } from '@/hooks/use-toast';
import { useAuth, type UserProfile } from '@/store/useAuth';
import { AuthModal } from '@/components/auth/AuthModal';

const DASHBOARD_PAGE_SIZE = 5;

interface OrdersFetchState {
  sessionKey: string | null;
  page: number;
  orders: CustomerOrderSummary[];
  pagination: CustomerOrdersPagination | null;
  error: string | null;
  sessionExpired: boolean;
}

interface ProfileSettingsFormProps {
  user: UserProfile;
  isUpdatingProfile: boolean;
  onSaveProfile: (input: { name: string; phone: string }) => Promise<{ name: string; phone: string }>;
  onSuccessToast: (message: string) => void;
  onErrorToast: (message: string) => void;
}

function ProfileSettingsForm({
  user,
  isUpdatingProfile,
  onSaveProfile,
  onSuccessToast,
  onErrorToast,
}: ProfileSettingsFormProps) {
  const [name, setName] = useState(user.name || '');
  const [phone, setPhone] = useState(user.phone || '');
  const [fieldErrors, setFieldErrors] = useState<{ name?: string; phone?: string }>({});
  const [submitFeedback, setSubmitFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isUpdatingProfile) return;

    setSubmitFeedback(null);

    const nameCheck = validateCustomerName(name);
    const phoneCheck = normalizeIndianMobile(phone);

    const nextErrors: { name?: string; phone?: string } = {};
    if (!nameCheck.ok) nextErrors.name = nameCheck.error;
    if (!phoneCheck.ok) nextErrors.phone = phoneCheck.error;

    if (nextErrors.name || nextErrors.phone) {
      setFieldErrors(nextErrors);
      setSubmitFeedback({
        type: 'error',
        message: 'Please fix the highlighted profile fields before saving.',
      });
      return;
    }

    setFieldErrors({});
    try {
      const saved = await onSaveProfile({
        name: nameCheck.ok ? nameCheck.data : name,
        phone: phoneCheck.ok ? phoneCheck.data : phone,
      });
      setName(saved.name);
      setPhone(saved.phone);
      setSubmitFeedback({
        type: 'success',
        message: 'Your account details have been saved successfully.',
      });
      onSuccessToast('Your account details have been saved successfully.');
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Unable to save profile updates right now.';
      setSubmitFeedback({ type: 'error', message });
      onErrorToast(message);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-6" noValidate>
      <h2 className="text-xl font-bold border-b border-border pb-3 flex items-center gap-2">
        <User className="h-5 w-5 text-primary" />
        Profile Settings
      </h2>

      {submitFeedback && (
        <div
          role={submitFeedback.type === 'error' ? 'alert' : 'status'}
          className={`p-3.5 rounded-xl border text-xs font-semibold flex items-start gap-2 ${
            submitFeedback.type === 'success'
              ? 'bg-emerald-600/10 border-emerald-600/20 text-emerald-700 dark:text-emerald-400'
              : 'bg-destructive/10 border-destructive/20 text-destructive'
          }`}
        >
          <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
          <span>{submitFeedback.message}</span>
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="space-y-1.5 min-w-0">
          <label
            htmlFor="dashboard-profile-name"
            className="text-xs font-bold uppercase tracking-wider text-muted-foreground"
          >
            Full Name
          </label>
          <input
            id="dashboard-profile-name"
            type="text"
            value={name}
            disabled={isUpdatingProfile}
            onChange={(e) => {
              setName(e.target.value);
              if (fieldErrors.name) {
                setFieldErrors((prev) => ({ ...prev, name: undefined }));
              }
            }}
            aria-invalid={Boolean(fieldErrors.name)}
            className="w-full px-4 py-2.5 bg-muted/40 border border-border rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/50 text-sm disabled:opacity-60"
          />
          {fieldErrors.name && (
            <p className="text-xs text-destructive font-medium">{fieldErrors.name}</p>
          )}
        </div>

        <div className="space-y-1.5 min-w-0">
          <label
            htmlFor="dashboard-profile-email"
            className="text-xs font-bold uppercase tracking-wider text-muted-foreground"
          >
            Email Address
          </label>
          <input
            id="dashboard-profile-email"
            type="email"
            value={user.email || ''}
            disabled
            className="w-full px-4 py-2.5 bg-muted/20 border border-border rounded-xl text-sm text-muted-foreground select-none"
          />
        </div>

        <div className="space-y-1.5 min-w-0">
          <label
            htmlFor="dashboard-profile-phone"
            className="text-xs font-bold uppercase tracking-wider text-muted-foreground"
          >
            Mobile Number (India)
          </label>
          <input
            id="dashboard-profile-phone"
            type="tel"
            inputMode="numeric"
            placeholder="10-digit mobile number"
            value={phone}
            disabled={isUpdatingProfile}
            onChange={(e) => {
              setPhone(e.target.value);
              if (fieldErrors.phone) {
                setFieldErrors((prev) => ({ ...prev, phone: undefined }));
              }
            }}
            aria-invalid={Boolean(fieldErrors.phone)}
            className="w-full px-4 py-2.5 bg-muted/40 border border-border rounded-xl focus:outline-none focus:ring-2 focus:ring-primary/50 text-sm disabled:opacity-60"
          />
          {fieldErrors.phone && (
            <p className="text-xs text-destructive font-medium">{fieldErrors.phone}</p>
          )}
        </div>

        <div className="space-y-1.5 min-w-0">
          <label
            htmlFor="dashboard-profile-since"
            className="text-xs font-bold uppercase tracking-wider text-muted-foreground"
          >
            Account Status
          </label>
          <input
            id="dashboard-profile-since"
            type="text"
            value={`Registered member since ${user.memberSince || 'January 2026'}`}
            disabled
            className="w-full px-4 py-2.5 bg-muted/20 border border-border rounded-xl text-sm text-muted-foreground select-none"
          />
        </div>
      </div>

      <Button
        type="submit"
        disabled={isUpdatingProfile}
        className="bg-primary hover:bg-primary/95 text-primary-foreground font-bold px-6 py-5 rounded-xl text-sm flex items-center gap-2"
      >
        {isUpdatingProfile && <Loader2 className="h-4 w-4 animate-spin" />}
        {isUpdatingProfile ? 'Saving Changes...' : 'Save Account Changes'}
      </Button>
    </form>
  );
}

export default function DashboardPage() {
  const [activeTab, setActiveTab] = useState<'profile' | 'orders' | 'wishlist' | 'addresses'>('orders');
  const [isAuthOpen, setIsAuthOpen] = useState(false);
  const { toast } = useToast();
  const { user, authSessionSeq, isInitialized, isUpdatingProfile, logout, updateProfile } = useAuth();
  const router = useRouter();

  const [currentPage, setCurrentPage] = useState(1);
  const [ordersReloadNonce, setOrdersReloadNonce] = useState(0);
  const [isLoadingOrders, setIsLoadingOrders] = useState(false);
  const [ordersState, setOrdersState] = useState<OrdersFetchState>({
    sessionKey: null,
    page: 1,
    orders: [],
    pagination: null,
    error: null,
    sessionExpired: false,
  });

  // Scoped order detail cache keyed by `${sessionKey}` and `orderNumber` to prevent cross-account & same-account relogin bleed
  const [detailCache, setDetailCache] = useState<{
    sessionKey: string | null;
    byOrderNumber: Record<string, CustomerOrderDetail>;
  }>({ sessionKey: null, byOrderNumber: {} });

  const [selectedOrderModal, setSelectedOrderModal] = useState<{
    sessionKey: string;
    orderNumber: string;
  } | null>(null);
  const [isLoadingDetail, setIsLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [isLoadingAddresses, setIsLoadingAddresses] = useState(false);
  const [addressesError, setAddressesError] = useState<string | null>(null);
  const [addressesReloadNonce, setAddressesReloadNonce] = useState(0);

  // Redirect admin users to the admin dashboard
  useEffect(() => {
    if (isInitialized && user?.isAdmin) {
      router.replace('/admin/dashboard');
    }
  }, [user, isInitialized, router]);

  const currentUserId = user?.id ?? null;
  const sessionKey = currentUserId ? `${currentUserId}:${authSessionSeq}` : null;
  const activeSessionKeyRef = useRef<string | null>(sessionKey);
  const detailRequestSeqRef = useRef(0);
  useEffect(() => {
    activeSessionKeyRef.current = sessionKey;
    detailRequestSeqRef.current += 1;
  }, [sessionKey]);

  const selectedOrderNumber =
    sessionKey && selectedOrderModal?.sessionKey === sessionKey
      ? selectedOrderModal.orderNumber
      : null;

  // Derived session-scoped views: immediately discard stale state on logout, relogin, or account switch
  const effectiveOrders = useMemo(
    () => (sessionKey && ordersState.sessionKey === sessionKey ? ordersState.orders : []),
    [sessionKey, ordersState]
  );
  const effectivePagination =
    sessionKey && ordersState.sessionKey === sessionKey ? ordersState.pagination : null;
  const effectiveOrdersError =
    sessionKey && ordersState.sessionKey === sessionKey ? ordersState.error : null;
  const isSessionExpired =
    sessionKey !== null && ordersState.sessionKey === sessionKey && ordersState.sessionExpired;

  const userDetailsMap = useMemo(
    () => (sessionKey && detailCache.sessionKey === sessionKey ? detailCache.byOrderNumber : {}),
    [sessionKey, detailCache]
  );
  const userDetailsMapRef = useRef(userDetailsMap);
  useEffect(() => {
    userDetailsMapRef.current = userDetailsMap;
  }, [userDetailsMap]);

  // Fetch paginated order history cleanly for the verified signed-in customer session
  useEffect(() => {
    if (!isInitialized || !sessionKey || !currentUserId || user?.isAdmin) {
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    const requestSessionKey = sessionKey;

    const loadOrders = async () => {
      setIsLoadingOrders(true);
      try {
        const params = new URLSearchParams({
          page: String(currentPage),
          pageSize: String(DASHBOARD_PAGE_SIZE),
        });
        const response = await fetch(`/api/account/orders?${params.toString()}`, {
          method: 'GET',
          cache: 'no-store',
          credentials: 'same-origin',
          signal: controller.signal,
        });

        const payload = (await response.json().catch(() => null)) as {
          orders?: CustomerOrderSummary[];
          pagination?: CustomerOrdersPagination;
          error?: string;
        } | null;

        if (cancelled || activeSessionKeyRef.current !== requestSessionKey) return;

        if (response.status === 401) {
          setOrdersState({
            sessionKey: requestSessionKey,
            page: currentPage,
            orders: [],
            pagination: null,
            error: 'Your authentication session has expired. Please sign in again.',
            sessionExpired: true,
          });
          setDetailCache({ sessionKey: requestSessionKey, byOrderNumber: {} });
          setSelectedOrderModal(null);
          return;
        }

        if (!response.ok || !Array.isArray(payload?.orders)) {
          throw new Error(payload?.error || 'Unable to load your order history right now.');
        }

        setOrdersState({
          sessionKey: requestSessionKey,
          page: currentPage,
          orders: payload.orders,
          pagination: payload.pagination ?? null,
          error: null,
          sessionExpired: false,
        });
      } catch (error) {
        if (
          cancelled ||
          activeSessionKeyRef.current !== requestSessionKey ||
          (error instanceof Error && error.name === 'AbortError')
        ) {
          return;
        }
        const message =
          error instanceof Error ? error.message : 'Unable to load your order history right now.';
        setOrdersState({
          sessionKey: requestSessionKey,
          page: currentPage,
          orders: [],
          pagination: null,
          error: message,
          sessionExpired: false,
        });
      } finally {
        if (!cancelled && activeSessionKeyRef.current === requestSessionKey) {
          setIsLoadingOrders(false);
        }
      }
    };

    void loadOrders();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [isInitialized, sessionKey, currentUserId, user?.isAdmin, currentPage, ordersReloadNonce]);

  const fetchOrderDetail = useCallback(
    async (
      orderNumber: string,
      signal?: AbortSignal,
      skipCacheUpdate = false
    ): Promise<CustomerOrderDetail | null> => {
      if (!sessionKey) return null;
      const requestSessionKey = sessionKey;

      const response = await fetch(
        `/api/account/orders/${encodeURIComponent(orderNumber)}`,
        {
          method: 'GET',
          cache: 'no-store',
          credentials: 'same-origin',
          signal,
        }
      );

      if (signal?.aborted || activeSessionKeyRef.current !== requestSessionKey) {
        return null;
      }

      const payload = (await response.json().catch(() => null)) as {
        order?: CustomerOrderDetail;
        error?: string;
      } | null;

      if (signal?.aborted || activeSessionKeyRef.current !== requestSessionKey) {
        return null;
      }

      if (response.status === 401) {
        setOrdersState({
          sessionKey: requestSessionKey,
          page: currentPage,
          orders: [],
          pagination: null,
          error: 'Your authentication session has expired. Please sign in again.',
          sessionExpired: true,
        });
        setDetailCache({ sessionKey: requestSessionKey, byOrderNumber: {} });
        setSelectedOrderModal(null);
        throw new Error('Your session has expired. Please sign in again.');
      }

      if (!response.ok || !payload?.order) {
        throw new Error(payload?.error || 'Unable to load order details right now.');
      }

      const detail = payload.order;
      if (!skipCacheUpdate) {
        setDetailCache((prev) => {
          if (activeSessionKeyRef.current !== requestSessionKey) {
            return prev;
          }
          return {
            sessionKey: requestSessionKey,
            byOrderNumber:
              prev.sessionKey === requestSessionKey
                ? { ...prev.byOrderNumber, [detail.orderNumber]: detail }
                : { [detail.orderNumber]: detail },
          };
        });
      }

      return detail;
    },
    [sessionKey, currentPage]
  );

  const handleOpenOrderDetail = async (orderNumber: string) => {
    if (!sessionKey) return;
    const requestSessionKey = sessionKey;
    const requestSeq = ++detailRequestSeqRef.current;
    setSelectedOrderModal({ sessionKey: requestSessionKey, orderNumber });
    setDetailError(null);

    if (userDetailsMap[orderNumber]) {
      setIsLoadingDetail(false);
      return;
    }

    setIsLoadingDetail(true);
    try {
      await fetchOrderDetail(orderNumber);
    } catch (error) {
      if (
        activeSessionKeyRef.current !== requestSessionKey ||
        detailRequestSeqRef.current !== requestSeq
      ) {
        return;
      }
      const message =
        error instanceof Error ? error.message : 'Unable to load order details right now.';
      setDetailError(message);
    } finally {
      if (
        activeSessionKeyRef.current === requestSessionKey &&
        detailRequestSeqRef.current === requestSeq
      ) {
        setIsLoadingDetail(false);
      }
    }
  };

  // Bounded address hydration for the Recent Delivery Addresses tab (max 5 recent orders)
  useEffect(() => {
    if (
      activeTab !== 'addresses' ||
      !isInitialized ||
      !sessionKey ||
      !currentUserId ||
      user?.isAdmin ||
      isSessionExpired ||
      effectiveOrders.length === 0
    ) {
      return;
    }

    const recentCandidates = effectiveOrders.slice(0, MAX_RECENT_ADDRESS_FETCH_ORDERS);
    const cachedMap = userDetailsMapRef.current;
    const missingOrderNumbers = recentCandidates
      .map((order) => order.orderNumber)
      .filter((orderNum) => !cachedMap[orderNum]);

    if (missingOrderNumbers.length === 0) {
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    const requestSessionKey = sessionKey;

    const loadRecentAddresses = async () => {
      setIsLoadingAddresses(true);
      setAddressesError(null);
      try {
        const fetched = await Promise.all(
          missingOrderNumbers.map((orderNum) =>
            fetchOrderDetail(orderNum, controller.signal, true)
          )
        );
        if (cancelled || activeSessionKeyRef.current !== requestSessionKey) return;

        const batchEntries: Record<string, CustomerOrderDetail> = {};
        for (const item of fetched) {
          if (item) {
            batchEntries[item.orderNumber] = item;
          }
        }
        setDetailCache((prev) => {
          if (activeSessionKeyRef.current !== requestSessionKey) return prev;
          return {
            sessionKey: requestSessionKey,
            byOrderNumber:
              prev.sessionKey === requestSessionKey
                ? { ...prev.byOrderNumber, ...batchEntries }
                : batchEntries,
          };
        });
      } catch (error) {
        if (
          !cancelled &&
          activeSessionKeyRef.current === requestSessionKey &&
          !(error instanceof Error && error.name === 'AbortError')
        ) {
          const message =
            error instanceof Error
              ? error.message
              : 'Unable to load previous delivery addresses right now.';
          setAddressesError(message);
        }
      } finally {
        if (!cancelled && activeSessionKeyRef.current === requestSessionKey) {
          setIsLoadingAddresses(false);
        }
      }
    };

    void loadRecentAddresses();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    activeTab,
    isInitialized,
    sessionKey,
    currentUserId,
    user?.isAdmin,
    isSessionExpired,
    effectiveOrders,
    fetchOrderDetail,
    addressesReloadNonce,
  ]);

  const recentDeliveryAddresses = useMemo(
    () => deriveRecentDeliveryAddresses(Object.values(userDetailsMap)),
    [userDetailsMap]
  );

  const selectedDetail =
    selectedOrderNumber && userDetailsMap[selectedOrderNumber]
      ? userDetailsMap[selectedOrderNumber]
      : null;

  const handleLogout = async () => {
    detailRequestSeqRef.current += 1;
    setSelectedOrderModal(null);
    setDetailError(null);
    setIsLoadingDetail(false);
    setCurrentPage(1);
    setDetailCache({ sessionKey: null, byOrderNumber: {} });
    setOrdersState({
      sessionKey: null,
      page: 1,
      orders: [],
      pagination: null,
      error: null,
      sessionExpired: false,
    });
    await logout();
    toast({ title: 'Logged Out', description: 'Session ended successfully.' });
    router.push('/');
  };

  // 1. Loading State
  if (!isInitialized) {
    return (
      <div className="min-h-[60vh] flex flex-col items-center justify-center gap-3">
        <Loader2 className="h-10 w-10 animate-spin text-primary" />
        <p className="text-sm font-semibold text-muted-foreground">Loading your dashboard...</p>
      </div>
    );
  }

  // 2. Unauthenticated State
  if (!user) {
    return (
      <div className="max-w-md mx-auto px-6 py-24 text-center space-y-6">
        <div className="w-20 h-20 bg-primary/10 rounded-full flex items-center justify-center mx-auto text-primary">
          <User className="h-10 w-10" />
        </div>
        <div className="space-y-2">
          <h2 className="text-2xl font-bold tracking-tight text-[#1e3b26]">Dashboard Access</h2>
          <p className="text-muted-foreground text-sm">
            Please sign in or create a new account to view your dashboard, check your order history, and update settings.
          </p>
        </div>
        <Button
          onClick={() => setIsAuthOpen(true)}
          className="w-full bg-primary hover:bg-primary/95 text-primary-foreground py-6 rounded-xl font-bold mt-4 shadow-sm"
        >
          Sign In / Create Account
        </Button>
        <AuthModal isOpen={isAuthOpen} onClose={() => setIsAuthOpen(false)} />
      </div>
    );
  }

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-10 space-y-10 overflow-x-hidden">
      {/* Title */}
      <div className="space-y-2">
        <h1 className="text-3xl font-brand font-black text-[#1e3b26] tracking-tight">
          Your{' '}
          <span className="font-serif-elegant italic font-normal text-[#b08953] tracking-normal">
            Dashboard
          </span>
        </h1>
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Link href="/" className="hover:text-primary">
            Home
          </Link>
          <ChevronRight className="h-3.5 w-3.5" />
          <span className="font-semibold text-foreground">Dashboard</span>
        </div>
      </div>

      {/* Session Expired Alert */}
      {isSessionExpired && (
        <div
          role="alert"
          className="p-4 bg-destructive/10 border border-destructive/20 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-destructive"
        >
          <div className="flex items-center gap-2 font-semibold">
            <AlertCircle className="h-4 w-4 shrink-0" />
            <span>Your session has expired. Please sign in again to load your latest orders.</span>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setIsAuthOpen(true)}
            className="rounded-xl font-bold shrink-0"
          >
            Sign In Again
          </Button>
        </div>
      )}

      {/* Grid Layout */}
      <div className="grid grid-cols-1 lg:grid-cols-4 gap-8 items-start">
        {/* Sidebar Nav */}
        <div className="lg:col-span-1 bg-card border border-border rounded-2xl p-5 shadow-sm space-y-2 min-w-0">
          {/* User profile card */}
          <div className="flex items-center gap-3 p-3 border-b border-border pb-4 mb-3 min-w-0">
            <div className="w-12 h-12 rounded-full bg-[#1e3b26]/10 flex items-center justify-center text-[#1e3b26] font-black text-lg shrink-0">
              {user.name
                ? user.name
                    .trim()
                    .split(/\s+/)
                    .slice(0, 2)
                    .map((p) => p[0])
                    .join('')
                    .toUpperCase()
                : 'U'}
            </div>
            <div className="min-w-0 flex-1">
              <h3 className="font-bold text-sm leading-snug truncate">{user.name}</h3>
              <span className="text-xs text-muted-foreground break-all block">{user.email}</span>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setActiveTab('orders')}
            className={`w-full flex items-center gap-3 px-4 py-3.5 rounded-xl font-bold text-sm transition-all text-left ${
              activeTab === 'orders'
                ? 'bg-primary text-primary-foreground shadow-sm'
                : 'hover:bg-primary/5 hover:text-primary text-foreground/80'
            }`}
          >
            <ShoppingBag className="h-4.5 w-4.5 shrink-0" />
            <span>Order History</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('wishlist')}
            className={`w-full flex items-center gap-3 px-4 py-3.5 rounded-xl font-bold text-sm transition-all text-left ${
              activeTab === 'wishlist'
                ? 'bg-primary text-primary-foreground shadow-sm'
                : 'hover:bg-primary/5 hover:text-primary text-foreground/80'
            }`}
          >
            <Heart className="h-4.5 w-4.5 shrink-0" />
            <span>Wishlist</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('addresses')}
            className={`w-full flex items-center gap-3 px-4 py-3.5 rounded-xl font-bold text-sm transition-all text-left ${
              activeTab === 'addresses'
                ? 'bg-primary text-primary-foreground shadow-sm'
                : 'hover:bg-primary/5 hover:text-primary text-foreground/80'
            }`}
          >
            <MapPin className="h-4.5 w-4.5 shrink-0" />
            <span>Recent Delivery Addresses</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('profile')}
            className={`w-full flex items-center gap-3 px-4 py-3.5 rounded-xl font-bold text-sm transition-all text-left ${
              activeTab === 'profile'
                ? 'bg-primary text-primary-foreground shadow-sm'
                : 'hover:bg-primary/5 hover:text-primary text-foreground/80'
            }`}
          >
            <User className="h-4.5 w-4.5 shrink-0" />
            <span>Profile Settings</span>
          </button>

          <button
            type="button"
            onClick={handleLogout}
            className="w-full flex items-center gap-3 px-4 py-3.5 rounded-xl font-bold text-sm text-destructive hover:bg-destructive/10 transition-all mt-4 border-t border-border pt-4 text-left cursor-pointer"
          >
            <LogOut className="h-4.5 w-4.5 shrink-0" />
            <span>Sign Out</span>
          </button>
        </div>

        {/* Dynamic Display Details */}
        <div className="lg:col-span-3 bg-card border border-border rounded-3xl p-5 sm:p-8 shadow-md min-w-0">
          {activeTab === 'orders' && (
            <div className="space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
                <h2 className="text-xl font-bold flex items-center gap-2">
                  <Package className="h-5 w-5 text-primary shrink-0" />
                  Order History
                </h2>
                {effectivePagination && (
                  <span className="text-xs font-semibold text-muted-foreground">
                    {effectivePagination.totalCount}{' '}
                    {effectivePagination.totalCount === 1 ? 'order' : 'orders'}
                  </span>
                )}
              </div>

              {isLoadingOrders && (
                <div className="space-y-4" aria-label="Loading orders">
                  {[1, 2].map((idx) => (
                    <div
                      key={idx}
                      className="border border-border rounded-2xl p-5 space-y-3 animate-pulse"
                    >
                      <div className="h-4 w-44 bg-muted rounded" />
                      <div className="h-3 w-full bg-muted rounded" />
                      <div className="h-3 w-2/3 bg-muted rounded" />
                    </div>
                  ))}
                </div>
              )}

              {!isLoadingOrders && effectiveOrdersError && (
                <div className="p-5 bg-destructive/10 border border-destructive/20 rounded-2xl space-y-3 text-sm">
                  <div className="flex items-start gap-2 text-destructive font-semibold">
                    <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                    <span>{effectiveOrdersError}</span>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setOrdersReloadNonce((n) => n + 1)}
                    className="rounded-xl font-bold gap-1.5"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    Retry Loading Orders
                  </Button>
                </div>
              )}

              {!isLoadingOrders && !effectiveOrdersError && effectiveOrders.length === 0 && (
                <div className="text-center py-12 px-4 border border-dashed border-border rounded-2xl space-y-4">
                  <div className="w-14 h-14 bg-primary/10 text-primary rounded-full flex items-center justify-center mx-auto">
                    <ShoppingBag className="h-7 w-7" />
                  </div>
                  <div className="space-y-1">
                    <h3 className="font-bold text-base text-foreground">No orders placed yet</h3>
                    <p className="text-xs text-muted-foreground max-w-sm mx-auto">
                      Orders placed while signed in to this account will appear here with live status and printable receipts.
                    </p>
                  </div>
                  <Link href="/shop" className="inline-block">
                    <Button className="bg-primary hover:bg-primary/95 text-primary-foreground rounded-xl font-bold text-xs px-5">
                      Explore Organic Collection
                    </Button>
                  </Link>
                </div>
              )}

              {!isLoadingOrders && !effectiveOrdersError && effectiveOrders.length > 0 && (
                <div className="space-y-4">
                  {effectiveOrders.map((order) => (
                    <div
                      key={order.id}
                      className="border border-border rounded-2xl overflow-hidden hover:border-primary/20 transition-all"
                    >
                      {/* Order Meta Header */}
                      <div className="bg-muted/30 p-4 border-b border-border flex flex-wrap justify-between items-center gap-3 text-xs">
                        <div className="flex flex-wrap gap-x-5 gap-y-2 min-w-0">
                          <div className="space-y-0.5">
                            <span className="text-muted-foreground uppercase font-black tracking-wider">
                              Date Placed
                            </span>
                            <p className="font-bold flex items-center gap-1">
                              <Calendar className="h-3.5 w-3.5 shrink-0" />
                              {formatOrderDateOnly(order.createdAt)}
                            </p>
                          </div>
                          <div className="space-y-0.5 min-w-0">
                            <span className="text-muted-foreground uppercase font-black tracking-wider">
                              Order Number
                            </span>
                            <p className="font-mono font-bold text-primary break-all">
                              {order.orderNumber}
                            </p>
                          </div>
                          <div className="space-y-0.5">
                            <span className="text-muted-foreground uppercase font-black tracking-wider">
                              Payment
                            </span>
                            <p className="font-bold uppercase">
                              {order.paymentMethod} •{' '}
                              <span
                                className={
                                  order.paymentStatus === 'paid'
                                    ? 'text-emerald-600 dark:text-emerald-400'
                                    : 'text-amber-600 dark:text-amber-400'
                                }
                              >
                                {order.paymentStatus}
                              </span>
                            </p>
                          </div>
                        </div>

                        <span
                          className={`inline-flex items-center px-3 py-1 rounded-full font-bold border text-xs ${getOrderStatusBadgeClasses(
                            order.status
                          )}`}
                        >
                          {order.status}
                        </span>
                      </div>

                      {/* Order Items & Breakdown */}
                      <div className="p-4 space-y-3">
                        <div className="space-y-2">
                          {order.items.map((item) => (
                            <div
                              key={item.id}
                              className="flex flex-wrap justify-between items-start gap-2 text-sm"
                            >
                              <div className="min-w-0 flex-1">
                                <span className="font-semibold break-words">
                                  {item.productName}
                                </span>{' '}
                                <span className="text-muted-foreground text-xs font-mono">
                                  {item.weight ? `(${item.weight}) ` : ''}× {item.quantity}
                                </span>
                              </div>
                              <span className="font-bold font-mono shrink-0">
                                ₹{(item.productPrice * item.quantity).toFixed(2)}
                              </span>
                            </div>
                          ))}
                        </div>

                        <div className="pt-3 border-t border-border space-y-1.5 text-xs">
                          <div className="flex justify-between text-muted-foreground">
                            <span>Subtotal</span>
                            <span className="font-mono font-semibold text-foreground">
                              ₹{order.subtotal.toFixed(2)}
                            </span>
                          </div>
                          <div className="flex justify-between text-muted-foreground">
                            <span>Shipping</span>
                            <span className="font-mono font-semibold text-foreground">
                              {order.shippingCost === 0
                                ? 'FREE'
                                : `₹${order.shippingCost.toFixed(2)}`}
                            </span>
                          </div>
                          {order.discountAmount > 0 && (
                            <div className="flex justify-between text-emerald-600 dark:text-emerald-400">
                              <span>
                                Discount{order.couponCode ? ` (${order.couponCode})` : ''}
                              </span>
                              <span className="font-mono font-semibold">
                                -₹{order.discountAmount.toFixed(2)}
                              </span>
                            </div>
                          )}
                          <div className="flex justify-between items-center pt-1.5 text-sm font-bold">
                            <span>Order Total</span>
                            <span className="text-primary text-base font-mono">
                              ₹{order.totalAmount.toFixed(2)}
                            </span>
                          </div>
                        </div>

                        {/* Order Actions */}
                        <div className="pt-3 border-t border-border flex flex-wrap gap-2">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => handleOpenOrderDetail(order.orderNumber)}
                            className="rounded-xl text-xs font-bold gap-1.5"
                          >
                            <Eye className="h-3.5 w-3.5" />
                            View Details
                          </Button>
                          <Link
                            href={`/order-confirmation?orderNumber=${encodeURIComponent(
                              order.orderNumber
                            )}`}
                          >
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="rounded-xl text-xs font-bold gap-1.5"
                            >
                              <Receipt className="h-3.5 w-3.5" />
                              View Receipt
                            </Button>
                          </Link>
                          <Link
                            href={`/track-order?orderNumber=${encodeURIComponent(
                              order.orderNumber
                            )}`}
                          >
                            <Button
                              type="button"
                              size="sm"
                              className="rounded-xl text-xs font-bold gap-1.5 bg-primary text-primary-foreground hover:bg-primary/95"
                            >
                              <Truck className="h-3.5 w-3.5" />
                              Track Order
                            </Button>
                          </Link>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Pagination Controls */}
              {!isLoadingOrders &&
                effectivePagination &&
                effectivePagination.totalPages > 1 && (
                  <div className="pt-2 flex flex-wrap items-center justify-between gap-3 border-t border-border text-xs">
                    <span className="text-muted-foreground font-semibold">
                      Page {effectivePagination.page} of {effectivePagination.totalPages}
                    </span>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={!effectivePagination.hasPreviousPage}
                        onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                        className="rounded-xl font-bold gap-1"
                      >
                        <ChevronLeft className="h-3.5 w-3.5" />
                        Previous
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={!effectivePagination.hasNextPage}
                        onClick={() => setCurrentPage((p) => p + 1)}
                        className="rounded-xl font-bold gap-1"
                      >
                        Next
                        <ChevronRight className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                )}
            </div>
          )}

          {activeTab === 'wishlist' && (
            <div className="space-y-6">
              <h2 className="text-xl font-bold border-b border-border pb-3 flex items-center gap-2">
                <Heart className="h-5 w-5 text-primary shrink-0" />
                Your Wishlist
              </h2>

              <div className="text-center py-12 px-4 border border-dashed border-border rounded-2xl space-y-4">
                <div className="w-14 h-14 bg-primary/10 text-primary rounded-full flex items-center justify-center mx-auto">
                  <Heart className="h-7 w-7" />
                </div>
                <div className="space-y-1">
                  <h3 className="font-bold text-base text-foreground">Wishlist Coming Soon</h3>
                  <p className="text-xs text-muted-foreground max-w-md mx-auto">
                    Saved wishlists are not yet enabled for customer accounts. Browse our live catalog directly to add items to your cart.
                  </p>
                </div>
                <Link href="/shop" className="inline-block">
                  <Button className="bg-primary hover:bg-primary/95 text-primary-foreground rounded-xl font-bold text-xs px-5">
                    Browse Products
                  </Button>
                </Link>
              </div>
            </div>
          )}

          {activeTab === 'addresses' && (
            <div className="space-y-6">
              <div className="border-b border-border pb-3 space-y-1">
                <h2 className="text-xl font-bold flex items-center gap-2">
                  <MapPin className="h-5 w-5 text-primary shrink-0" />
                  Recent Delivery Addresses
                </h2>
                <p className="text-xs text-muted-foreground">
                  Read-only delivery addresses derived from your recent account orders.
                </p>
              </div>

              <div className="p-3.5 rounded-xl bg-muted/30 border border-border flex items-start gap-2 text-xs text-muted-foreground">
                <Info className="h-4 w-4 text-primary shrink-0 mt-0.5" />
                <span>
                  These are previous delivery destinations used on this account and cannot be edited here. You can enter any shipping address at checkout.
                </span>
              </div>

              {isLoadingAddresses && (
                <div className="flex items-center gap-2 text-sm text-muted-foreground py-6">
                  <Loader2 className="h-4 w-4 animate-spin text-primary" />
                  <span>Loading recent delivery addresses...</span>
                </div>
              )}

              {!isLoadingAddresses && addressesError && (
                <div className="p-4 bg-destructive/10 border border-destructive/20 rounded-2xl space-y-3 text-xs">
                  <div className="flex items-center gap-2 text-destructive font-semibold">
                    <AlertCircle className="h-4 w-4 shrink-0" />
                    <span>{addressesError}</span>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => setAddressesReloadNonce((n) => n + 1)}
                    className="rounded-xl font-bold gap-1.5"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    Retry
                  </Button>
                </div>
              )}

              {!isLoadingAddresses && !addressesError && recentDeliveryAddresses.length === 0 && (
                <div className="text-center py-10 px-4 border border-dashed border-border rounded-2xl space-y-2">
                  <p className="font-bold text-sm text-foreground">
                    No previous delivery addresses found
                  </p>
                  <p className="text-xs text-muted-foreground max-w-md mx-auto">
                    Once you place an order while signed in, your delivery addresses will appear here automatically.
                  </p>
                </div>
              )}

              {!isLoadingAddresses && recentDeliveryAddresses.length > 0 && (
                <div className="grid grid-cols-1 gap-4">
                  {recentDeliveryAddresses.map((addr) => (
                    <div
                      key={addr.key}
                      className="p-5 border border-border rounded-2xl space-y-2 shadow-sm"
                    >
                      <div className="flex flex-wrap justify-between items-center gap-2">
                        <span className="px-2.5 py-0.5 bg-primary/10 text-primary text-[10px] font-black uppercase tracking-wider rounded-full border border-primary/10">
                          Previous Delivery
                        </span>
                        <span className="text-[11px] font-mono text-muted-foreground break-all">
                          Order {addr.lastOrderNumber}
                        </span>
                      </div>
                      <div className="space-y-0.5 text-sm">
                        <p className="font-bold break-words">{addr.recipientName}</p>
                        <p className="text-muted-foreground font-mono text-xs">{addr.phone}</p>
                        <p className="text-muted-foreground leading-relaxed mt-1 break-words">
                          {addr.address}, {addr.city}, {addr.state} - {addr.zipCode}
                        </p>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {activeTab === 'profile' && (
            <ProfileSettingsForm
              key={sessionKey ?? user.id}
              user={user}
              isUpdatingProfile={isUpdatingProfile}
              onSaveProfile={updateProfile}
              onSuccessToast={(message) =>
                toast({ title: 'Profile Updated', description: message })
              }
              onErrorToast={(message) =>
                toast({
                  title: 'Profile Update Error',
                  description: message,
                  variant: 'destructive',
                })
              }
            />
          )}
        </div>
      </div>

      {/* Order Detail Modal */}
      {selectedOrderNumber && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="order-detail-modal-title"
          className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div className="bg-card border border-border rounded-3xl w-full max-w-xl max-h-[85vh] overflow-y-auto shadow-xl p-5 sm:p-6 space-y-5">
            <div className="flex items-start justify-between gap-3 border-b border-border pb-4">
              <div className="min-w-0">
                <span className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                  Order Details
                </span>
                <h3
                  id="order-detail-modal-title"
                  className="text-lg font-black font-mono text-primary break-all"
                >
                  {selectedOrderNumber}
                </h3>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={() => {
                  setSelectedOrderModal(null);
                  setDetailError(null);
                }}
                aria-label="Close order details"
                className="rounded-xl shrink-0"
              >
                <X className="h-4 w-4" />
              </Button>
            </div>

            {isLoadingDetail && (
              <div className="py-10 flex flex-col items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="h-6 w-6 animate-spin text-primary" />
                <span>Loading order details...</span>
              </div>
            )}

            {!isLoadingDetail && detailError && (
              <div className="p-4 bg-destructive/10 border border-destructive/20 rounded-2xl text-xs text-destructive space-y-3">
                <p className="font-semibold">{detailError}</p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => handleOpenOrderDetail(selectedOrderNumber)}
                  className="rounded-xl font-bold gap-1.5"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Retry
                </Button>
              </div>
            )}

            {!isLoadingDetail && !detailError && selectedDetail && (
              <div className="space-y-5 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="text-muted-foreground">
                    Placed {formatOrderDateTime(selectedDetail.createdAt)}
                  </span>
                  <span
                    className={`inline-flex items-center px-3 py-1 rounded-full font-bold border ${getOrderStatusBadgeClasses(
                      selectedDetail.status
                    )}`}
                  >
                    {selectedDetail.status}
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 bg-muted/20 border border-border rounded-2xl p-4 text-xs">
                  <div className="space-y-1 min-w-0">
                    <span className="font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1">
                      <MapPin className="h-3.5 w-3.5 text-primary" /> Delivery Address
                    </span>
                    <p className="font-bold text-foreground break-words">
                      {selectedDetail.customerName}
                    </p>
                    <p className="font-mono text-muted-foreground">{selectedDetail.customerPhone}</p>
                    <p className="text-muted-foreground leading-relaxed break-words">
                      {selectedDetail.shippingAddress}, {selectedDetail.shippingCity},{' '}
                      {selectedDetail.shippingState} - {selectedDetail.shippingZipCode}
                    </p>
                  </div>

                  <div className="space-y-1">
                    <span className="font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-1">
                      <CreditCard className="h-3.5 w-3.5 text-primary" /> Payment
                    </span>
                    <p className="font-bold uppercase text-foreground">
                      {selectedDetail.paymentMethod}
                    </p>
                    <p className="text-muted-foreground">
                      Payment Status:{' '}
                      <strong className="uppercase text-foreground">
                        {selectedDetail.paymentStatus}
                      </strong>
                    </p>
                  </div>
                </div>

                <div className="space-y-2">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                    Items ({selectedDetail.itemCount})
                  </h4>
                  <div className="divide-y divide-border/60 border border-border rounded-2xl overflow-hidden">
                    {selectedDetail.items.map((item) => (
                      <div
                        key={item.id}
                        className="p-3.5 flex flex-wrap justify-between items-center gap-2 text-xs sm:text-sm"
                      >
                        <div className="min-w-0 flex-1">
                          <p className="font-bold break-words">{item.productName}</p>
                          <p className="text-xs text-muted-foreground font-mono">
                            {item.weight ? `${item.weight} • ` : ''}Qty {item.quantity} × ₹
                            {item.productPrice.toFixed(2)}
                          </p>
                        </div>
                        <span className="font-bold font-mono">
                          ₹{(item.productPrice * item.quantity).toFixed(2)}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="border-t border-border pt-3 space-y-1.5 text-xs">
                  <div className="flex justify-between text-muted-foreground">
                    <span>Subtotal</span>
                    <span className="font-mono font-semibold text-foreground">
                      ₹{selectedDetail.subtotal.toFixed(2)}
                    </span>
                  </div>
                  <div className="flex justify-between text-muted-foreground">
                    <span>Shipping</span>
                    <span className="font-mono font-semibold text-foreground">
                      {selectedDetail.shippingCost === 0
                        ? 'FREE'
                        : `₹${selectedDetail.shippingCost.toFixed(2)}`}
                    </span>
                  </div>
                  {selectedDetail.discountAmount > 0 && (
                    <div className="flex justify-between text-emerald-600 dark:text-emerald-400">
                      <span>
                        Discount
                        {selectedDetail.couponCode ? ` (${selectedDetail.couponCode})` : ''}
                      </span>
                      <span className="font-mono font-semibold">
                        -₹{selectedDetail.discountAmount.toFixed(2)}
                      </span>
                    </div>
                  )}
                  <div className="flex justify-between font-black text-sm pt-2 border-t border-border">
                    <span>Total</span>
                    <span className="text-primary font-mono">
                      ₹{selectedDetail.totalAmount.toFixed(2)}
                    </span>
                  </div>
                </div>

                <div className="flex flex-wrap justify-end gap-2 pt-2">
                  <Link
                    href={`/order-confirmation?orderNumber=${encodeURIComponent(
                      selectedDetail.orderNumber
                    )}`}
                  >
                    <Button variant="outline" size="sm" className="rounded-xl text-xs font-bold">
                      View Receipt
                    </Button>
                  </Link>
                  <Link
                    href={`/track-order?orderNumber=${encodeURIComponent(
                      selectedDetail.orderNumber
                    )}`}
                  >
                    <Button
                      size="sm"
                      className="rounded-xl text-xs font-bold bg-primary text-primary-foreground"
                    >
                      Track Order
                    </Button>
                  </Link>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      <AuthModal isOpen={isAuthOpen} onClose={() => setIsAuthOpen(false)} />
    </div>
  );
}
