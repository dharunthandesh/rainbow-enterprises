import test from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  AdminProductError,
  createAdminProduct,
  fetchAdminProducts,
  generateProductSlug,
  handleAdminProductPatch,
  handleAdminProductsGet,
  handleAdminProductsPost,
  updateAdminProduct,
  validateAdminProductPayload,
} from '@/lib/admin/products';

const CAT_ID = 'c0000000-0000-0000-0000-000000000001';
const PROD_ID_1 = 'd0000000-0000-0000-0000-000000000014';
const PROD_ID_2 = 'd0000000-0000-0000-0000-000000000015';

function makeDbRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: PROD_ID_1,
    category_id: CAT_ID,
    name: 'Gingelly Oil',
    slug: 'gingelly-oil-250ml',
    description: 'Traditional oil',
    price: 250,
    original_price: 288,
    weight: '250ml',
    stock: 100,
    is_featured: false,
    is_active: true,
    image_url: '/products/gingelly-1.png',
    images: ['/products/gingelly-1.png', '/products/gingelly-2.png'],
    created_at: '2026-11-27T13:28:48Z',
    updated_at: '2026-11-27T13:28:48Z',
    ...overrides,
  };
}

function createInMemoryAdminClient(initialProducts = [makeDbRow()]) {
  const categories = [{ id: CAT_ID, name: 'Cold Pressed Oils', slug: 'cold-pressed-oils', description: null, image_url: null, created_at: '2026-01-01T00:00:00Z' }];
  const products = initialProducts.map((p) => ({ ...p }));

  function makeQuery(table: string) {
    const state: {
      filters: Array<{ op: string; col: string; val: unknown }>;
      neqId: unknown;
      orExpr: string | null;
      rangeBounds: [number, number] | null;
      insertPayload: Record<string, unknown> | null;
      updatePayload: Record<string, unknown> | null;
      mode: 'select' | 'insert' | 'update';
      wantCount: boolean;
    } = {
      filters: [],
      neqId: null,
      orExpr: null,
      rangeBounds: null,
      insertPayload: null,
      updatePayload: null,
      mode: 'select',
      wantCount: false,
    };

    const applyFilters = (rows: Array<Record<string, unknown>>) => {
      let res = [...rows];
      for (const f of state.filters) {
        if (f.op === 'eq') res = res.filter((r) => r[f.col] === f.val);
        if (f.op === 'ilike') res = res.filter((r) => String(r[f.col] ?? '').toLowerCase() === String(f.val).toLowerCase());
        if (f.op === 'gt') res = res.filter((r) => Number(r[f.col]) > Number(f.val));
        if (f.op === 'lte') res = res.filter((r) => Number(r[f.col]) <= Number(f.val));
      }
      if (state.neqId) {
        res = res.filter((r) => r.id !== state.neqId);
      }
      if (state.orExpr) {
        // Basic support for id.eq.X,name.ilike.%Y%,slug.ilike.%Y%
        const match = state.orExpr.match(/ilike\.%([^%]+)%/);
        const term = match ? match[1].toLowerCase() : '';
        res = res.filter(
          (r) =>
            r.id === term ||
            String(r.name).toLowerCase().includes(term) ||
            String(r.slug).toLowerCase().includes(term)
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
      gt(col: string, val: unknown) {
        state.filters.push({ op: 'gt', col, val });
        return builder;
      },
      lte(col: string, val: unknown) {
        state.filters.push({ op: 'lte', col, val });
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
      range(from: number, to: number) {
        state.rangeBounds = [from, to];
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
      maybeSingle() {
        if (state.mode === 'update') {
          const rows = applyFilters(products);
          const target = rows[0];
          if (!target) return Promise.resolve({ data: null, error: null });
          Object.assign(target, state.updatePayload, { updated_at: '2026-12-10T00:05:00Z' });
          return Promise.resolve({ data: { ...target }, error: null });
        }
        const rows = applyFilters(table === 'categories' ? categories : products);
        return Promise.resolve({ data: rows[0] || null, error: null });
      },
      single() {
        if (state.mode === 'insert') {
          const created = {
            id: PROD_ID_2,
            created_at: '2026-12-10T00:00:00Z',
            updated_at: '2026-12-10T00:00:00Z',
            ...(state.insertPayload || {}),
          };
          products.push(created);
          return Promise.resolve({ data: created, error: null });
        }
        if (state.mode === 'update') {
          const rows = applyFilters(products);
          const target = rows[0];
          if (!target) return Promise.resolve({ data: null, error: { message: 'Not found' } });
          Object.assign(target, state.updatePayload, { updated_at: '2026-12-10T00:05:00Z' });
          return Promise.resolve({ data: { ...target }, error: null });
        }
        return Promise.resolve({ data: null, error: null });
      },
      then(resolve: (val: unknown) => unknown) {
        const source = table === 'categories' ? categories : products;
        const filtered = applyFilters(source);
        const total = filtered.length;
        const sliced = state.rangeBounds
          ? filtered.slice(state.rangeBounds[0], state.rangeBounds[1] + 1)
          : filtered;
        return resolve({
          data: sliced,
          count: state.wantCount ? total : null,
          error: null,
        });
      },
    };
    return builder;
  }

  return { from: (t: string) => makeQuery(t) } as unknown as SupabaseClient;
}

test('validateAdminProductPayload validates fields, pricing constraints, image URLs, and slug format', () => {
  assert.equal(generateProductSlug('Gingelly Oil', '500ml'), 'gingelly-oil-500ml');

  const valid = validateAdminProductPayload({
    name: 'Gingelly Oil',
    category_id: CAT_ID,
    weight: '500ml',
    price: 405,
    original_price: 466,
    stock: 25,
    image_url: '/products/gingelly.png',
  });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.data.slug, 'gingelly-oil-500ml');
    assert.equal(valid.data.is_active, true);
  }

  const badOrigPrice = validateAdminProductPayload({
    name: 'Gingelly Oil',
    category_id: CAT_ID,
    weight: '500ml',
    price: 405,
    original_price: 300,
    stock: 10,
  });
  assert.equal(badOrigPrice.ok, false);

  const badImg = validateAdminProductPayload({
    name: 'Gingelly Oil',
    category_id: CAT_ID,
    weight: '500ml',
    price: 405,
    stock: 10,
    image_url: 'javascript:alert(1)',
  });
  assert.equal(badImg.ok, false);
});

test('createAdminProduct creates new variants and blocks duplicate SKU slugs or (name, weight)', async () => {
  const db = createInMemoryAdminClient();

  // Adding a new size variant of the same product name succeeds
  const created = await createAdminProduct(db, {
    name: 'Gingelly Oil',
    category_id: CAT_ID,
    weight: '500ml',
    price: 405,
    original_price: 466,
    stock: 50,
    image_url: '/products/gingelly-500.png',
  });
  assert.equal(created.id, PROD_ID_2);
  assert.equal(created.slug, 'gingelly-oil-500ml');

  // Duplicate SKU slug rejected with 409
  await assert.rejects(
    () =>
      createAdminProduct(db, {
        name: 'Different Name',
        slug: 'gingelly-oil-250ml',
        category_id: CAT_ID,
        weight: '250ml',
        price: 250,
        stock: 10,
      }),
    (err) => err instanceof AdminProductError && err.statusCode === 409
  );

  // Duplicate (name, weight) rejected with 409
  await assert.rejects(
    () =>
      createAdminProduct(db, {
        name: 'Gingelly Oil',
        slug: 'gingelly-oil-250ml-dup',
        category_id: CAT_ID,
        weight: '250ml',
        price: 250,
        stock: 10,
      }),
    (err) => err instanceof AdminProductError && err.statusCode === 409
  );
});

test('updateAdminProduct updates pricing, stock, activation without overwriting unrelated fields', async () => {
  const db = createInMemoryAdminClient();

  // Stock update with valid concurrency tokens succeeds cleanly
  const stockUpdated = await updateAdminProduct(db, PROD_ID_1, {
    stock: 0,
    expectedUpdatedAt: '2026-11-27T13:28:48Z',
    expectedStock: 100,
  });
  assert.equal(stockUpdated.stock, 0);
  assert.equal(stockUpdated.price, 250);
  assert.deepEqual(stockUpdated.images, ['/products/gingelly-1.png', '/products/gingelly-2.png']);

  // Deactivate & reactivate (requires optimistic concurrency token)
  const deactivated = await updateAdminProduct(db, PROD_ID_1, {
    is_active: false,
    expectedUpdatedAt: stockUpdated.updated_at,
  });
  assert.equal(deactivated.is_active, false);
  const reactivated = await updateAdminProduct(db, PROD_ID_1, {
    is_active: true,
    expectedUpdatedAt: deactivated.updated_at,
  });
  assert.equal(reactivated.is_active, true);

  // Price edit preserving secondary image and checking original_price >= price
  const priceUpdated = await updateAdminProduct(db, PROD_ID_1, {
    price: 260,
    image_url: '/products/gingelly-new.png',
    expectedUpdatedAt: reactivated.updated_at,
  });
  assert.equal(priceUpdated.price, 260);
  assert.deepEqual(priceUpdated.images, ['/products/gingelly-new.png', '/products/gingelly-2.png']);

  await assert.rejects(
    () =>
      updateAdminProduct(db, PROD_ID_1, {
        price: 500,
        expectedUpdatedAt: priceUpdated.updated_at,
      }),
    (err) => err instanceof AdminProductError && err.statusCode === 400
  );
});

test('fetchAdminProducts supports search, status, stock filters, and pagination', async () => {
  const db = createInMemoryAdminClient([
    makeDbRow({ id: PROD_ID_1, name: 'Gingelly Oil', slug: 'gingelly-oil-250ml', stock: 0, is_active: false }),
    makeDbRow({ id: PROD_ID_2, name: 'Coconut Oil', slug: 'coconut-oil-500ml', stock: 5, is_active: true }),
  ]);

  const inactiveOnly = await fetchAdminProducts(db, { status: 'inactive' });
  assert.equal(inactiveOnly.totalCount, 1);
  assert.equal(inactiveOnly.products[0].id, PROD_ID_1);

  const lowStockOnly = await fetchAdminProducts(db, { stock: 'low_stock' });
  assert.equal(lowStockOnly.totalCount, 1);
  assert.equal(lowStockOnly.products[0].id, PROD_ID_2);

  const bySku = await fetchAdminProducts(db, { search: 'coconut-oil-500ml' });
  assert.equal(bySku.totalCount, 1);
  assert.equal(bySku.products[0].name, 'Coconut Oil');
});


test('authorization guards enforce 401 unauthenticated and 403 non-admin on GET, POST, and PATCH', async () => {
  let adminClientCalls = 0;
  const db = createInMemoryAdminClient([
    makeDbRow({ id: PROD_ID_1, is_active: true }),
    makeDbRow({ id: PROD_ID_2, name: 'Inactive Herb', slug: 'inactive-herb-100g', weight: '100g', is_active: false }),
  ]);
  const getAdminClient = () => {
    adminClientCalls += 1;
    return db;
  };

  // Unauthenticated -> 401 across GET, POST, PATCH without instantiating admin client
  const unauthDeps = {
    verifyAdmin: async () => ({ status: 'unauthenticated' as const }),
    getAdminClient,
  };
  assert.equal((await handleAdminProductsGet(new URLSearchParams(), unauthDeps)).status, 401);
  assert.equal((await handleAdminProductsPost({ name: 'Test' }, unauthDeps)).status, 401);
  assert.equal((await handleAdminProductPatch(PROD_ID_1, { stock: 5 }, unauthDeps)).status, 401);
  assert.equal(adminClientCalls, 0);

  // Authenticated non-admin customer -> 403 across GET, POST, PATCH without instantiating admin client
  const forbiddenDeps = {
    verifyAdmin: async () => ({ status: 'forbidden' as const }),
    getAdminClient,
  };
  assert.equal((await handleAdminProductsGet(new URLSearchParams(), forbiddenDeps)).status, 403);
  assert.equal((await handleAdminProductsPost({ name: 'Test' }, forbiddenDeps)).status, 403);
  assert.equal((await handleAdminProductPatch(PROD_ID_1, { stock: 5 }, forbiddenDeps)).status, 403);
  assert.equal(adminClientCalls, 0);

  // Authenticated admin -> 200 GET using admin client and returning BOTH active & inactive SKUs
  const revalidatedSlugs: string[] = [];
  const adminDeps = {
    verifyAdmin: async () => ({ status: 'authorized' as const }),
    getAdminClient,
    revalidateStorefront: (slug?: string) => {
      if (slug) revalidatedSlugs.push(slug);
    },
  };

  const getRes = await handleAdminProductsGet(new URLSearchParams('status=all'), adminDeps);
  assert.equal(getRes.status, 200);
  assert.equal(adminClientCalls, 1);
  assert.equal(getRes.body.totalCount, 2);
  const products = getRes.body.products as Array<{ is_active: boolean }>;
  assert.equal(products.some((p) => p.is_active === false), true);
  assert.equal(products.some((p) => p.is_active === true), true);

  const patchRes = await handleAdminProductPatch(
    PROD_ID_1,
    {
      stock: 77,
      expectedUpdatedAt: '2026-11-27T13:28:48Z',
      expectedStock: 100,
    },
    adminDeps
  );
  assert.equal(patchRes.status, 200);
  assert.equal((patchRes.body.product as { stock: number }).stock, 77);
  assert.deepEqual(revalidatedSlugs, ['gingelly-oil-250ml']);
});
