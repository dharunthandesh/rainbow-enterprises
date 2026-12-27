import type {
  CustomerOrderDetail,
  CustomerOrderStatus,
  OrderTrackingView,
} from '@/lib/account/orders';
import type { OrderReceiptDetail } from '@/lib/checkout/orders';

export const MAX_RECENT_ADDRESS_FETCH_ORDERS = 5;

const LIFECYCLE_STEPS = ['New', 'Accepted', 'Packed', 'Shipped', 'Delivered'] as const;

export interface RecentDeliveryAddress {
  key: string;
  recipientName: string;
  phone: string;
  address: string;
  city: string;
  state: string;
  zipCode: string;
  lastOrderNumber: string;
  lastUsedAt: string;
}

export interface SafeGuestReceiptTrackingView extends OrderTrackingView {
  hasLiveUpdatedTimestamp: boolean;
}

/**
 * Formats an ISO timestamp for Indian storefront display without fabricating dates.
 */
export function formatOrderDateTime(isoString: string | null | undefined): string {
  if (!isoString) return 'Not available';
  const parsed = new Date(isoString);
  if (Number.isNaN(parsed.getTime())) return 'Not available';

  return parsed.toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatOrderDateOnly(isoString: string | null | undefined): string {
  if (!isoString) return 'Not available';
  const parsed = new Date(isoString);
  if (Number.isNaN(parsed.getTime())) return 'Not available';

  return parsed.toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

/**
 * Returns consistent Tailwind badge classes for order fulfillment statuses.
 */
export function getOrderStatusBadgeClasses(status: CustomerOrderStatus): string {
  switch (status) {
    case 'Delivered':
      return 'bg-emerald-600/10 text-emerald-700 dark:text-emerald-400 border-emerald-600/20';
    case 'Shipped':
      return 'bg-blue-600/10 text-blue-700 dark:text-blue-400 border-blue-600/20';
    case 'Packed':
    case 'Accepted':
      return 'bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/20';
    case 'Cancelled':
      return 'bg-destructive/10 text-destructive border-destructive/20';
    case 'New':
    default:
      return 'bg-primary/10 text-primary border-primary/20';
  }
}

/**
 * Extracts strictly privacy-minimized tracking fields from an authorized receipt payload
 * returned by GET /api/checkout/order-confirmation.
 * Explicitly omits guest street address, city, ZIP, phone number, email, name, and notes.
 */
export function extractTrackingViewFromReceipt(
  receipt: OrderReceiptDetail
): SafeGuestReceiptTrackingView {
  const normalizedStatus: CustomerOrderStatus =
    receipt.status === 'Cancelled'
      ? 'Cancelled'
      : LIFECYCLE_STEPS.find((step) => step === receipt.status) ?? 'New';

  const currentStepIndex =
    normalizedStatus === 'Cancelled' ? -1 : LIFECYCLE_STEPS.indexOf(normalizedStatus);

  const items = Array.isArray(receipt.items)
    ? receipt.items.map((item) => ({
        productName: String(item.productName || 'Product'),
        productPrice: Number(item.productPrice || 0),
        quantity: Math.max(0, Math.trunc(Number(item.quantity || 0))),
        weight: item.weight ? String(item.weight) : null,
      }))
    : [];

  const itemCount = items.reduce((sum, item) => sum + item.quantity, 0);

  return {
    orderNumber: String(receipt.orderNumber),
    status: normalizedStatus,
    isCancelled: normalizedStatus === 'Cancelled',
    lifecycleSteps: LIFECYCLE_STEPS,
    currentStepIndex,
    paymentMethod: String(receipt.paymentMethod || ''),
    paymentStatus: String(receipt.paymentStatus || ''),
    subtotal: Number(receipt.subtotal || 0),
    shippingCost: Number(receipt.shippingCost || 0),
    discountAmount: Number(receipt.discountAmount || 0),
    couponCode: receipt.couponCode ? String(receipt.couponCode) : null,
    totalAmount: Number(receipt.totalAmount || 0),
    itemCount,
    items,
    createdAt: String(receipt.createdAt),
    updatedAt: String(receipt.createdAt),
    hasLiveUpdatedTimestamp: false,
  };
}

/**
 * Derives deduplicated previous delivery addresses strictly from the signed-in user's
 * loaded order details (sorted newest first).
 */
export function deriveRecentDeliveryAddresses(
  orderDetails: CustomerOrderDetail[]
): RecentDeliveryAddress[] {
  const sorted = [...orderDetails].sort((a, b) =>
    String(b.createdAt).localeCompare(String(a.createdAt))
  );

  const seen = new Set<string>();
  const addresses: RecentDeliveryAddress[] = [];

  for (const order of sorted) {
    const recipientName = order.customerName.trim();
    const phone = order.customerPhone.trim();
    const address = order.shippingAddress.trim();
    const city = order.shippingCity.trim();
    const state = order.shippingState.trim();
    const zipCode = order.shippingZipCode.trim();

    if (!address || !city || !zipCode) {
      continue;
    }

    const dedupeKey = [
      recipientName.toLowerCase(),
      phone.toLowerCase(),
      address.replace(/\s+/g, ' ').toLowerCase(),
      city.toLowerCase(),
      state.toLowerCase(),
      zipCode.toLowerCase(),
    ].join('|');

    if (seen.has(dedupeKey)) {
      continue;
    }

    seen.add(dedupeKey);
    addresses.push({
      key: dedupeKey,
      recipientName,
      phone,
      address,
      city,
      state,
      zipCode,
      lastOrderNumber: order.orderNumber,
      lastUsedAt: order.createdAt,
    });
  }

  return addresses;
}
