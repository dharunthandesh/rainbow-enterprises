import test from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  isOrderRevenueEligible,
  computeDashboardRevenue,
  fetchAdminDashboardDataFromClient,
  emptyAdminDashboardData,
} from '@/lib/admin/dashboard';

test('isOrderRevenueEligible and computeDashboardRevenue include only paid non-cancelled orders (excluding pending, failed, refunded, cancelled)', () => {
  const orders = [
    { total_amount: 500, status: 'New', payment_status: 'paid' }, // paid online -> include
    { total_amount: 400, status: 'Delivered', payment_status: 'pending' }, // delivered but pending payment -> exclude
    { total_amount: 300, status: 'Delivered', payment_status: 'paid' }, // paid & delivered -> include
    { total_amount: 999, status: 'New', payment_status: 'pending' }, // unpaid pending -> exclude
    { total_amount: 888, status: 'Shipped', payment_status: 'failed' }, // failed -> exclude
    { total_amount: 777, status: 'Delivered', payment_status: 'refunded' }, // refunded -> exclude
    { total_amount: 666, status: 'Cancelled', payment_status: 'paid' }, // cancelled -> exclude
  ];

  assert.equal(isOrderRevenueEligible(orders[0]), true);
  assert.equal(isOrderRevenueEligible(orders[1]), false);
  assert.equal(isOrderRevenueEligible(orders[2]), true);
  assert.equal(isOrderRevenueEligible(orders[3]), false);
  assert.equal(isOrderRevenueEligible(orders[4]), false);
  assert.equal(isOrderRevenueEligible(orders[5]), false);
  assert.equal(isOrderRevenueEligible(orders[6]), false);

  assert.equal(computeDashboardRevenue(orders), 800);
});

test('fetchAdminDashboardDataFromClient aggregates counts, revenue, and recent orders without PII fields', async () => {
  const recentOrderRow = {
    id: 'ord-1',
    order_number: 'RWB-100001',
    customer_name: 'Asha',
    status: 'Delivered',
    payment_status: 'paid',
    payment_method: 'UPI',
    total_amount: 655,
    created_at: '2026-12-10T05:00:00Z',
  };

  function makeBuilder(table: string) {
    const filters: {
      eq: Record<string, unknown>;
      lte: Record<string, unknown>;
      in: Record<string, unknown>;
      neq: Record<string, unknown>;
      gte: Record<string, unknown>;
      or: string | null;
      limit: number | null;
    } = { eq: {}, lte: {}, in: {}, neq: {}, gte: {}, or: null, limit: null };
    const builder: Record<string, (...args: never[]) => unknown> & {
      _opts?: unknown;
      select: (_cols: unknown, opts?: unknown) => typeof builder;
      eq: (col: string, val: unknown) => typeof builder;
      lte: (col: string, val: unknown) => typeof builder;
      in: (col: string, val: unknown) => typeof builder;
      neq: (col: string, val: unknown) => typeof builder;
      gte: (col: string, val: unknown) => typeof builder;
      or: (expr: string) => typeof builder;
      order: () => typeof builder;
      limit: (n: number) => typeof builder;
      then: (resolve: (val: unknown) => unknown) => unknown;
    } = {
      select(_cols: unknown, opts?: unknown) {
        builder._opts = opts;
        return builder;
      },
      eq(col: string, val: unknown) {
        filters.eq[col] = val;
        return builder;
      },
      lte(col: string, val: unknown) {
        filters.lte[col] = val;
        return builder;
      },
      in(col: string, val: unknown) {
        filters.in[col] = val;
        return builder;
      },
      neq(col: string, val: unknown) {
        filters.neq[col] = val;
        return builder;
      },
      gte(col: string, val: unknown) {
        filters.gte[col] = val;
        return builder;
      },
      or(expr: string) {
        filters.or = expr;
        return builder;
      },
      order() {
        return builder;
      },
      limit(n: number) {
        filters.limit = n;
        return builder;
      },
      then(resolve: (val: unknown) => unknown) {
        if (table === 'categories') {
          return resolve({ count: 18, data: null, error: null });
        }
        if (table === 'products') {
          if (filters.eq.is_active === true) return resolve({ count: 140, data: null, error: null });
          if (filters.lte.stock === 0) return resolve({ count: 7, data: null, error: null });
          return resolve({ count: 147, data: null, error: null });
        }
        if (table === 'orders') {
          if (filters.limit === 5) {
            return resolve({ data: [recentOrderRow], count: null, error: null });
          }
          if (filters.eq.payment_status === 'paid') {
            return resolve({
              data: [
                { total_amount: 655, status: 'Delivered', payment_status: 'paid' },
                { total_amount: 250, status: 'New', payment_status: 'paid' },
              ],
              count: null,
              error: null,
            });
          }
          if (filters.in.status) return resolve({ count: 3, data: null, error: null });
          if (filters.eq.status === 'Delivered') return resolve({ count: 2, data: null, error: null });
          if (filters.eq.status === 'Cancelled') return resolve({ count: 1, data: null, error: null });
          if (filters.eq.status === 'New') return resolve({ count: 1, data: null, error: null });
          if (filters.eq.status === 'Accepted') return resolve({ count: 1, data: null, error: null });
          if (filters.eq.status === 'Packed') return resolve({ count: 1, data: null, error: null });
          if (filters.eq.status === 'Shipped') return resolve({ count: 0, data: null, error: null });
          if (filters.gte.created_at) return resolve({ count: 2, data: null, error: null });
          return resolve({ count: 6, data: null, error: null });
        }
        return resolve({ count: 0, data: null, error: null });
      },
    };
    return builder;
  }

  const mockSupabase = { from: (table: string) => makeBuilder(table) } as unknown as SupabaseClient;
  const result = await fetchAdminDashboardDataFromClient(mockSupabase);

  assert.equal(result.stats.totalProducts, 147);
  assert.equal(result.stats.activeProducts, 140);
  assert.equal(result.stats.outOfStockProducts, 7);
  assert.equal(result.stats.totalCategories, 18);
  assert.equal(result.stats.totalOrders, 6);
  assert.equal(result.stats.pendingOrders, 3);
  assert.equal(result.stats.completedOrders, 2);
  assert.equal(result.stats.todayOrders, 2);
  assert.equal(result.stats.totalRevenue, 905);
  assert.equal(result.recentOrders.length, 1);
  assert.equal(result.recentOrders[0].order_number, 'RWB-100001');
  assert.equal('customer_email' in result.recentOrders[0], false);
  assert.equal('shipping_address' in result.recentOrders[0], false);
});

test('fetchAdminDashboardDataFromClient propagates query errors safely', async () => {
  const failingSupabase = {
    from() {
      const b = {
        select() { return b; },
        eq() { return b; },
        lte() { return b; },
        in() { return b; },
        neq() { return b; },
        gte() { return b; },
        or() { return b; },
        order() { return b; },
        limit() { return b; },
        then(resolve: (val: unknown) => unknown) {
          return resolve({ data: null, count: null, error: { message: 'RLS denied' } });
        },
      };
      return b;
    },
  } as unknown as SupabaseClient;

  await assert.rejects(() => fetchAdminDashboardDataFromClient(failingSupabase), /Dashboard query failed: RLS denied/);
  const empty = emptyAdminDashboardData();
  assert.equal(empty.stats.totalProducts, 0);
  assert.equal(empty.recentOrders.length, 0);
});
