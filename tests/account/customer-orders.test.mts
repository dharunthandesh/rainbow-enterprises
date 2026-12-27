import test from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  FULFILLMENT_LIFECYCLE_STEPS,
  handleCustomerOrderDetailGet,
  handleCustomerOrdersGet,
  handleOrderTrackPost,
  type CustomerOrderStatus,
  type DistributedRateLimiter,
} from '@/lib/account/orders';
import {
  normalizeIndianMobile,
  validateCustomerName,
  validateProfileUpdatePayload,
} from '@/lib/account/profile';

interface MockOrderRow {
  id: string;
  user_id: string | null;
  order_number: string;
  customer_name: string;
  customer_email: string;
  customer_phone: string;
  shipping_address: string;
  shipping_city: string;
  shipping_state: string;
  shipping_zip_code: string;
  payment_method: string;
  payment_status: string;
  status: CustomerOrderStatus;
  subtotal: number;
  shipping_cost: number;
  discount_amount: number;
  coupon_code: string | null;
  total_amount: number;
  notes: string | null;
  razorpay_signature?: string | null;
  gateway_response?: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
}

interface MockOrderItemRow {
  id: string;
  order_id: string;
  product_id: string | null;
  product_name: string;
  product_price: number;
  quantity: number;
  weight: string | null;
}

const USER_A_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_B_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function createMockSeedData(): {
  orders: MockOrderRow[];
  items: MockOrderItemRow[];
} {
  const orders: MockOrderRow[] = [
    {
      id: '10000000-0000-4000-8000-000000000001',
      user_id: USER_A_ID,
      order_number: 'RWB-20261215-AAA00001',
      customer_name: 'Ananya Sharma',
      customer_email: 'ananya@example.com',
      customer_phone: '9876543210',
      shipping_address: '14 Lotus Enclave, Indiranagar',
      shipping_city: 'Bengaluru',
      shipping_state: 'Karnataka',
      shipping_zip_code: '560038',
      payment_method: 'cod',
      payment_status: 'pending',
      status: 'Shipped',
      subtotal: 750,
      shipping_cost: 0,
      discount_amount: 75,
      coupon_code: 'RAINBOW10',
      total_amount: 675,
      notes: 'INTERNAL_ADMIN_NOTE_DO_NOT_LEAK',
      razorpay_signature: 'secret_sig_should_never_leak',
      gateway_response: { secretGatewayField: 'hidden' },
      created_at: '2026-12-15T10:00:00.000Z',
      updated_at: '2026-12-15T14:30:00.000Z',
    },
    {
      id: '10000000-0000-4000-8000-000000000002',
      user_id: USER_A_ID,
      order_number: 'RWB-20261214-AAA00002',
      customer_name: 'Ananya Sharma',
      customer_email: 'ananya@example.com',
      customer_phone: '9876543210',
      shipping_address: '14 Lotus Enclave, Indiranagar',
      shipping_city: 'Bengaluru',
      shipping_state: 'Karnataka',
      shipping_zip_code: '560038',
      payment_method: 'cod',
      payment_status: 'pending',
      status: 'Cancelled',
      subtotal: 250,
      shipping_cost: 50,
      discount_amount: 0,
      coupon_code: null,
      total_amount: 300,
      notes: 'INTERNAL_CANCEL_REASON',
      created_at: '2026-12-14T09:00:00.000Z',
      updated_at: '2026-12-14T11:00:00.000Z',
    },
    {
      id: '10000000-0000-4000-8000-000000000003',
      user_id: USER_A_ID,
      order_number: 'RWB-20261213-AAA00003',
      customer_name: 'Ananya Sharma',
      customer_email: 'ananya@example.com',
      customer_phone: '9876543210',
      shipping_address: '14 Lotus Enclave, Indiranagar',
      shipping_city: 'Bengaluru',
      shipping_state: 'Karnataka',
      shipping_zip_code: '560038',
      payment_method: 'cod',
      payment_status: 'paid',
      status: 'Delivered',
      subtotal: 500,
      shipping_cost: 0,
      discount_amount: 50,
      coupon_code: 'WELCOME50',
      total_amount: 450,
      notes: null,
      created_at: '2026-12-13T08:00:00.000Z',
      updated_at: '2026-12-13T16:00:00.000Z',
    },
    {
      id: '10000000-0000-4000-8000-000000000004',
      user_id: USER_B_ID,
      order_number: 'RWB-20261215-BBB00001',
      customer_name: 'Karthik Rao',
      customer_email: 'karthik@example.com',
      customer_phone: '9123456789',
      shipping_address: '22 Anna Salai',
      shipping_city: 'Chennai',
      shipping_state: 'Tamil Nadu',
      shipping_zip_code: '600002',
      payment_method: 'cod',
      payment_status: 'pending',
      status: 'Packed',
      subtotal: 400,
      shipping_cost: 50,
      discount_amount: 0,
      coupon_code: null,
      total_amount: 450,
      notes: 'USER_B_PRIVATE_NOTE',
      created_at: '2026-12-15T12:00:00.000Z',
      updated_at: '2026-12-15T12:30:00.000Z',
    },
    {
      id: '10000000-0000-4000-8000-000000000005',
      user_id: null,
      order_number: 'RWB-20261215-GST00001',
      customer_name: 'Guest Shopper',
      customer_email: 'ananya@example.com', // Same email/phone as User A to test guest isolation
      customer_phone: '9876543210',
      shipping_address: '99 Secret Guest Street',
      shipping_city: 'Mysuru',
      shipping_state: 'Karnataka',
      shipping_zip_code: '570001',
      payment_method: 'cod',
      payment_status: 'pending',
      status: 'Accepted',
      subtotal: 250,
      shipping_cost: 50,
      discount_amount: 0,
      coupon_code: null,
      total_amount: 300,
      notes: 'GUEST_INTERNAL_NOTE',
      created_at: '2026-12-15T11:00:00.000Z',
      updated_at: '2026-12-15T11:20:00.000Z',
    },
  ];

  const items: MockOrderItemRow[] = [
    {
      id: '20000000-0000-4000-8000-000000000001',
      order_id: orders[0].id,
      product_id: 'd0000000-0000-0000-0000-000000000015',
      product_name: 'Gingelly Oil',
      product_price: 500,
      quantity: 1,
      weight: '500ml',
    },
    {
      id: '20000000-0000-4000-8000-000000000002',
      order_id: orders[0].id,
      product_id: 'd0000000-0000-0000-0000-000000000014',
      product_name: 'Gingelly Oil',
      product_price: 250,
      quantity: 1,
      weight: '250ml',
    },
    {
      id: '20000000-0000-4000-8000-000000000003',
      order_id: orders[1].id,
      product_id: 'd0000000-0000-0000-0000-000000000014',
      product_name: 'Gingelly Oil',
      product_price: 250,
      quantity: 1,
      weight: '250ml',
    },
    {
      id: '20000000-0000-4000-8000-000000000004',
      order_id: orders[2].id,
      product_id: 'd0000000-0000-0000-0000-000000000015',
      product_name: 'Gingelly Oil',
      product_price: 500,
      quantity: 1,
      weight: '500ml',
    },
    {
      id: '20000000-0000-4000-8000-000000000005',
      order_id: orders[3].id,
      product_id: 'd0000000-0000-0000-0000-000000000016',
      product_name: 'Groundnut Oil',
      product_price: 400,
      quantity: 1,
      weight: '1L',
    },
    {
      id: '20000000-0000-4000-8000-000000000006',
      order_id: orders[4].id,
      product_id: 'd0000000-0000-0000-0000-000000000014',
      product_name: 'Gingelly Oil',
      product_price: 250,
      quantity: 1,
      weight: '250ml',
    },
  ];

  return { orders, items };
}

function projectRow(row: Record<string, unknown>, columns: string): Record<string, unknown> {
  const cols = columns
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);
  const out: Record<string, unknown> = {};
  for (const col of cols) {
    if (col in row) {
      out[col] = row[col];
    }
  }
  return out;
}

function createMockSupabaseClient(
  seed: { orders: MockOrderRow[]; items: MockOrderItemRow[] },
  rlsScopedUserId: string | null = null
): SupabaseClient {
  return {
    from(table: string) {
      const filters: Array<{ type: 'eq' | 'in'; col: string; val: unknown }> = [];
      const ordersSort: Array<{ col: string; ascending: boolean }> = [];
      let selectCols = '*';
      let wantCount = false;
      let rangeBounds: { from: number; to: number } | null = null;

      function applyQuery(): { rows: Record<string, unknown>[]; count: number } {
        const source = (
          table === 'orders'
            ? seed.orders.filter((row) =>
                rlsScopedUserId === null ? true : row.user_id === rlsScopedUserId
              )
            : table === 'order_items'
              ? seed.items.filter((item) => {
                  if (rlsScopedUserId === null) return true;
                  const parent = seed.orders.find((o) => o.id === item.order_id);
                  return parent?.user_id === rlsScopedUserId;
                })
              : []
        ) as unknown as Record<string, unknown>[];

        let filtered = source.filter((row) => {
          for (const f of filters) {
            if (f.type === 'eq' && row[f.col] !== f.val) return false;
            if (f.type === 'in' && (!Array.isArray(f.val) || !f.val.includes(row[f.col]))) {
              return false;
            }
          }
          return true;
        });

        if (ordersSort.length > 0) {
          filtered = [...filtered].sort((a, b) => {
            for (const s of ordersSort) {
              const av = String(a[s.col] ?? '');
              const bv = String(b[s.col] ?? '');
              if (av !== bv) {
                return s.ascending ? av.localeCompare(bv) : bv.localeCompare(av);
              }
            }
            return 0;
          });
        }

        const total = filtered.length;
        const sliced = rangeBounds ? filtered.slice(rangeBounds.from, rangeBounds.to + 1) : filtered;
        return {
          rows: sliced.map((r) => projectRow(r, selectCols)),
          count: total,
        };
      }

      const builder = {
        select(columns: string, opts?: { count?: 'exact' }) {
          selectCols = columns;
          wantCount = opts?.count === 'exact';
          return builder;
        },
        eq(col: string, val: unknown) {
          filters.push({ type: 'eq', col, val });
          return builder;
        },
        in(col: string, val: unknown[]) {
          filters.push({ type: 'in', col, val });
          return builder;
        },
        order(col: string, opts?: { ascending?: boolean }) {
          ordersSort.push({ col, ascending: opts?.ascending !== false });
          return builder;
        },
        range(from: number, to: number) {
          rangeBounds = { from, to };
          return builder;
        },
        async maybeSingle() {
          const { rows } = applyQuery();
          return { data: rows[0] ?? null, error: null };
        },
        then(resolve: (val: unknown) => unknown) {
          const { rows, count } = applyQuery();
          return Promise.resolve(
            resolve({ data: rows, error: null, count: wantCount ? count : null })
          );
        },
      };

      return builder;
    },
  } as unknown as SupabaseClient;
}

test('authenticated customer retrieves only their own paginated orders with item snapshots and strict field allowlist', async () => {
  const seed = createMockSeedData();
  const res = await handleCustomerOrdersGet({
    getVerifiedUserId: async () => USER_A_ID,
    getServerClient: async () => createMockSupabaseClient(seed, USER_A_ID),
    pageParam: '1',
    pageSizeParam: '2',
  });

  assert.equal(res.status, 200);
  const orders = res.body.orders as Array<Record<string, unknown>>;
  const pagination = res.body.pagination as Record<string, unknown>;

  assert.equal(orders.length, 2);
  assert.equal(orders[0].orderNumber, 'RWB-20261215-AAA00001');
  assert.equal(orders[1].orderNumber, 'RWB-20261214-AAA00002');
  assert.equal(pagination.totalCount, 3);
  assert.equal(pagination.totalPages, 2);
  assert.equal(pagination.hasNextPage, true);
  assert.equal(pagination.hasPreviousPage, false);

  // Verify pricing & item snapshots
  assert.equal(orders[0].subtotal, 750);
  assert.equal(orders[0].shippingCost, 0);
  assert.equal(orders[0].discountAmount, 75);
  assert.equal(orders[0].couponCode, 'RAINBOW10');
  assert.equal(orders[0].totalAmount, 675);
  assert.equal(orders[0].itemCount, 2);
  assert.equal((orders[0].items as unknown[]).length, 2);

  // Verify strict allowlist: no internal notes, gateway secrets, customer PII or user_id
  for (const forbidden of [
    'notes',
    'customerEmail',
    'customer_email',
    'customerPhone',
    'customer_phone',
    'shippingAddress',
    'razorpay_signature',
    'gateway_response',
    'user_id',
    'userId',
  ]) {
    assert.equal(forbidden in orders[0], false, `Unexpected leaked field in summary: ${forbidden}`);
  }
});

test('empty order history returns 200 with empty array and normalized pagination', async () => {
  const seed = createMockSeedData();
  const res = await handleCustomerOrdersGet({
    getVerifiedUserId: async () => 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    getServerClient: async () =>
      createMockSupabaseClient(seed, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'),
  });

  assert.equal(res.status, 200);
  assert.deepEqual(res.body.orders, []);
  assert.equal((res.body.pagination as Record<string, unknown>).totalCount, 0);
  assert.equal((res.body.pagination as Record<string, unknown>).totalPages, 1);
});

test('pagination rejects invalid or out-of-range page and pageSize parameters with 400', async () => {
  const seed = createMockSeedData();
  const invalidCases = [
    { page: '0', pageSize: '10' },
    { page: '-2', pageSize: '10' },
    { page: 'abc', pageSize: '10' },
    { page: '1', pageSize: '0' },
    { page: '1', pageSize: '21' },
    { page: '1', pageSize: '1.5' },
  ];

  for (const tc of invalidCases) {
    const res = await handleCustomerOrdersGet({
      getVerifiedUserId: async () => USER_A_ID,
      getServerClient: async () => createMockSupabaseClient(seed, USER_A_ID),
      pageParam: tc.page,
      pageSizeParam: tc.pageSize,
    });
    assert.equal(res.status, 400, `Expected 400 for page=${tc.page}, pageSize=${tc.pageSize}`);
  }
});

test('unauthenticated requests to customer order list and detail return 401', async () => {
  const seed = createMockSeedData();
  const listRes = await handleCustomerOrdersGet({
    getVerifiedUserId: async () => null,
    getServerClient: async () => createMockSupabaseClient(seed, null),
  });
  assert.equal(listRes.status, 401);

  const detailRes = await handleCustomerOrderDetailGet({
    getVerifiedUserId: async () => null,
    getServerClient: async () => createMockSupabaseClient(seed, null),
    orderNumber: 'RWB-20261215-AAA00001',
  });
  assert.equal(detailRes.status, 401);
});

test('cross-user order detail access and nonexistent order detail return uniform 404', async () => {
  const seed = createMockSeedData();
  // Even without mock RLS filtering, our service layer enforces user_id ownership
  const crossUserRes = await handleCustomerOrderDetailGet({
    getVerifiedUserId: async () => USER_A_ID,
    getServerClient: async () => createMockSupabaseClient(seed, null),
    orderNumber: 'RWB-20261215-BBB00001',
  });

  const missingRes = await handleCustomerOrderDetailGet({
    getVerifiedUserId: async () => USER_A_ID,
    getServerClient: async () => createMockSupabaseClient(seed, null),
    orderNumber: 'RWB-20261215-NOTFOUND',
  });

  assert.equal(crossUserRes.status, 404);
  assert.equal(missingRes.status, 404);
  assert.deepEqual(crossUserRes.body, missingRes.body);
});

test('guest orders are never claimed or visible to authenticated users with matching email and phone', async () => {
  const seed = createMockSeedData();

  const listRes = await handleCustomerOrdersGet({
    getVerifiedUserId: async () => USER_A_ID,
    getServerClient: async () => createMockSupabaseClient(seed, null),
  });
  const listOrderNumbers = (listRes.body.orders as Array<{ orderNumber: string }>).map(
    (o) => o.orderNumber
  );
  assert.equal(listOrderNumbers.includes('RWB-20261215-GST00001'), false);

  const detailRes = await handleCustomerOrderDetailGet({
    getVerifiedUserId: async () => USER_A_ID,
    getServerClient: async () => createMockSupabaseClient(seed, null),
    orderNumber: 'RWB-20261215-GST00001',
  });
  assert.equal(detailRes.status, 404);

  const trackRes = await handleOrderTrackPost({
    getVerifiedUserId: async () => USER_A_ID,
    getServerClient: async () => createMockSupabaseClient(seed, null),
    getAdminClient: () => createMockSupabaseClient(seed, null),
    body: { orderNumber: 'RWB-20261215-GST00001' },
  });
  assert.equal(trackRes.status, 404);
});

test('invalid order numbers are rejected with 400', async () => {
  const seed = createMockSeedData();
  for (const badOrderNumber of ['', '12345', 'RWB-BAD!@#', 'INVALID-ORDER', `RWB-${'A'.repeat(45)}`]) {
    const detailRes = await handleCustomerOrderDetailGet({
      getVerifiedUserId: async () => USER_A_ID,
      getServerClient: async () => createMockSupabaseClient(seed, USER_A_ID),
      orderNumber: badOrderNumber,
    });
    assert.equal(detailRes.status, 400, `Expected 400 for order number: ${badOrderNumber}`);
  }
});

test('customer order detail omits internal notes, email, and gateway secrets', async () => {
  const seed = createMockSeedData();
  const res = await handleCustomerOrderDetailGet({
    getVerifiedUserId: async () => USER_A_ID,
    getServerClient: async () => createMockSupabaseClient(seed, USER_A_ID),
    orderNumber: 'RWB-20261215-AAA00001',
  });

  assert.equal(res.status, 200);
  const order = res.body.order as Record<string, unknown>;
  assert.equal(order.customerName, 'Ananya Sharma');
  assert.equal(order.shippingCity, 'Bengaluru');
  assert.equal('notes' in order, false);
  assert.equal('customerEmail' in order, false);
  assert.equal('customer_email' in order, false);
  assert.equal('razorpay_signature' in order, false);
  assert.equal('gateway_response' in order, false);
});

test('authenticated order tracking reflects exact lifecycle steps and Cancelled handling without fabricated courier data', async () => {
  const seed = createMockSeedData();

  const shippedRes = await handleOrderTrackPost({
    getVerifiedUserId: async () => USER_A_ID,
    getServerClient: async () => createMockSupabaseClient(seed, USER_A_ID),
    getAdminClient: () => createMockSupabaseClient(seed, null),
    body: { orderNumber: 'rwb-20261215-aaa00001' },
  });

  assert.equal(shippedRes.status, 200);
  const shippedTrack = shippedRes.body.tracking as Record<string, unknown>;
  assert.equal(shippedTrack.status, 'Shipped');
  assert.equal(shippedTrack.isCancelled, false);
  assert.equal(shippedTrack.currentStepIndex, FULFILLMENT_LIFECYCLE_STEPS.indexOf('Shipped'));
  assert.deepEqual(shippedTrack.lifecycleSteps, FULFILLMENT_LIFECYCLE_STEPS);

  const cancelledRes = await handleOrderTrackPost({
    getVerifiedUserId: async () => USER_A_ID,
    getServerClient: async () => createMockSupabaseClient(seed, USER_A_ID),
    getAdminClient: () => createMockSupabaseClient(seed, null),
    body: { orderNumber: 'RWB-20261214-AAA00002' },
  });

  assert.equal(cancelledRes.status, 200);
  const cancelledTrack = cancelledRes.body.tracking as Record<string, unknown>;
  assert.equal(cancelledTrack.status, 'Cancelled');
  assert.equal(cancelledTrack.isCancelled, true);
  assert.equal(cancelledTrack.currentStepIndex, -1);

  // Privacy check: no courier/AWB/ETA fabrication and no notes/email/address
  for (const field of [
    'courierName',
    'awbNumber',
    'estimatedDelivery',
    'notes',
    'shippingAddress',
    'customerEmail',
    'customerPhone',
    'razorpay_signature',
  ]) {
    assert.equal(field in shippedTrack, false, `Unexpected tracking field: ${field}`);
  }
});

test('public credential-based guest tracking stays disabled by default when durable rate limiter is absent', async () => {
  const seed = createMockSeedData();
  const res = await handleOrderTrackPost({
    getVerifiedUserId: async () => null,
    getServerClient: async () => createMockSupabaseClient(seed, null),
    getAdminClient: () => createMockSupabaseClient(seed, null),
    rateLimiter: null,
    body: {
      orderNumber: 'RWB-20261215-GST00001',
      email: 'ananya@example.com',
      phone: '9876543210',
    },
  });

  assert.equal(res.status, 503);
  assert.equal(res.body.code, 'GUEST_TRACKING_DISABLED');
});

test('when durable rate limiter is configured, guest tracking enforces 3-factor verification, PII minimization, and generic mismatch 404', async () => {
  const seed = createMockSeedData();
  let calls = 0;
  const mockRateLimiter: DistributedRateLimiter = {
    async consume() {
      calls += 1;
      if (calls > 5) {
        return { allowed: false, retryAfterSeconds: 120 };
      }
      return { allowed: true };
    },
  };

  // Phone-only or orderNumber-only lookup must be rejected
  const phoneOnly = await handleOrderTrackPost({
    getVerifiedUserId: async () => null,
    getServerClient: async () => createMockSupabaseClient(seed, null),
    getAdminClient: () => createMockSupabaseClient(seed, null),
    rateLimiter: mockRateLimiter,
    guestTrackingEnabled: true,
    body: { phone: '9876543210' },
  });
  assert.equal(phoneOnly.status, 400);

  // Valid guest verification succeeds with privacy-minimized payload
  const validGuest = await handleOrderTrackPost({
    getVerifiedUserId: async () => null,
    getServerClient: async () => createMockSupabaseClient(seed, null),
    getAdminClient: () => createMockSupabaseClient(seed, null),
    rateLimiter: mockRateLimiter,
    guestTrackingEnabled: true,
    clientIp: '203.0.113.10',
    body: {
      orderNumber: 'RWB-20261215-GST00001',
      email: '  ANANYA@Example.com ',
      phone: '+91 98765-43210',
    },
  });
  assert.equal(validGuest.status, 200);
  const tracking = validGuest.body.tracking as Record<string, unknown>;
  assert.equal(tracking.orderNumber, 'RWB-20261215-GST00001');
  assert.equal(tracking.status, 'Accepted');
  for (const pii of [
    'customerName',
    'customerEmail',
    'customerPhone',
    'shippingAddress',
    'shippingCity',
    'shippingZipCode',
    'notes',
  ]) {
    assert.equal(pii in tracking, false, `PII field must not appear in guest tracking: ${pii}`);
  }

  // Wrong email, wrong phone, nonexistent order, and account-owned order must all yield identical generic 404
  const badEmail = await handleOrderTrackPost({
    getVerifiedUserId: async () => null,
    getServerClient: async () => createMockSupabaseClient(seed, null),
    getAdminClient: () => createMockSupabaseClient(seed, null),
    rateLimiter: mockRateLimiter,
    guestTrackingEnabled: true,
    body: {
      orderNumber: 'RWB-20261215-GST00001',
      email: 'wrong@example.com',
      phone: '9876543210',
    },
  });
  const accountOrderViaGuest = await handleOrderTrackPost({
    getVerifiedUserId: async () => null,
    getServerClient: async () => createMockSupabaseClient(seed, null),
    getAdminClient: () => createMockSupabaseClient(seed, null),
    rateLimiter: mockRateLimiter,
    guestTrackingEnabled: true,
    body: {
      orderNumber: 'RWB-20261215-AAA00001',
      email: 'ananya@example.com',
      phone: '9876543210',
    },
  });
  assert.equal(badEmail.status, 404);
  assert.equal(accountOrderViaGuest.status, 404);
  assert.deepEqual(badEmail.body, accountOrderViaGuest.body);

  // Cross-site request blocked
  const crossSite = await handleOrderTrackPost({
    getVerifiedUserId: async () => USER_A_ID,
    getServerClient: async () => createMockSupabaseClient(seed, USER_A_ID),
    getAdminClient: () => createMockSupabaseClient(seed, null),
    secFetchSiteHeader: 'cross-site',
    body: { orderNumber: 'RWB-20261215-AAA00001' },
  });
  assert.equal(crossSite.status, 403);
});

test('profile validation normalizes Indian mobile numbers, enforces name rules, and blocks privilege/restricted fields', () => {
  assert.deepEqual(validateCustomerName('  Lakshmi   Narayan  '), {
    ok: true,
    data: 'Lakshmi Narayan',
  });
  assert.equal(validateCustomerName('').ok, false);
  assert.equal(validateCustomerName('Al').ok, false);
  assert.equal(validateCustomerName('<script>alert(1)</script>').ok, false);

  assert.deepEqual(normalizeIndianMobile('+91 98765-43210'), {
    ok: true,
    data: '9876543210',
  });
  assert.deepEqual(normalizeIndianMobile('09876543210'), {
    ok: true,
    data: '9876543210',
  });
  assert.deepEqual(normalizeIndianMobile('919876543210'), {
    ok: true,
    data: '9876543210',
  });
  assert.equal(normalizeIndianMobile('').ok, false);
  assert.equal(normalizeIndianMobile('5876543210').ok, false);
  assert.equal(normalizeIndianMobile('12345').ok, false);

  assert.deepEqual(
    validateProfileUpdatePayload({
      name: '  Ravi Kumar ',
      phone: '+91 88256 42045',
    }),
    {
      ok: true,
      data: { name: 'Ravi Kumar', phone: '8825642045' },
    }
  );

  // Must reject email, role, is_admin, and unexpected keys
  for (const restrictedPayload of [
    { name: 'Ravi Kumar', phone: '9876543210', email: 'new@example.com' },
    { name: 'Ravi Kumar', phone: '9876543210', role: 'admin' },
    { name: 'Ravi Kumar', phone: '9876543210', is_admin: true },
    { name: 'Ravi Kumar', phone: '9876543210', id: USER_B_ID },
  ]) {
    assert.equal(
      validateProfileUpdatePayload(restrictedPayload).ok,
      false,
      `Expected restricted payload rejection: ${JSON.stringify(restrictedPayload)}`
    );
  }
});
