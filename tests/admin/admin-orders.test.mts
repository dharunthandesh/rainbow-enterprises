import test from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  ALLOWED_ORDER_STATUS_TRANSITIONS,
  fetchAdminOrderDetail,
  fetchAdminOrders,
  getNextOrderStatus,
  handleAdminOrderDetailGet,
  handleAdminOrderPatch,
  handleAdminOrdersGet,
  isValidOrderStatusTransition,
  updateAdminOrderStatus,
  validateOrderStatusPatch,
} from '@/lib/admin/orders';

interface MockOrderRow {
  id: string;
  order_number: string;
  customer_name: string;
  customer_email: string;
  customer_phone: string;
  shipping_address: string;
  shipping_city: string;
  shipping_state: string;
  shipping_zip_code: string;
  payment_method: string;
  payment_status: 'pending' | 'paid' | 'failed' | 'refunded';
  status: 'New' | 'Accepted' | 'Packed' | 'Shipped' | 'Delivered' | 'Cancelled';
  subtotal: number;
  shipping_cost: number;
  discount_amount: number;
  coupon_code: string | null;
  total_amount: number;
  notes: string | null;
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
  created_at: string;
}

interface MockPaymentTxRow {
  id: string;
  order_id: string;
  gateway: string;
  razorpay_order_id: string | null;
  razorpay_payment_id: string | null;
  razorpay_signature: string | null;
  gateway_response: Record<string, unknown> | null;
  amount: number;
  currency: string;
  status: 'created' | 'authorized' | 'captured' | 'failed' | 'refunded';
  payment_method: string | null;
  error_code: string | null;
  error_description: string | null;
  created_at: string;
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

function createSeedOrders(): {
  orders: MockOrderRow[];
  items: MockOrderItemRow[];
  txs: MockPaymentTxRow[];
} {
  const orders: MockOrderRow[] = [
    {
      id: '11111111-1111-4111-8111-111111111111',
      order_number: 'RB-2026-0001',
      customer_name: 'Aarav Sundaram',
      customer_email: 'aarav@example.com',
      customer_phone: '9876543210',
      shipping_address: '12 Gandhi Street',
      shipping_city: 'Chennai',
      shipping_state: 'Tamil Nadu',
      shipping_zip_code: '600001',
      payment_method: 'razorpay',
      payment_status: 'paid',
      status: 'New',
      subtotal: 650,
      shipping_cost: 0,
      discount_amount: 50,
      coupon_code: 'PURE50',
      total_amount: 600,
      notes: 'Leave at reception',
      created_at: '2026-12-10T10:00:00.000Z',
      updated_at: '2026-12-10T10:00:00.000Z',
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      order_number: 'RB-2026-0002',
      customer_name: 'Meera Krishnan',
      customer_email: 'meera@example.com',
      customer_phone: '9123456789',
      shipping_address: '45 Anna Salai',
      shipping_city: 'Madurai',
      shipping_state: 'Tamil Nadu',
      shipping_zip_code: '625001',
      payment_method: 'razorpay',
      payment_status: 'failed',
      status: 'New',
      subtotal: 400,
      shipping_cost: 50,
      discount_amount: 0,
      coupon_code: null,
      total_amount: 450,
      notes: null,
      created_at: '2026-12-09T10:00:00.000Z',
      updated_at: '2026-12-09T10:00:00.000Z',
    },
    {
      id: '33333333-3333-4333-8333-333333333333',
      order_number: 'RB-2026-0003',
      customer_name: 'Karthik Rajan',
      customer_email: 'karthik@example.com',
      customer_phone: '9988776655',
      shipping_address: '89 Temple Road',
      shipping_city: 'Coimbatore',
      shipping_state: 'Tamil Nadu',
      shipping_zip_code: '641001',
      payment_method: 'cod',
      payment_status: 'pending',
      status: 'Delivered',
      subtotal: 800,
      shipping_cost: 0,
      discount_amount: 0,
      coupon_code: null,
      total_amount: 800,
      notes: null,
      created_at: '2026-12-08T10:00:00.000Z',
      updated_at: '2026-12-08T12:00:00.000Z',
    },
    {
      id: '44444444-4444-4444-8444-444444444444',
      order_number: 'RB-2026-0004',
      customer_name: 'Divya Lakshmi',
      customer_email: 'divya@example.com',
      customer_phone: '9000011111',
      shipping_address: '7 Lake View',
      shipping_city: 'Trichy',
      shipping_state: 'Tamil Nadu',
      shipping_zip_code: '620001',
      payment_method: 'razorpay',
      payment_status: 'refunded',
      status: 'Accepted',
      subtotal: 500,
      shipping_cost: 0,
      discount_amount: 0,
      coupon_code: null,
      total_amount: 500,
      notes: null,
      created_at: '2026-12-07T10:00:00.000Z',
      updated_at: '2026-12-07T11:00:00.000Z',
    },
  ];

  const items: MockOrderItemRow[] = [
    {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      order_id: '11111111-1111-4111-8111-111111111111',
      product_id: '99999999-9999-4999-8999-999999999991',
      product_name: 'Cold Pressed Gingelly Oil',
      product_price: 250,
      quantity: 2,
      weight: '250ml',
      created_at: '2026-12-10T10:00:00.000Z',
    },
  ];

  const txs: MockPaymentTxRow[] = [
    {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      order_id: '11111111-1111-4111-8111-111111111111',
      gateway: 'razorpay',
      razorpay_order_id: 'order_Test123',
      razorpay_payment_id: 'pay_Test456',
      razorpay_signature: 'SUPER_SECRET_SIGNATURE_DO_NOT_LEAK',
      gateway_response: { secret: 'internal_raw_payload' },
      amount: 600,
      currency: 'INR',
      status: 'captured',
      payment_method: 'upi',
      error_code: null,
      error_description: null,
      created_at: '2026-12-10T10:00:05.000Z',
    },
  ];

  return { orders, items, txs };
}

function createMockSupabaseClient(seed = createSeedOrders()): {
  client: SupabaseClient;
  seed: typeof seed;
  updates: Array<{ id: string; patch: Record<string, unknown> }>;
} {
  const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];

  const client = {
    from(table: string) {
      let selectCols = '';
      let isHead = false;
      const eqFilters: Array<[string, unknown]> = [];
      let orClause: string | null = null;
      let orderBy: { col: string; ascending: boolean } | null = null;
      let rangeBounds: [number, number] | null = null;
      let pendingUpdate: Record<string, unknown> | null = null;

      const getSourceRows = (): Array<Record<string, unknown>> => {
        if (table === 'orders') return seed.orders as unknown as Array<Record<string, unknown>>;
        if (table === 'order_items') return seed.items as unknown as Array<Record<string, unknown>>;
        if (table === 'payment_transactions') return seed.txs as unknown as Array<Record<string, unknown>>;
        return [];
      };

      const applyFilters = () => {
        let rows = [...getSourceRows()];
        for (const [col, val] of eqFilters) {
          rows = rows.filter((r) => r[col] === val);
        }
        if (orClause) {
          const clauses = orClause.split(',');
          rows = rows.filter((row) =>
            clauses.some((part) => {
              const eqMatch = part.match(/^([a-z_]+)\.eq\.(.+)$/i);
              if (eqMatch) {
                return String(row[eqMatch[1]] || '') === eqMatch[2];
              }
              const ilikeMatch = part.match(/^([a-z_]+)\.ilike\.%(.+)%$/i);
              if (ilikeMatch) {
                return String(row[ilikeMatch[1]] || '')
                  .toLowerCase()
                  .includes(ilikeMatch[2].toLowerCase());
              }
              return false;
            })
          );
        }
        if (orderBy) {
          const { col, ascending } = orderBy;
          rows.sort((a, b) => {
            const cmp = String(a[col] || '').localeCompare(String(b[col] || ''));
            return ascending ? cmp : -cmp;
          });
        }
        return rows;
      };

      const execute = async () => {
        if (pendingUpdate) {
          const matching = applyFilters();
          for (const row of matching) {
            Object.assign(row, pendingUpdate);
            updates.push({ id: String(row.id), patch: { ...pendingUpdate } });
          }
          return { data: matching, error: null };
        }

        const filtered = applyFilters();
        const total = filtered.length;
        const sliced = rangeBounds
          ? filtered.slice(rangeBounds[0], rangeBounds[1] + 1)
          : filtered;

        return {
          data: isHead ? null : sliced.map((row) => projectRow(row, selectCols)),
          count: total,
          error: null,
        };
      };

      const builder = {
        select(cols: string, opts?: { count?: string; head?: boolean }) {
          selectCols = cols;
          isHead = Boolean(opts?.head);
          return builder;
        },
        update(patch: Record<string, unknown>) {
          pendingUpdate = patch;
          return builder;
        },
        eq(col: string, val: unknown) {
          eqFilters.push([col, val]);
          return builder;
        },
        or(expr: string) {
          orClause = expr;
          return builder;
        },
        order(col: string, opts?: { ascending?: boolean }) {
          orderBy = { col, ascending: opts?.ascending ?? true };
          return builder;
        },
        range(from: number, to: number) {
          rangeBounds = [from, to];
          return builder;
        },
        async maybeSingle() {
          const filtered = applyFilters();
          return {
            data: filtered[0] ? projectRow(filtered[0], selectCols) : null,
            error: null,
          };
        },
        then(onFulfilled: (val: unknown) => unknown, onRejected?: (err: unknown) => unknown) {
          return execute().then(onFulfilled, onRejected);
        },
      };

      return builder;
    },
    async rpc(fnName: string, params: Record<string, unknown>) {
      if (fnName === 'cancel_unpaid_razorpay_order_atomic') {
        const order = seed.orders.find((o) => o.id === params.p_order_id);
        if (!order) return { data: null, error: { message: 'ORDER_NOT_FOUND' } };
        if (order.payment_status === 'paid') {
          return { data: null, error: { message: 'ORDER_ALREADY_PAID: Paid' } };
        }
        order.status = 'Cancelled';
        updates.push({ id: order.id, patch: { status: 'Cancelled' } });
        return { data: { cancelled: true, orderId: order.id }, error: null };
      }
      return { data: null, error: { message: `Unknown RPC: ${fnName}` } };
    },
  } as unknown as SupabaseClient;

  return { client, seed, updates };
}

test('fetchAdminOrders supports pagination, search, filters, and omits street/phone PII', async () => {
  const { client } = createMockSupabaseClient();

  const page1 = await fetchAdminOrders(client, { page: 1, pageSize: 2 });
  assert.equal(page1.totalCount, 4);
  assert.equal(page1.totalPages, 2);
  assert.equal(page1.orders.length, 2);
  assert.equal(page1.orders[0].order_number, 'RB-2026-0001');
  assert.equal(page1.statusCounts.New, 2);
  assert.equal(page1.statusCounts.Delivered, 1);
  assert.equal(page1.statusCounts.Accepted, 1);

  const firstSummary = page1.orders[0] as unknown as Record<string, unknown>;
  assert.equal('shipping_address' in firstSummary, false);
  assert.equal('customer_phone' in firstSummary, false);

  const page2 = await fetchAdminOrders(client, { page: 2, pageSize: 2 });
  assert.equal(page2.orders.length, 2);
  assert.equal(page2.orders[0].order_number, 'RB-2026-0003');

  const searchByName = await fetchAdminOrders(client, { search: 'Meera' });
  assert.equal(searchByName.totalCount, 1);
  assert.equal(searchByName.orders[0].order_number, 'RB-2026-0002');

  const filterPaid = await fetchAdminOrders(client, { paymentStatus: 'paid' });
  assert.equal(filterPaid.totalCount, 1);
  assert.equal(filterPaid.orders[0].order_number, 'RB-2026-0001');

  const filterDelivered = await fetchAdminOrders(client, { status: 'Delivered' });
  assert.equal(filterDelivered.totalCount, 1);
  assert.equal(filterDelivered.orders[0].order_number, 'RB-2026-0003');
});

test('fetchAdminOrderDetail returns items and safe payment transactions without signature/gateway payload', async () => {
  const { client } = createMockSupabaseClient();

  const detail = await fetchAdminOrderDetail(client, '11111111-1111-4111-8111-111111111111');
  assert.equal(detail.order_number, 'RB-2026-0001');
  assert.equal(detail.shipping_address, '12 Gandhi Street');
  assert.equal(detail.customer_phone, '9876543210');
  assert.equal(detail.order_items.length, 1);
  assert.equal(detail.order_items[0].product_name, 'Cold Pressed Gingelly Oil');
  assert.equal(detail.payment_transactions.length, 1);
  assert.equal(detail.payment_transactions[0].razorpay_payment_id, 'pay_Test456');

  const rawTx = detail.payment_transactions[0] as unknown as Record<string, unknown>;
  assert.equal('razorpay_signature' in rawTx, false);
  assert.equal('gateway_response' in rawTx, false);

  await assert.rejects(
    () => fetchAdminOrderDetail(client, '99999999-9999-4999-8999-999999999999'),
    (err: { statusCode?: number; message?: string }) =>
      err.statusCode === 404 && /Order not found/i.test(err.message || '')
  );
});

test('order status validation, transitions, and payment protection rules enforce safety', async () => {
  assert.deepEqual(ALLOWED_ORDER_STATUS_TRANSITIONS.New, ['Accepted', 'Cancelled']);
  assert.equal(getNextOrderStatus('New'), 'Accepted');
  assert.equal(getNextOrderStatus('Delivered'), null);
  assert.equal(isValidOrderStatusTransition('New', 'Accepted'), true);
  assert.equal(isValidOrderStatusTransition('New', 'Delivered'), false);
  assert.equal(isValidOrderStatusTransition('Delivered', 'Shipped'), false);
  assert.equal(isValidOrderStatusTransition('Cancelled', 'New'), false);

  assert.equal(validateOrderStatusPatch({ status: 'Accepted' }).ok, true);
  const blockedPayment = validateOrderStatusPatch({ status: 'Accepted', payment_status: 'paid' });
  assert.equal(blockedPayment.ok, false);
  const blockedTotal = validateOrderStatusPatch({ status: 'Accepted', total_amount: 1 });
  assert.equal(blockedTotal.ok, false);

  const { client, updates } = createMockSupabaseClient();

  // Paid New -> Accepted succeeds and only touches status
  const updated = await updateAdminOrderStatus(client, '11111111-1111-4111-8111-111111111111', {
    status: 'Accepted',
  });
  assert.equal(updated.status, 'Accepted');
  assert.equal(updated.payment_status, 'paid');
  assert.deepEqual(updates.at(-1), {
    id: '11111111-1111-4111-8111-111111111111',
    patch: { status: 'Accepted' },
  });

  // Skipping stages (Accepted -> Delivered) fails with 400
  await assert.rejects(
    () =>
      updateAdminOrderStatus(client, '11111111-1111-4111-8111-111111111111', {
        status: 'Delivered',
      }),
    (err: { statusCode?: number }) => err.statusCode === 400
  );

  // Trying to modify payment_status fails with 400
  await assert.rejects(
    () =>
      updateAdminOrderStatus(client, '11111111-1111-4111-8111-111111111111', {
        status: 'Packed',
        payment_status: 'refunded',
      }),
    (err: { statusCode?: number }) => err.statusCode === 400
  );

  // Advancing failed-payment order (New -> Accepted) fails with 409
  await assert.rejects(
    () =>
      updateAdminOrderStatus(client, '22222222-2222-4222-8222-222222222222', {
        status: 'Accepted',
      }),
    (err: { statusCode?: number }) => err.statusCode === 409
  );

  // Cancelling refunded/failed-payment order is allowed
  const cancelledFailed = await updateAdminOrderStatus(
    client,
    '22222222-2222-4222-8222-222222222222',
    { status: 'Cancelled' }
  );
  assert.equal(cancelledFailed.status, 'Cancelled');
});

test('route handlers enforce 401 unauthenticated, 403 non-admin, and 200 admin access', async () => {
  const { client } = createMockSupabaseClient();
  let adminClientCalls = 0;
  const getAdminClient = () => {
    adminClientCalls += 1;
    return client;
  };

  // Unauthenticated -> 401 and zero admin client calls
  const resList401 = await handleAdminOrdersGet(new URLSearchParams(), {
    verifyAdmin: async () => ({ status: 'unauthenticated' }),
    getAdminClient,
  });
  const resDetail401 = await handleAdminOrderDetailGet(
    '11111111-1111-4111-8111-111111111111',
    {
      verifyAdmin: async () => ({ status: 'unauthenticated' }),
      getAdminClient,
    }
  );
  const resPatch401 = await handleAdminOrderPatch(
    '11111111-1111-4111-8111-111111111111',
    { status: 'Accepted' },
    {
      verifyAdmin: async () => ({ status: 'unauthenticated' }),
      getAdminClient,
    }
  );
  assert.equal(resList401.status, 401);
  assert.equal(resDetail401.status, 401);
  assert.equal(resPatch401.status, 401);

  // Non-admin -> 403 and zero admin client calls
  const resList403 = await handleAdminOrdersGet(new URLSearchParams(), {
    verifyAdmin: async () => ({ status: 'forbidden', userId: 'cust-1' }),
    getAdminClient,
  });
  const resDetail403 = await handleAdminOrderDetailGet(
    '11111111-1111-4111-8111-111111111111',
    {
      verifyAdmin: async () => ({ status: 'forbidden', userId: 'cust-1' }),
      getAdminClient,
    }
  );
  const resPatch403 = await handleAdminOrderPatch(
    '11111111-1111-4111-8111-111111111111',
    { status: 'Accepted' },
    {
      verifyAdmin: async () => ({ status: 'forbidden', userId: 'cust-1' }),
      getAdminClient,
    }
  );
  assert.equal(resList403.status, 403);
  assert.equal(resDetail403.status, 403);
  assert.equal(resPatch403.status, 403);
  assert.equal(adminClientCalls, 0);

  // Authenticated admin -> 200
  const resList200 = await handleAdminOrdersGet(new URLSearchParams('page=1&pageSize=10'), {
    verifyAdmin: async () => ({ status: 'authorized', userId: 'admin-1' }),
    getAdminClient,
  });
  const resDetail200 = await handleAdminOrderDetailGet(
    '11111111-1111-4111-8111-111111111111',
    {
      verifyAdmin: async () => ({ status: 'authorized', userId: 'admin-1' }),
      getAdminClient,
    }
  );
  const resPatch200 = await handleAdminOrderPatch(
    '11111111-1111-4111-8111-111111111111',
    { status: 'Accepted' },
    {
      verifyAdmin: async () => ({ status: 'authorized', userId: 'admin-1' }),
      getAdminClient,
    }
  );
  assert.equal(resList200.status, 200);
  assert.equal(resDetail200.status, 200);
  assert.equal(resPatch200.status, 200);
});
