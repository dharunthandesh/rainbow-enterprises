import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { CustomerOrderDetail } from '@/lib/account/orders';
import {
  deriveRecentDeliveryAddresses,
  extractTrackingViewFromReceipt,
  formatOrderDateOnly,
  formatOrderDateTime,
  getOrderStatusBadgeClasses,
} from '@/lib/account/client';
import { executeValidatedProfileUpdate } from '@/lib/account/profile';
import { handleOrderConfirmationGet, type OrderReceiptDetail } from '@/lib/checkout/orders';
import { useAuth } from '@/store/useAuth';

test('extractTrackingViewFromReceipt extracts lifecycle status and strips guest PII/address/notes', () => {
  const receipt: OrderReceiptDetail = {
    id: 'ord-uuid-1',
    orderNumber: 'RWB-20261215-TEST001',
    status: 'Packed',
    paymentMethod: 'cod',
    paymentStatus: 'pending',
    subtotal: 500,
    shippingCost: 0,
    discountAmount: 50,
    couponCode: 'WELCOME50',
    totalAmount: 450,
    createdAt: '2026-12-15T09:30:00.000Z',
    customerName: 'Guest Secret Name',
    customerEmail: 'guest@example.com',
    shippingAddress: '123 Private Lane',
    shippingCity: 'Chennai',
    shippingState: 'Tamil Nadu',
    shippingZipCode: '600001',
    notes: 'INTERNAL_STAFF_NOTE',
    items: [
      {
        id: 'item-1',
        productId: 'prod-1',
        productName: 'Gingelly Oil',
        productPrice: 500,
        quantity: 1,
        weight: '500ml',
      },
    ],
  };

  const view = extractTrackingViewFromReceipt(receipt);
  assert.equal(view.orderNumber, 'RWB-20261215-TEST001');
  assert.equal(view.status, 'Packed');
  assert.equal(view.isCancelled, false);
  assert.equal(view.currentStepIndex, 2);
  assert.equal(view.hasLiveUpdatedTimestamp, false);
  assert.equal(view.itemCount, 1);
  assert.equal(view.totalAmount, 450);

  const serialized = JSON.stringify(view);
  for (const forbidden of [
    'Guest Secret Name',
    'guest@example.com',
    '123 Private Lane',
    'Chennai',
    'Tamil Nadu',
    '600001',
    'INTERNAL_STAFF_NOTE',
    'customerName',
    'customerEmail',
    'shippingAddress',
    'shippingCity',
    'shippingZipCode',
  ]) {
    assert.equal(serialized.includes(forbidden), false, `Receipt tracking leaked: ${forbidden}`);
  }
});

test('extractTrackingViewFromReceipt handles Cancelled orders distinctly from delivery steps', () => {
  const cancelledReceipt: OrderReceiptDetail = {
    id: 'ord-uuid-2',
    orderNumber: 'RWB-20261215-CANC001',
    status: 'Cancelled',
    paymentMethod: 'cod',
    paymentStatus: 'pending',
    subtotal: 250,
    shippingCost: 50,
    discountAmount: 0,
    couponCode: null,
    totalAmount: 300,
    createdAt: '2026-12-15T10:00:00.000Z',
    items: [],
  };

  const view = extractTrackingViewFromReceipt(cancelledReceipt);
  assert.equal(view.status, 'Cancelled');
  assert.equal(view.isCancelled, true);
  assert.equal(view.currentStepIndex, -1);
});

test('handleOrderConfirmationGet rejects missing or expired guest receipt cookies with 401', async () => {
  let queriedDb = false;
  const stubAdmin = {
    from() {
      queriedDb = true;
      throw new Error('Orders query must not run when receipt cookies are missing');
    },
  } as unknown as Parameters<typeof handleOrderConfirmationGet>[0]['getAdminClient'] extends () => infer R
    ? R
    : never;

  const res = await handleOrderConfirmationGet({
    getAdminClient: () => stubAdmin,
    getCallerSession: async () => ({ userId: null, isAdmin: false }),
    orderNumber: 'RWB-20261215-F711FD28',
    rawConfirmCookie: null,
    rawGuestCookie: null,
  });

  assert.equal(res.status, 401);
  assert.equal(queriedDb, false);
});

test('deriveRecentDeliveryAddresses deduplicates addresses cleanly and sorts newest first', () => {
  const baseOrder: CustomerOrderDetail = {
    id: '1',
    orderNumber: 'RWB-1',
    status: 'Delivered',
    isCancelled: false,
    paymentMethod: 'cod',
    paymentStatus: 'paid',
    subtotal: 500,
    shippingCost: 0,
    discountAmount: 0,
    couponCode: null,
    totalAmount: 500,
    itemCount: 1,
    items: [],
    createdAt: '2026-12-10T10:00:00.000Z',
    updatedAt: '2026-12-10T12:00:00.000Z',
    customerName: 'Ananya Sharma',
    customerPhone: '9876543210',
    shippingAddress: '14  Lotus Enclave, Indiranagar',
    shippingCity: 'Bengaluru',
    shippingState: 'Karnataka',
    shippingZipCode: '560038',
  };

  const duplicateLaterOrder: CustomerOrderDetail = {
    ...baseOrder,
    id: '2',
    orderNumber: 'RWB-2',
    createdAt: '2026-12-15T10:00:00.000Z',
    shippingAddress: '14 Lotus Enclave, Indiranagar',
  };

  const secondDistinctAddress: CustomerOrderDetail = {
    ...baseOrder,
    id: '3',
    orderNumber: 'RWB-3',
    createdAt: '2026-12-12T10:00:00.000Z',
    shippingAddress: '88 Lake View Road, West Mambalam',
    shippingCity: 'Chennai',
    shippingState: 'Tamil Nadu',
    shippingZipCode: '600033',
  };

  const derived = deriveRecentDeliveryAddresses([
    baseOrder,
    secondDistinctAddress,
    duplicateLaterOrder,
  ]);

  assert.equal(derived.length, 2);
  assert.equal(derived[0].lastOrderNumber, 'RWB-2');
  assert.equal(derived[1].lastOrderNumber, 'RWB-3');
});

test('executeValidatedProfileUpdate rejects invalid inputs, forbidden fields, unauthenticated users, and DB errors', async () => {
  await assert.rejects(
    () =>
      executeValidatedProfileUpdate(
        { name: 'Valid Name', phone: '9876543210' },
        {
          userId: null,
          persistProfileRow: async () => ({ ok: true }),
        }
      ),
    /Authentication required/
  );

  // Attempting to pass email/is_admin/role must fail even if invoked directly by any caller
  await assert.rejects(
    () =>
      executeValidatedProfileUpdate(
        { name: 'Valid Name', phone: '9876543210', is_admin: true },
        {
          userId: 'user-1',
          persistProfileRow: async () => ({ ok: true }),
        }
      ),
    /cannot be modified/
  );

  await assert.rejects(
    () =>
      executeValidatedProfileUpdate(
        { name: 'Valid Name', phone: '5123456789' },
        {
          userId: 'user-1',
          persistProfileRow: async () => ({ ok: true }),
        }
      ),
    /Indian mobile/
  );

  await assert.rejects(
    () =>
      executeValidatedProfileUpdate(
        { name: 'Valid Name', phone: '+91 98765-43210' },
        {
          userId: 'user-1',
          persistProfileRow: async () => ({ ok: false, error: 'Database permission denied' }),
        }
      ),
    /Database permission denied/
  );

  const normalized = await executeValidatedProfileUpdate(
    { name: '  Priya   Menon ', phone: '+91 98765-43210' },
    {
      userId: 'user-1',
      persistProfileRow: async (_uid, data) => {
        assert.deepEqual(data, { name: 'Priya Menon', phone: '9876543210' });
        return { ok: true };
      },
      syncAuthMetadata: async (data) => {
        assert.deepEqual(data, { name: 'Priya Menon', phone: '9876543210' });
        return { ok: true };
      },
    }
  );
  assert.deepEqual(normalized, { name: 'Priya Menon', phone: '9876543210' });
});

test('useAuth.updateProfile blocks concurrent duplicate submits and invalid input bypasses', async () => {
  const prevState = useAuth.getState();

  try {
    useAuth.setState({
      user: {
        id: 'user-test-1',
        name: 'Test Customer',
        email: 'test@example.com',
        phone: '9876543210',
      },
      isUpdatingProfile: true,
    });

    await assert.rejects(
      () =>
        useAuth.getState().updateProfile({
          name: 'Another Name',
          phone: '9876543210',
        }),
      /already in progress/
    );

    useAuth.setState({ isUpdatingProfile: false });

    await assert.rejects(
      () =>
        useAuth.getState().updateProfile({
          name: 'Valid Name',
          phone: 'invalid-phone',
        }),
      /Indian mobile/
    );
  } finally {
    useAuth.setState({
      user: prevState.user,
      isLoading: prevState.isLoading,
      isUpdatingProfile: prevState.isUpdatingProfile,
    });
  }
});

test('date formatting and status badges return expected values without throwing', () => {
  assert.equal(formatOrderDateOnly('invalid-date'), 'Not available');
  assert.equal(formatOrderDateTime(null), 'Not available');
  assert.match(getOrderStatusBadgeClasses('Cancelled'), /destructive/);
  assert.match(getOrderStatusBadgeClasses('Delivered'), /emerald/);
});

test('dashboard, track-order, and order-confirmation sources contain zero mock data or fabricated tracking info', () => {
  const dashboardSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/app/dashboard/page.tsx'),
    'utf8'
  );
  const trackOrderSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/app/track-order/page.tsx'),
    'utf8'
  );
  const confirmSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/app/order-confirmation/page.tsx'),
    'utf8'
  );

  for (const banned of ['mockOrders', 'mockProducts', 'Amit Sharma', 'Add Address']) {
    assert.equal(
      dashboardSrc.includes(banned),
      false,
      `Dashboard must not contain mock reference: ${banned}`
    );
  }

  for (const banned of [
    'rainbow-admin-orders',
    'ST Courier',
    'awbNumber',
    'estimatedDelivery',
    '10-digit mobile number',
  ]) {
    assert.equal(
      trackOrderSrc.includes(banned),
      false,
      `Track order page must not contain simulated/fake reference: ${banned}`
    );
  }

  assert.equal(
    confirmSrc.includes('/track-order?orderNumber=${encodeURIComponent(order.orderNumber)}'),
    true,
    'Order confirmation must link Track Shipment with encoded orderNumber'
  );
  assert.equal(
    dashboardSrc.includes('skipCacheUpdate'),
    true,
    'Dashboard batch address hydration must commit cache in one batch to prevent effect cancellation'
  );
});

test('useAuth.logout clears user and resets in-flight profile update lock', async () => {
  const prevState = useAuth.getState();

  try {
    useAuth.setState({
      user: {
        id: 'user-race-1',
        name: 'Race User',
        email: 'race@example.com',
        phone: '9876543210',
      },
      isUpdatingProfile: true,
    });

    await useAuth.getState().logout();
    assert.equal(useAuth.getState().user, null);
    assert.equal(useAuth.getState().isUpdatingProfile, false);
  } finally {
    useAuth.setState({
      user: prevState.user,
      isLoading: prevState.isLoading,
      isUpdatingProfile: prevState.isUpdatingProfile,
    });
  }
});
