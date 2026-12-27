import test from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  calculateShippingCost,
  evaluateCouponAgainstSubtotal,
  FREE_DELIVERY_THRESHOLD,
  handleCheckoutValidatePost,
  STANDARD_SHIPPING_FEE,
  validateCheckoutRequestPayload,
  validateCheckoutWithClient,
} from '@/lib/checkout/pricing';

interface MockProductRow {
  id: string;
  name: string;
  slug: string;
  weight: string;
  price: number;
  stock: number;
  is_active: boolean;
  image_url: string;
}

interface MockCouponRow {
  code: string;
  discount_type: 'percentage' | 'flat';
  discount_value: number;
  min_order_amount: number;
  max_discount_amount: number | null;
  is_active: boolean;
  usage_limit: number | null;
  times_used: number;
  starts_at: string | null;
  expires_at: string | null;
}

const SKU_GINGELLY_250 = '11111111-1111-4111-8111-111111111111';
const SKU_GHEE_500 = '22222222-2222-4222-8222-222222222222';
const SKU_INACTIVE = '33333333-3333-4333-8333-333333333333';
const SKU_ZERO_STOCK = '44444444-4444-4444-8444-444444444444';
const SKU_MISSING = '99999999-9999-4999-8999-999999999999';

function createMockCheckoutClient(): {
  client: SupabaseClient;
  mutations: number;
} {
  const products: MockProductRow[] = [
    {
      id: SKU_GINGELLY_250,
      name: 'Gingelly Oil',
      slug: 'gingelly-oil-250ml',
      weight: '250ml',
      price: 250,
      stock: 5,
      is_active: true,
      image_url: '/products/gingelly.jpg',
    },
    {
      id: SKU_GHEE_500,
      name: 'Pure Cow Ghee',
      slug: 'pure-cow-ghee-500ml',
      weight: '500ml',
      price: 550,
      stock: 10,
      is_active: true,
      image_url: '/products/ghee.jpg',
    },
    {
      id: SKU_INACTIVE,
      name: 'Archived Herb Powder',
      slug: 'archived-herb-powder-100g',
      weight: '100g',
      price: 180,
      stock: 12,
      is_active: false,
      image_url: '/products/herb.jpg',
    },
    {
      id: SKU_ZERO_STOCK,
      name: 'Raw Forest Honey',
      slug: 'raw-forest-honey-500g',
      weight: '500g',
      price: 420,
      stock: 0,
      is_active: true,
      image_url: '/products/honey.jpg',
    },
  ];

  const coupons: MockCouponRow[] = [
    {
      code: 'RAINBOW10',
      discount_type: 'percentage',
      discount_value: 10,
      min_order_amount: 500,
      max_discount_amount: null,
      is_active: true,
      usage_limit: null,
      times_used: 0,
      starts_at: '2026-01-01T00:00:00.000Z',
      expires_at: null,
    },
    {
      code: 'WELCOME50',
      discount_type: 'flat',
      discount_value: 50,
      min_order_amount: 499,
      max_discount_amount: null,
      is_active: true,
      usage_limit: null,
      times_used: 0,
      starts_at: '2026-01-01T00:00:00.000Z',
      expires_at: null,
    },
    {
      code: 'CAPPED20',
      discount_type: 'percentage',
      discount_value: 20,
      min_order_amount: 200,
      max_discount_amount: 75,
      is_active: true,
      usage_limit: 5,
      times_used: 1,
      starts_at: null,
      expires_at: '2027-01-01T00:00:00.000Z',
    },
    {
      code: 'EXPIRED10',
      discount_type: 'percentage',
      discount_value: 10,
      min_order_amount: 0,
      max_discount_amount: null,
      is_active: true,
      usage_limit: null,
      times_used: 0,
      starts_at: null,
      expires_at: '2026-01-01T00:00:00.000Z',
    },
    {
      code: 'DISABLED10',
      discount_type: 'flat',
      discount_value: 100,
      min_order_amount: 0,
      max_discount_amount: null,
      is_active: false,
      usage_limit: null,
      times_used: 0,
      starts_at: null,
      expires_at: null,
    },
    {
      code: 'LIMITDONE',
      discount_type: 'flat',
      discount_value: 50,
      min_order_amount: 0,
      max_discount_amount: null,
      is_active: true,
      usage_limit: 3,
      times_used: 3,
      starts_at: null,
      expires_at: null,
    },
  ];

  const state = { mutations: 0 };

  const client = {
    from(table: string) {
      let inFilter: { col: string; vals: string[] } | null = null;
      let eqFilter: { col: string; val: unknown } | null = null;

      const builder = {
        select() {
          return builder;
        },
        in(col: string, vals: string[]) {
          inFilter = { col, vals };
          return builder;
        },
        eq(col: string, val: unknown) {
          eqFilter = { col, val };
          return builder;
        },
        update() {
          state.mutations += 1;
          return builder;
        },
        insert() {
          state.mutations += 1;
          return builder;
        },
        async maybeSingle() {
          if (table === 'coupons' && eqFilter) {
            const found = coupons.find((c) => c[eqFilter!.col as keyof MockCouponRow] === eqFilter!.val) || null;
            return { data: found, error: null };
          }
          return { data: null, error: null };
        },
        then(onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
          if (table === 'products') {
            const rows = inFilter
              ? products.filter((p) => inFilter!.vals.includes(String(p[inFilter!.col as keyof MockProductRow])))
              : products;
            return Promise.resolve({ data: rows, error: null }).then(onFulfilled, onRejected);
          }
          return Promise.resolve({ data: [], error: null }).then(onFulfilled, onRejected);
        },
      };

      return builder;
    },
  } as unknown as SupabaseClient;

  return {
    client,
    get mutations() {
      return state.mutations;
    },
  };
}

test('calculateShippingCost and payload validation enforce ₹500 free delivery and ignore tampered client prices', () => {
  assert.equal(FREE_DELIVERY_THRESHOLD, 500);
  assert.equal(STANDARD_SHIPPING_FEE, 50);
  assert.equal(calculateShippingCost(0), 0);
  assert.equal(calculateShippingCost(499), 50);
  assert.equal(calculateShippingCost(500), 0);
  assert.equal(calculateShippingCost(750), 0);

  // Ignores malicious client-supplied price/discount fields and merges duplicate SKU entries
  const parsed = validateCheckoutRequestPayload({
    items: [
      { productId: SKU_GINGELLY_250, quantity: 1, price: 1, discount: 999 },
      { productId: SKU_GINGELLY_250, quantity: 2, unitPrice: 0 },
    ],
    couponCode: ' rainbow10 ',
    total: 1,
    shippingCost: 0,
  });
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(parsed.items, [{ productId: SKU_GINGELLY_250, quantity: 3 }]);
    assert.equal(parsed.couponCode, 'RAINBOW10');
  }

  assert.equal(validateCheckoutRequestPayload({ items: [] }).ok, false);
  assert.equal(validateCheckoutRequestPayload({ items: [{ productId: 'bad-id', quantity: 1 }] }).ok, false);
  assert.equal(validateCheckoutRequestPayload({ items: [{ productId: SKU_GINGELLY_250, quantity: 0 }] }).ok, false);
  assert.equal(validateCheckoutRequestPayload({ items: [{ productId: SKU_GINGELLY_250, quantity: 1.5 }] }).ok, false);
});

test('validateCheckoutWithClient computes authoritative totals, shipping, RAINBOW10 & WELCOME50 discounts cleanly', async () => {
  const db = createMockCheckoutClient();
  const now = new Date('2026-12-13T10:00:00.000Z');

  // ₹250 (< ₹500) -> ₹50 shipping, WELCOME50 fails min_order_amount ₹499
  const underThreshold = await validateCheckoutWithClient(
    db.client,
    [{ productId: SKU_GINGELLY_250, quantity: 1 }],
    'WELCOME50',
    now
  );
  assert.equal(underThreshold.subtotal, 250);
  assert.equal(underThreshold.shippingCost, 50);
  assert.equal(underThreshold.freeDeliveryEligible, false);
  assert.equal(underThreshold.amountForFreeDelivery, 250);
  assert.equal(underThreshold.couponDiscount, 0);
  assert.equal(underThreshold.appliedCouponCode, null);
  assert.match(underThreshold.couponError || '', /Minimum order amount of ₹499/i);
  assert.equal(underThreshold.total, 300);

  // ₹500 (= ₹500) -> ₹0 shipping, RAINBOW10 gives 10% = ₹50 -> total ₹450
  const atThreshold = await validateCheckoutWithClient(
    db.client,
    [{ productId: SKU_GINGELLY_250, quantity: 2 }],
    'RAINBOW10',
    now
  );
  assert.equal(atThreshold.valid, true);
  assert.equal(atThreshold.subtotal, 500);
  assert.equal(atThreshold.shippingCost, 0);
  assert.equal(atThreshold.freeDeliveryEligible, true);
  assert.equal(atThreshold.couponDiscount, 50);
  assert.equal(atThreshold.appliedCouponCode, 'RAINBOW10');
  assert.equal(atThreshold.total, 450);

  // ₹550 with WELCOME50 -> ₹0 shipping, ₹50 flat discount -> total ₹500
  const welcomeValid = await validateCheckoutWithClient(
    db.client,
    [{ productId: SKU_GHEE_500, quantity: 1 }],
    'WELCOME50',
    now
  );
  assert.equal(welcomeValid.valid, true);
  assert.equal(welcomeValid.subtotal, 550);
  assert.equal(welcomeValid.shippingCost, 0);
  assert.equal(welcomeValid.couponDiscount, 50);
  assert.equal(welcomeValid.total, 500);

  // ₹550 with CAPPED20 (20% = 110 capped at max_discount_amount 75)
  const capped = await validateCheckoutWithClient(
    db.client,
    [{ productId: SKU_GHEE_500, quantity: 1 }],
    'CAPPED20',
    now
  );
  assert.equal(capped.couponDiscount, 75);
  assert.equal(capped.total, 475);
  assert.equal(db.mutations, 0);
});

test('validateCheckoutWithClient rejects missing, inactive, out-of-stock, or over-stock SKUs without substitution', async () => {
  const db = createMockCheckoutClient();
  const now = new Date('2026-12-13T10:00:00.000Z');

  const res = await validateCheckoutWithClient(
    db.client,
    [
      { productId: SKU_MISSING, quantity: 1 },
      { productId: SKU_INACTIVE, quantity: 1 },
      { productId: SKU_ZERO_STOCK, quantity: 1 },
      { productId: SKU_GINGELLY_250, quantity: 9 }, // stock is 5
    ],
    null,
    now
  );

  assert.equal(res.valid, false);
  assert.equal(res.items.length, 0);
  assert.deepEqual(
    res.itemErrors.map((e) => e.code),
    ['PRODUCT_NOT_FOUND', 'PRODUCT_INACTIVE', 'OUT_OF_STOCK', 'INSUFFICIENT_STOCK']
  );
});

test('evaluateCouponAgainstSubtotal enforces active, starts_at, expires_at, usage_limit, and min_order_amount', () => {
  const now = new Date('2026-12-13T10:00:00.000Z');

  assert.match(evaluateCouponAgainstSubtotal(null, 'NOPE', 600, now).error || '', /Invalid coupon/i);
  assert.match(
    evaluateCouponAgainstSubtotal(
      {
        code: 'OFF10',
        discount_type: 'flat',
        discount_value: 10,
        min_order_amount: 0,
        max_discount_amount: null,
        is_active: false,
        usage_limit: null,
        times_used: 0,
        starts_at: null,
        expires_at: null,
      },
      'OFF10',
      600,
      now
    ).error || '',
    /inactive/i
  );
  assert.match(
    evaluateCouponAgainstSubtotal(
      {
        code: 'SOON10',
        discount_type: 'flat',
        discount_value: 10,
        min_order_amount: 0,
        max_discount_amount: null,
        is_active: true,
        usage_limit: null,
        times_used: 0,
        starts_at: '2026-12-25T00:00:00.000Z',
        expires_at: null,
      },
      'SOON10',
      600,
      now
    ).error || '',
    /not active yet/i
  );
  assert.match(
    evaluateCouponAgainstSubtotal(
      {
        code: 'EXP10',
        discount_type: 'flat',
        discount_value: 10,
        min_order_amount: 0,
        max_discount_amount: null,
        is_active: true,
        usage_limit: null,
        times_used: 0,
        starts_at: null,
        expires_at: '2026-12-01T00:00:00.000Z',
      },
      'EXP10',
      600,
      now
    ).error || '',
    /expired/i
  );
  assert.match(
    evaluateCouponAgainstSubtotal(
      {
        code: 'MAXED',
        discount_type: 'flat',
        discount_value: 10,
        min_order_amount: 0,
        max_discount_amount: null,
        is_active: true,
        usage_limit: 2,
        times_used: 2,
        starts_at: null,
        expires_at: null,
      },
      'MAXED',
      600,
      now
    ).error || '',
    /usage limit/i
  );
});

test('handleCheckoutValidatePost validates request before touching admin client and returns authoritative breakdown', async () => {
  const db = createMockCheckoutClient();
  let clientCalls = 0;
  const getAdminClient = () => {
    clientCalls += 1;
    return db.client;
  };

  const badRes = await handleCheckoutValidatePost({ items: [] }, { getAdminClient });
  assert.equal(badRes.status, 400);
  assert.equal(clientCalls, 0);

  const okRes = await handleCheckoutValidatePost(
    {
      items: [{ productId: SKU_GINGELLY_250, quantity: 2, price: 1 }],
      couponCode: 'rainbow10',
    },
    { getAdminClient, now: new Date('2026-12-13T10:00:00.000Z') }
  );
  assert.equal(okRes.status, 200);
  assert.equal(clientCalls, 1);
  assert.equal(okRes.body.subtotal, 500);
  assert.equal(okRes.body.shippingCost, 0);
  assert.equal(okRes.body.couponDiscount, 50);
  assert.equal(okRes.body.total, 450);
});
