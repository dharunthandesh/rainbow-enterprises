import test from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  AdminCouponError,
  createAdminCoupon,
  deleteAdminCoupon,
  evaluateCouponEligibility,
  fetchAdminCoupons,
  handleAdminCouponDelete,
  handleAdminCouponPatch,
  handleAdminCouponsGet,
  handleAdminCouponsPost,
  isCouponExpired,
  updateAdminCoupon,
  validateAdminCouponPayload,
} from '@/lib/admin/coupons';

const COUPON_ID_1 = '11111111-1111-1111-1111-111111111111';
const COUPON_ID_2 = '22222222-2222-2222-2222-222222222222';
const COUPON_ID_3 = '33333333-3333-3333-3333-333333333333';

function makeCouponRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: COUPON_ID_1,
    code: 'RAINBOW10',
    discount_type: 'percentage',
    discount_value: 10,
    min_order_amount: 500,
    max_discount_amount: null,
    is_active: true,
    usage_limit: null,
    times_used: 0,
    starts_at: '2026-01-01T00:00:00Z',
    expires_at: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function createInMemoryCouponsDb(
  initialCoupons: Array<Record<string, unknown>> = [makeCouponRow()],
  initialOrders: Array<Record<string, unknown>> = []
): SupabaseClient {
  const coupons = initialCoupons.map((c) => ({ ...c }));
  const orders = initialOrders.map((o) => ({ ...o }));

  function makeQuery(table: string) {
    const state: {
      filters: Array<{ op: string; col: string; val: unknown }>;
      neqId: unknown;
      notNullCols: string[];
      orExpr: string | null;
      mode: 'select' | 'insert' | 'update' | 'delete';
      insertPayload: Record<string, unknown> | null;
      updatePayload: Record<string, unknown> | null;
      wantCount: boolean;
    } = {
      filters: [],
      neqId: null,
      notNullCols: [],
      orExpr: null,
      mode: 'select',
      insertPayload: null,
      updatePayload: null,
      wantCount: false,
    };

    const applyFilters = (rows: Array<Record<string, unknown>>) => {
      let res = [...rows];
      for (const f of state.filters) {
        if (f.op === 'eq') res = res.filter((r) => r[f.col] === f.val);
        if (f.op === 'ilike') {
          const val = String(f.val).toLowerCase();
          if (val.startsWith('%') && val.endsWith('%')) {
            const needle = val.slice(1, -1);
            res = res.filter((r) => String(r[f.col] ?? '').toLowerCase().includes(needle));
          } else {
            res = res.filter((r) => String(r[f.col] ?? '').toLowerCase() === val);
          }
        }
        if (f.op === 'lte') {
          res = res.filter(
            (r) =>
              r[f.col] != null &&
              new Date(String(r[f.col])).getTime() <= new Date(String(f.val)).getTime()
          );
        }
      }
      for (const col of state.notNullCols) {
        res = res.filter((r) => r[col] !== null && r[col] !== undefined);
      }
      if (state.neqId) {
        res = res.filter((r) => r.id !== state.neqId);
      }
      if (state.orExpr && state.orExpr.includes('expires_at.is.null')) {
        const gtMatch = state.orExpr.match(/expires_at\.gt\.([^,]+)/);
        const nowMs = gtMatch ? new Date(gtMatch[1]).getTime() : Date.now();
        res = res.filter(
          (r) => r.expires_at === null || new Date(String(r.expires_at)).getTime() > nowMs
        );
      }
      return res;
    };

    const builder = {
      select(_cols: unknown, opts?: { count?: string }) {
        if (opts?.count === 'exact') state.wantCount = true;
        return builder;
      },
      eq(col: string, val: unknown) {
        state.filters.push({ op: 'eq', col, val });
        return builder;
      },
      neq(col: string, val: unknown) {
        if (col === 'id') state.neqId = val;
        return builder;
      },
      ilike(col: string, val: unknown) {
        state.filters.push({ op: 'ilike', col, val });
        return builder;
      },
      lte(col: string, val: unknown) {
        state.filters.push({ op: 'lte', col, val });
        return builder;
      },
      not(col: string, op: string) {
        if (op === 'is') state.notNullCols.push(col);
        return builder;
      },
      or(expr: string) {
        state.orExpr = expr;
        return builder;
      },
      order() {
        return builder;
      },
      limit() {
        return builder;
      },
      insert(payload: Record<string, unknown>) {
        state.mode = 'insert';
        state.insertPayload = payload;
        return builder;
      },
      update(payload: Record<string, unknown>) {
        state.mode = 'update';
        state.updatePayload = payload;
        return builder;
      },
      delete() {
        state.mode = 'delete';
        return builder;
      },
      maybeSingle() {
        const rows = applyFilters(table === 'orders' ? orders : coupons);
        return Promise.resolve({ data: rows[0] || null, error: null });
      },
      single() {
        if (state.mode === 'insert') {
          const created = {
            id: COUPON_ID_3,
            times_used: 0,
            starts_at: '2026-12-10T00:00:00Z',
            created_at: '2026-12-10T00:00:00Z',
            updated_at: '2026-12-10T00:00:00Z',
            ...(state.insertPayload || {}),
          };
          coupons.push(created);
          return Promise.resolve({ data: created, error: null });
        }
        if (state.mode === 'update') {
          const rows = applyFilters(coupons);
          const target = rows[0];
          if (!target) return Promise.resolve({ data: null, error: { message: 'Not found' } });
          Object.assign(target, state.updatePayload, { updated_at: '2026-12-10T01:00:00Z' });
          return Promise.resolve({ data: { ...target }, error: null });
        }
        return Promise.resolve({ data: null, error: null });
      },
      then(resolve: (val: unknown) => unknown) {
        if (state.mode === 'delete') {
          const toDelete = new Set(applyFilters(coupons).map((r) => r.id));
          for (let i = coupons.length - 1; i >= 0; i -= 1) {
            if (toDelete.has(coupons[i].id)) coupons.splice(i, 1);
          }
          return resolve({ data: null, error: null });
        }
        const source = table === 'orders' ? orders : coupons;
        const filtered = applyFilters(source);
        return resolve({
          data: filtered,
          count: state.wantCount ? filtered.length : null,
          error: null,
        });
      },
    };
    return builder;
  }

  return { from: (t: string) => makeQuery(t) } as unknown as SupabaseClient;
}

test('validates coupon creation and rejects invalid coupon inputs', async () => {
  const db = createInMemoryCouponsDb();

  const created = await createAdminCoupon(db, {
    code: ' festival15 ',
    discount_type: 'percentage',
    discount_value: 15,
    min_order_amount: 600,
    max_discount_amount: 150,
    usage_limit: 50,
    starts_at: '2026-12-01T00:00:00Z',
    expires_at: '2026-12-31T23:59:59Z',
    is_active: true,
  });
  assert.equal(created.code, 'FESTIVAL15');
  assert.equal(created.discount_type, 'percentage');
  assert.equal(created.max_discount_amount, 150);

  // Invalid inputs
  assert.equal(validateAdminCouponPayload({ code: 'AB', discount_type: 'percentage', discount_value: 10 }).ok, false);
  assert.equal(validateAdminCouponPayload({ code: 'TEST10', discount_type: 'percentage', discount_value: 0 }).ok, false);
  assert.equal(validateAdminCouponPayload({ code: 'TEST10', discount_type: 'percentage', discount_value: 120 }).ok, false);
  assert.equal(validateAdminCouponPayload({ code: 'TEST10', discount_type: 'percent', discount_value: 10 }).ok, false);
  assert.equal(validateAdminCouponPayload({ code: 'TEST10', discount_type: 'flat', discount_value: 50, min_order_amount: -1 }).ok, false);
  assert.equal(
    validateAdminCouponPayload({
      code: 'TEST10',
      discount_type: 'flat',
      discount_value: 50,
      starts_at: '2026-12-20T00:00:00Z',
      expires_at: '2026-12-10T00:00:00Z',
    }).ok,
    false
  );
});

test('rejects duplicate coupon code on create and edit', async () => {
  const db = createInMemoryCouponsDb([
    makeCouponRow({ id: COUPON_ID_1, code: 'RAINBOW10' }),
    makeCouponRow({ id: COUPON_ID_2, code: 'WELCOME50', discount_type: 'flat', discount_value: 50 }),
  ]);

  await assert.rejects(
    () =>
      createAdminCoupon(db, {
        code: 'rainbow10',
        discount_type: 'percentage',
        discount_value: 10,
      }),
    (err) => err instanceof AdminCouponError && err.statusCode === 409
  );

  await assert.rejects(
    () => updateAdminCoupon(db, COUPON_ID_2, { code: 'RAINBOW10' }),
    (err) => err instanceof AdminCouponError && err.statusCode === 409
  );
});

test('edits coupon details, toggles activation, and enforces usage_limit >= times_used', async () => {
  const db = createInMemoryCouponsDb([
    makeCouponRow({ id: COUPON_ID_1, code: 'RAINBOW10', times_used: 5, usage_limit: 10 }),
  ]);

  const edited = await updateAdminCoupon(db, COUPON_ID_1, {
    discount_value: 12,
    min_order_amount: 650,
  });
  assert.equal(edited.discount_value, 12);
  assert.equal(edited.min_order_amount, 650);

  const deactivated = await updateAdminCoupon(db, COUPON_ID_1, { is_active: false });
  assert.equal(deactivated.is_active, false);
  const reactivated = await updateAdminCoupon(db, COUPON_ID_1, { is_active: true });
  assert.equal(reactivated.is_active, true);

  await assert.rejects(
    () => updateAdminCoupon(db, COUPON_ID_1, { usage_limit: 3 }),
    (err) => err instanceof AdminCouponError && err.statusCode === 400
  );
});

test('search, filters, expired/inactive handling, and safe deletion work accurately', async () => {
  const pastIso = '2020-01-01T00:00:00Z';
  const futureIso = '2099-01-01T00:00:00Z';
  const db = createInMemoryCouponsDb(
    [
      makeCouponRow({ id: COUPON_ID_1, code: 'RAINBOW10', is_active: true, expires_at: futureIso, times_used: 0 }),
      makeCouponRow({ id: COUPON_ID_2, code: 'OLDFLAT', discount_type: 'flat', discount_value: 50, is_active: false, expires_at: pastIso, times_used: 2 }),
      makeCouponRow({ id: COUPON_ID_3, code: 'EXPIRED20', discount_type: 'percentage', discount_value: 20, is_active: true, expires_at: pastIso, times_used: 0 }),
    ],
    [{ id: 'ord-1', coupon_code: 'RAINBOW10' }]
  );

  const active = await fetchAdminCoupons(db, { status: 'active' });
  assert.deepEqual(active.map((c) => c.code), ['RAINBOW10']);

  const inactive = await fetchAdminCoupons(db, { status: 'inactive' });
  assert.deepEqual(inactive.map((c) => c.code), ['OLDFLAT']);

  const expired = await fetchAdminCoupons(db, { status: 'expired' });
  assert.deepEqual(expired.map((c) => c.code), ['OLDFLAT', 'EXPIRED20']);

  const flatOnly = await fetchAdminCoupons(db, { type: 'flat' });
  assert.deepEqual(flatOnly.map((c) => c.code), ['OLDFLAT']);

  const searched = await fetchAdminCoupons(db, { search: 'expir' });
  assert.deepEqual(searched.map((c) => c.code), ['EXPIRED20']);

  // Eligibility checks for expired, inactive, min order, and cap
  assert.equal(isCouponExpired(expired[1]), true);
  assert.equal(evaluateCouponEligibility(inactive[0], 1000).valid, false);
  assert.equal(evaluateCouponEligibility(expired[1], 1000).valid, false);
  assert.equal(evaluateCouponEligibility(active[0], 300).valid, false);
  const okEval = evaluateCouponEligibility(active[0], 1000);
  assert.equal(okEval.valid, true);
  if (okEval.valid) assert.equal(okEval.discountAmount, 100);

  // Safe delete blocks used coupon or order-referenced coupon, allows unused unreferenced coupon
  await assert.rejects(
    () => deleteAdminCoupon(db, COUPON_ID_2),
    (err) => err instanceof AdminCouponError && err.statusCode === 409
  );
  await assert.rejects(
    () => deleteAdminCoupon(db, COUPON_ID_1),
    (err) => err instanceof AdminCouponError && err.statusCode === 409
  );
  const delRes = await deleteAdminCoupon(db, COUPON_ID_3);
  assert.equal(delRes.deletedId, COUPON_ID_3);
});

test('authorization enforces 401 unauthenticated, 403 non-admin, and 200/201 admin on coupon endpoints', async () => {
  let adminCalls = 0;
  const db = createInMemoryCouponsDb([makeCouponRow({ id: COUPON_ID_1, code: 'RAINBOW10' })]);
  const getAdminClient = () => {
    adminCalls += 1;
    return db;
  };

  const unauth = { verifyAdmin: async () => ({ status: 'unauthenticated' as const }), getAdminClient };
  assert.equal((await handleAdminCouponsGet(new URLSearchParams(), unauth)).status, 401);
  assert.equal((await handleAdminCouponsPost({ code: 'NEW10' }, unauth)).status, 401);
  assert.equal((await handleAdminCouponPatch(COUPON_ID_1, { is_active: false }, unauth)).status, 401);
  assert.equal((await handleAdminCouponDelete(COUPON_ID_1, unauth)).status, 401);
  assert.equal(adminCalls, 0);

  const nonAdmin = { verifyAdmin: async () => ({ status: 'forbidden' as const }), getAdminClient };
  assert.equal((await handleAdminCouponsGet(new URLSearchParams(), nonAdmin)).status, 403);
  assert.equal((await handleAdminCouponsPost({ code: 'NEW10' }, nonAdmin)).status, 403);
  assert.equal((await handleAdminCouponPatch(COUPON_ID_1, { is_active: false }, nonAdmin)).status, 403);
  assert.equal((await handleAdminCouponDelete(COUPON_ID_1, nonAdmin)).status, 403);
  assert.equal(adminCalls, 0);

  const admin = { verifyAdmin: async () => ({ status: 'authorized' as const }), getAdminClient };
  const getRes = await handleAdminCouponsGet(new URLSearchParams(), admin);
  assert.equal(getRes.status, 200);
  const postRes = await handleAdminCouponsPost(
    { code: 'SAVE25', discount_type: 'flat', discount_value: 25, min_order_amount: 300 },
    admin
  );
  assert.equal(postRes.status, 201);
  const patchRes = await handleAdminCouponPatch(COUPON_ID_1, { is_active: false }, admin);
  assert.equal(patchRes.status, 200);
  assert.equal((patchRes.body.coupon as { is_active: boolean }).is_active, false);
  const delRes = await handleAdminCouponDelete(COUPON_ID_3, admin);
  assert.equal(delRes.status, 200);
  assert.equal(adminCalls, 4);
});
