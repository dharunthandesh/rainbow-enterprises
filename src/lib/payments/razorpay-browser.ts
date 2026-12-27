export const RAZORPAY_CHECKOUT_SCRIPT_URL = 'https://checkout.razorpay.com/v1/checkout.js';

export interface RazorpayModalOrderPayload {
  keyId: string;
  orderId: string;
  amountPaise: number;
  currency: string;
  receipt: string;
  reservationExpiresAt?: string | null;
}

export interface RazorpaySuccessCallbackPayload {
  razorpay_payment_id: string;
  razorpay_order_id: string;
  razorpay_signature: string;
}

export interface RazorpayFailureCallbackPayload {
  error?: {
    code?: string;
    description?: string;
    source?: string;
    step?: string;
    reason?: string;
    metadata?: {
      order_id?: string;
      payment_id?: string;
    };
  };
}

export interface RazorpayCheckoutOptions {
  key: string;
  amount: number;
  currency: string;
  name: string;
  description: string;
  order_id: string;
  prefill?: {
    name?: string;
    email?: string;
    contact?: string;
  };
  notes?: Record<string, string>;
  theme?: {
    color?: string;
  };
  retry?: {
    enabled?: boolean;
  };
  handler: (response: RazorpaySuccessCallbackPayload) => void;
  modal?: {
    ondismiss?: () => void;
    escape?: boolean;
    confirm_close?: boolean;
  };
}

export interface RazorpayCheckoutInstance {
  open(): void;
  close?: () => void;
  on?(event: 'payment.failed', callback: (response: RazorpayFailureCallbackPayload) => void): void;
}

export type RazorpayConstructor = new (options: RazorpayCheckoutOptions) => RazorpayCheckoutInstance;

declare global {
  interface Window {
    Razorpay?: RazorpayConstructor;
  }
}

let pendingSdkLoadPromise: Promise<RazorpayConstructor> | null = null;

/**
 * Dynamically loads the official Razorpay Standard Checkout SDK once per session.
 * Never provides a fake or demo gateway implementation if the SDK cannot load.
 */
export function loadRazorpayCheckoutScript(timeoutMs = 15_000): Promise<RazorpayConstructor> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.reject(new Error('Razorpay Checkout SDK requires a browser environment.'));
  }

  if (typeof window.Razorpay === 'function') {
    return Promise.resolve(window.Razorpay);
  }

  if (pendingSdkLoadPromise) {
    return pendingSdkLoadPromise;
  }

  pendingSdkLoadPromise = new Promise<RazorpayConstructor>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(
      `script[src="${RAZORPAY_CHECKOUT_SCRIPT_URL}"]`
    );

    const script = existing ?? document.createElement('script');
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      script.removeEventListener('load', onLoad);
      script.removeEventListener('error', onError);
    };

    const fail = (message: string, removeTag: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      pendingSdkLoadPromise = null;
      if (removeTag && script.parentNode) {
        script.parentNode.removeChild(script);
      }
      reject(new Error(message));
    };

    const onLoad = () => {
      if (settled) return;
      if (typeof window.Razorpay === 'function') {
        settled = true;
        cleanup();
        resolve(window.Razorpay);
      } else {
        fail('Razorpay Checkout SDK loaded without exposing window.Razorpay.', true);
      }
    };

    const onError = () => {
      fail('Unable to load Razorpay Checkout SDK. Check your internet connection and retry.', true);
    };

    const timer = setTimeout(() => {
      fail('Timed out waiting for Razorpay Checkout SDK to load.', true);
    }, timeoutMs);

    script.addEventListener('load', onLoad);
    script.addEventListener('error', onError);

    if (!existing) {
      script.src = RAZORPAY_CHECKOUT_SCRIPT_URL;
      script.async = true;
      document.body.appendChild(script);
    }
  });

  return pendingSdkLoadPromise;
}

export function resetRazorpaySdkLoaderForTests(): void {
  pendingSdkLoadPromise = null;
}

export interface OpenRazorpayCheckoutParams {
  razorpayOrder: RazorpayModalOrderPayload;
  customer: {
    fullName: string;
    email: string;
    phone: string;
  };
  onPaymentSuccess: (payload: RazorpaySuccessCallbackPayload) => void | Promise<void>;
  onPaymentFailed: (payload: RazorpayFailureCallbackPayload) => void;
  onModalDismiss: () => void;
}

export async function openRazorpayStandardCheckout(
  params: OpenRazorpayCheckoutParams
): Promise<RazorpayCheckoutInstance> {
  const RazorpayCtor = await loadRazorpayCheckoutScript();
  const instance = new RazorpayCtor({
    key: params.razorpayOrder.keyId,
    amount: params.razorpayOrder.amountPaise,
    currency: params.razorpayOrder.currency || 'INR',
    name: 'Rainbow Enterprises',
    description: `Order ${params.razorpayOrder.receipt}`,
    order_id: params.razorpayOrder.orderId,
    prefill: {
      name: params.customer.fullName,
      email: params.customer.email,
      contact: params.customer.phone,
    },
    notes: {
      receipt: params.razorpayOrder.receipt,
    },
    theme: {
      color: '#1e3b26',
    },
    modal: {
      escape: true,
      confirm_close: true,
      ondismiss: params.onModalDismiss,
    },
    handler: (response) => {
      void params.onPaymentSuccess(response);
    },
  });

  if (typeof instance.on === 'function') {
    instance.on('payment.failed', (failure) => {
      params.onPaymentFailed(failure);
    });
  }

  instance.open();
  return instance;
}
