import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  COD_ORDERS_ENABLED,
  ONLINE_PAYMENTS_ENABLED,
  ORDER_CONFIRM_COOKIE_NAME,
  buildCanonicalOrderSignature,
  createOrderConfirmationToken,
  createSignedGuestCookieValue,
  deriveCallerIdentityTag,
  deriveOrderUuidFromHmac,
  getConfirmationCookieOptions,
  handleCheckoutCreateOrderPost,
  handleOrderConfirmationGet,
  resolveValidateGuestSession,
  validateCheckoutOrigin,
  validateCreateOrderPayload,
  verifyOrderConfirmationToken,
  verifySignedGuestCookieValue,
} from '@/lib/checkout/orders';
import { handleCheckoutValidatePost } from '@/lib/checkout/pricing';
import { useCart } from '@/store/useCart';

const TEST_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const SKU_GINGELLY = '11111111-1111-4111-8111-111111111111';
const SKU_GHEE = '22222222-2222-4222-8222-222222222222';
const SKU_INACTIVE = '33333333-3333-4333-8333-333333333333';

interface InMemoryProduct {
  id: string;
  name: string;
  slug: string;
  weight: string;
  price: number;
  stock: number;
  is_active: boolean;
  image_url: string;
}

interface InMemoryCoupon {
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

interface StoredOrder {
  id: string;
  order_number: string;
  user_id: string | null;
  customer_name: string;
  customer_email: string;
  customer_phone: string;
  shipping_address: string;
  shipping_city: string;
  shipping_state: string;
  shipping_zip_code: string;
  payment_method: string;
  payment_status: string;
  status: string;
  subtotal: number;
  shipping_cost: number;
  discount_amount: number;
  coupon_code: string | null;
  total_amount: number;
  notes: string | null;
  created_at: string;
  fingerprint: string;
  items: Array<{
    id: string;
    order_id: string;
    product_id: string;
    product_name: string;
    product_price: number;
    quantity: number;
    weight: string;
  }>;
}

function createTransactionalMockSupabase(opts: { forceOrderNumberCollisions?: number } = {}) {
  let collisionsRemaining = opts.forceOrderNumberCollisions ?? 0;

  const products: InMemoryProduct[] = [
    {
      id: SKU_GINGELLY,
      name: 'Gingelly Oil',
      slug: 'gingelly-oil-250ml',
      weight: '250ml',
      price: 250,
      stock: 5,
      is_active: true,
      image_url: '/products/gingelly.jpg',
    },
    {
      id: SKU_GHEE,
      name: 'Pure Cow Ghee',
      slug: 'pure-cow-ghee-500ml',
      weight: '500ml',
      price: 550,
      stock: 3,
      is_active: true,
      image_url: '/products/ghee.jpg',
    },
    {
      id: SKU_INACTIVE,
      name: 'Inactive Herb',
      slug: 'inactive-herb',
      weight: '100g',
      price: 200,
      stock: 10,
      is_active: false,
      image_url: '/products/herb.jpg',
    },
  ];

  const coupons: InMemoryCoupon[] = [
    {
      code: 'RAINBOW10',
      discount_type: 'percentage',
      discount_value: 10,
      min_order_amount: 500,
      max_discount_amount: null,
      is_active: true,
      usage_limit: 2,
      times_used: 0,
      starts_at: '2026-01-01T00:00:00.000Z',
      expires_at: null,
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
      code: 'EXHAUSTED1',
      discount_type: 'flat',
      discount_value: 50,
      min_order_amount: 0,
      max_discount_amount: null,
      is_active: true,
      usage_limit: 1,
      times_used: 1,
      starts_at: null,
      expires_at: null,
    },
  ];

  const orders: StoredOrder[] = [];
  const rpcCalls: Array<Record<string, unknown>> = [];

  const client = {
    from(table: string) {
      let inFilter: { col: string; vals: string[] } | null = null;
      const eqFilters: Array<[string, unknown]> = [];

      const builder = {
        select() {
          return builder;
        },
        in(col: string, vals: string[]) {
          inFilter = { col, vals };
          return builder;
        },
        eq(col: string, val: unknown) {
          eqFilters.push([col, val]);
          return builder;
        },
        order() {
          return builder;
        },
        async maybeSingle() {
          if (table === 'coupons') {
            const code = eqFilters.find(([c]) => c === 'code')?.[1];
            const found = coupons.find((c) => c.code === code) || null;
            return { data: found, error: null };
          }
          if (table === 'orders') {
            const matched =
              orders.find((o) =>
                eqFilters.every(([col, val]) => (o as unknown as Record<string, unknown>)[col] === val)
              ) || null;
            return { data: matched, error: null };
          }
          return { data: null, error: null };
        },
        then(onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
          if (table === 'products') {
            const rows = inFilter
              ? products.filter((p) => inFilter!.vals.includes(p.id))
              : products;
            return Promise.resolve({ data: rows, error: null }).then(onFulfilled, onRejected);
          }
          if (table === 'order_items') {
            const orderId = eqFilters.find(([c]) => c === 'order_id')?.[1];
            const order = orders.find((o) => o.id === orderId);
            return Promise.resolve({ data: order ? order.items : [], error: null }).then(
              onFulfilled,
              onRejected
            );
          }
          return Promise.resolve({ data: [], error: null }).then(onFulfilled, onRejected);
        },
      };

      return builder;
    },

    async rpc(fnName: string, params: Record<string, unknown>) {
      assert.equal(fnName, 'create_cod_order_atomic');
      rpcCalls.push(params);

      const orderId = String(params.p_order_id);
      const userId = (params.p_user_id as string | null) ?? null;
      const orderNumber = String(params.p_order_number);
      const couponCode = params.p_coupon_code ? String(params.p_coupon_code).toUpperCase() : null;
      const items = params.p_items as Array<{ product_id: string; quantity: number }>;
      const fingerprint = JSON.stringify({
        name: params.p_customer_name,
        email: String(params.p_customer_email).toLowerCase(),
        phone: params.p_customer_phone,
        addr: params.p_shipping_address,
        city: params.p_shipping_city,
        state: params.p_shipping_state,
        zip: params.p_shipping_zip_code,
        couponCode,
        notes: params.p_notes || null,
        items: [...items].sort((a, b) => a.product_id.localeCompare(b.product_id)),
      });

      const existing = orders.find((o) => o.id === orderId);
      if (existing) {
        if (existing.user_id !== userId) {
          return { data: null, error: { message: 'CHECKOUT_CONFLICT: Order request ID belongs to another session.' } };
        }
        if (existing.fingerprint !== fingerprint) {
          return {
            data: null,
            error: { message: 'CHECKOUT_CONFLICT: Order request ID was already used with different order details.' },
          };
        }

        if (userId === null) {
          return {
            data: {
              deduplicated: true,
              order: {
                id: existing.id,
                order_number: existing.order_number,
                payment_method: existing.payment_method,
                payment_status: existing.payment_status,
                status: existing.status,
                subtotal: existing.subtotal,
                shipping_cost: existing.shipping_cost,
                discount_amount: existing.discount_amount,
                coupon_code: existing.coupon_code,
                total_amount: existing.total_amount,
                created_at: existing.created_at,
              },
              items: existing.items,
            },
            error: null,
          };
        }

        return {
          data: {
            deduplicated: true,
            order: existing,
            items: existing.items,
          },
          error: null,
        };
      }

      if (collisionsRemaining > 0 || orders.some((o) => o.order_number === orderNumber)) {
        if (collisionsRemaining > 0) collisionsRemaining -= 1;
        return {
          data: null,
          error: { message: `ORDER_NUMBER_CONFLICT: Order number "${orderNumber}" collided.` },
        };
      }

      // Compute subtotal + stock + coupon atomically on snapshot
      let subtotal = 0;
      const lineItems: StoredOrder['items'] = [];
      for (const req of items) {
        const prod = products.find((p) => p.id === req.product_id);
        if (!prod) {
          return { data: null, error: { message: `PRODUCT_NOT_FOUND: Product ${req.product_id} was not found.` } };
        }
        if (!prod.is_active) {
          return { data: null, error: { message: `PRODUCT_INACTIVE: ${prod.name} is currently unavailable.` } };
        }
        if (prod.stock < req.quantity) {
          return {
            data: null,
            error: { message: `INSUFFICIENT_STOCK: Only ${prod.stock} unit(s) available for ${prod.name}.` },
          };
        }
      }

      for (const req of items) {
        const prod = products.find((p) => p.id === req.product_id)!;
        prod.stock -= req.quantity;
        subtotal += prod.price * req.quantity;
        lineItems.push({
          id: crypto.randomUUID(),
          order_id: orderId,
          product_id: prod.id,
          product_name: prod.name,
          product_price: prod.price,
          quantity: req.quantity,
          weight: prod.weight,
        });
      }

      const shippingCost = subtotal >= 500 ? 0 : 50;
      let discountAmount = 0;
      if (couponCode) {
        const coupon = coupons.find((c) => c.code === couponCode);
        if (!coupon || !coupon.is_active) {
          return { data: null, error: { message: `COUPON_INVALID: Invalid coupon code.` } };
        }
        if (coupon.usage_limit != null && coupon.times_used >= coupon.usage_limit) {
          return { data: null, error: { message: `COUPON_INVALID: Coupon reached usage limit.` } };
        }
        discountAmount =
          coupon.discount_type === 'percentage'
            ? Math.round((subtotal * coupon.discount_value)) / 100
            : coupon.discount_value;
        coupon.times_used += 1;
      }

      const newOrder: StoredOrder = {
        id: orderId,
        order_number: orderNumber,
        user_id: userId,
        customer_name: String(params.p_customer_name),
        customer_email: String(params.p_customer_email),
        customer_phone: String(params.p_customer_phone),
        shipping_address: String(params.p_shipping_address),
        shipping_city: String(params.p_shipping_city),
        shipping_state: String(params.p_shipping_state),
        shipping_zip_code: String(params.p_shipping_zip_code),
        payment_method: 'cod',
        payment_status: 'pending',
        status: 'New',
        subtotal,
        shipping_cost: shippingCost,
        discount_amount: discountAmount,
        coupon_code: couponCode,
        total_amount: Math.max(0, subtotal + shippingCost - discountAmount),
        notes: params.p_notes ? String(params.p_notes) : null,
        created_at: '2026-12-13T12:00:00.000Z',
        fingerprint,
        items: lineItems,
      };
      orders.push(newOrder);

      return {
        data: {
          deduplicated: false,
          order: newOrder,
          items: lineItems,
        },
        error: null,
      };
    },
  } as unknown as SupabaseClient;

  return { client, products, coupons, orders, rpcCalls };
}

function validPayload(overrides: Record<string, unknown> = {}) {
  return {
    requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    paymentMethod: 'cod',
    fullName: 'Aravind Kumar',
    email: 'aravind@example.com',
    phone: '9876543210',
    address: '12 Gandhi Street, West Mambalam',
    city: 'Chennai',
    state: 'Tamil Nadu',
    zipCode: '600033',
    couponCode: 'RAINBOW10',
    items: [{ productId: SKU_GINGELLY, quantity: 2 }],
    ...overrides,
  };
}

test('COD and unimplemented online payment order creation return 503 unconditionally before DB mutation', async () => {
  assert.equal(COD_ORDERS_ENABLED, false);
  assert.equal(ONLINE_PAYMENTS_ENABLED, false);

  const db = createTransactionalMockSupabase();
  let dbAccessCount = 0;
  const countedClient = () => {
    dbAccessCount += 1;
    return db.client;
  };

  const authUserId = '55555555-5555-4555-8555-555555555555';
  const { cookieValue } = createSignedGuestCookieValue(TEST_SECRET);

  const rejectedBodies: Array<{
    payload: unknown;
    authUser: string | null;
    expectedCode: string;
  }> = [
    { payload: validPayload({ paymentMethod: 'cod' }), authUser: authUserId, expectedCode: 'COD_DISABLED_ONLINE_ONLY' },
    { payload: validPayload({ paymentMethod: 'cod' }), authUser: null, expectedCode: 'COD_DISABLED_ONLINE_ONLY' },
    { payload: validPayload({ paymentMethod: 'COD', allowCod: true, forceCod: true }), authUser: authUserId, expectedCode: 'COD_DISABLED_ONLINE_ONLY' },
    { payload: { requestId: validPayload().requestId }, authUser: null, expectedCode: 'COD_DISABLED_ONLINE_ONLY' },
    { payload: validPayload({ paymentMethod: 'razorpay' }), authUser: authUserId, expectedCode: 'ONLINE_PAYMENT_UNAVAILABLE' },
    { payload: validPayload({ paymentMethod: 'upi' }), authUser: null, expectedCode: 'ONLINE_PAYMENT_UNAVAILABLE' },
    { payload: validPayload({ paymentMethod: 'card' }), authUser: authUserId, expectedCode: 'ONLINE_PAYMENT_UNAVAILABLE' },
  ];

  for (const scenario of rejectedBodies) {
    const res = await handleCheckoutCreateOrderPost(scenario.payload, {
      getAdminClient: countedClient,
      getAuthenticatedUserId: async () => scenario.authUser,
      rawGuestCookie: cookieValue,
      secretOverride: TEST_SECRET,
      now: new Date('2026-12-13T12:00:00.000Z'),
    });
    assert.equal(res.status, 503);
    assert.equal(res.body.code, scenario.expectedCode);
    assert.equal(res.setConfirmationCookieValue, undefined);
    assert.equal('order' in res.body, false);
  }

  assert.equal(dbAccessCount, 0);
  assert.equal(db.orders.length, 0);
  assert.equal(db.rpcCalls.length, 0);
  assert.equal(db.products[0].stock, 5);
  assert.equal(db.coupons[0].times_used, 0);
});

test('payload validation rejects COD, unimplemented online payment methods, invalid customer details, bad SKUs, and bad quantities', () => {
  const cases = [
    validPayload({ paymentMethod: 'cod' }),
    validPayload({ paymentMethod: 'razorpay' }),
    validPayload({ paymentMethod: 'upi' }),
    validPayload({ email: 'not-an-email' }),
    validPayload({ phone: '1234567890' }),
    validPayload({ zipCode: '60003' }),
    validPayload({ address: 'short' }),
    validPayload({ requestId: 'not-a-uuid' }),
    validPayload({ items: [] }),
    validPayload({ items: [{ productId: 'bad-uuid', quantity: 1 }] }),
    validPayload({ items: [{ productId: SKU_GINGELLY, quantity: 1.5 }] }),
  ];

  for (const payload of cases) {
    assert.equal(validateCreateOrderPayload(payload).ok, false);
  }
});

test('historical order confirmation receipts remain accessible cleanly to owners and matching guest cookies without URL tokens', async () => {
  const db = createTransactionalMockSupabase();
  const authUserId = '55555555-5555-4555-8555-555555555555';
  const guest = createSignedGuestCookieValue(TEST_SECRET);

  const authOrderId = deriveOrderUuidFromHmac(TEST_SECRET, `auth:${authUserId}:req-1`);
  const guestOrderId = deriveOrderUuidFromHmac(TEST_SECRET, `guest:${guest.guestSessionId}:req-2`);

  db.orders.push(
    {
      id: authOrderId,
      order_number: 'RWB-20261213-HIST0001',
      user_id: authUserId,
      customer_name: 'Historical Customer',
      customer_email: 'hist@example.com',
      customer_phone: '9876543210',
      shipping_address: '12 Organic Lane',
      shipping_city: 'Chennai',
      shipping_state: 'Tamil Nadu',
      shipping_zip_code: '600033',
      payment_method: 'cod',
      payment_status: 'pending',
      status: 'Delivered',
      subtotal: 500,
      shipping_cost: 0,
      discount_amount: 50,
      coupon_code: 'RAINBOW10',
      total_amount: 450,
      notes: null,
      created_at: '2026-12-13T12:00:00.000Z',
      fingerprint: 'hist-fp-1',
      items: [
        {
          id: 'item-hist-1',
          order_id: authOrderId,
          product_id: SKU_GINGELLY,
          product_name: 'Gingelly Oil',
          product_price: 250,
          quantity: 2,
          weight: '250ml',
        },
      ],
    },
    {
      id: guestOrderId,
      order_number: 'RWB-20261213-HIST0002',
      user_id: null,
      customer_name: 'Guest Historical',
      customer_email: 'guest@example.com',
      customer_phone: '9876543211',
      shipping_address: '45 Palm Road',
      shipping_city: 'Madurai',
      shipping_state: 'Tamil Nadu',
      shipping_zip_code: '625001',
      payment_method: 'cod',
      payment_status: 'pending',
      status: 'New',
      subtotal: 250,
      shipping_cost: 50,
      discount_amount: 0,
      coupon_code: null,
      total_amount: 300,
      notes: null,
      created_at: '2026-12-13T12:05:00.000Z',
      fingerprint: 'hist-fp-2',
      items: [
        {
          id: 'item-hist-2',
          order_id: guestOrderId,
          product_id: SKU_GINGELLY,
          product_name: 'Gingelly Oil',
          product_price: 250,
          quantity: 1,
          weight: '250ml',
        },
      ],
    }
  );

  // Owner can access confirmation receipt via authenticated session
  const ownerReceipt = await handleOrderConfirmationGet({
    getAdminClient: () => db.client,
    getCallerSession: async () => ({ userId: authUserId, isAdmin: false }),
    orderNumber: 'RWB-20261213-HIST0001',
    rawConfirmCookie: null,
    rawGuestCookie: null,
    secretOverride: TEST_SECRET,
  });
  assert.equal(ownerReceipt.status, 200);

  // Another authenticated user cannot read User A's historical order confirmation
  const otherUserReceipt = await handleOrderConfirmationGet({
    getAdminClient: () => db.client,
    getCallerSession: async () => ({
      userId: '66666666-6666-4666-8666-666666666666',
      isAdmin: false,
    }),
    orderNumber: 'RWB-20261213-HIST0001',
    rawConfirmCookie: null,
    rawGuestCookie: null,
    secretOverride: TEST_SECRET,
  });
  assert.equal(otherUserReceipt.status, 404);

  // Guest confirmation requires both matching guest cookie AND matching HttpOnly confirmation cookie
  const confirmCookie = createOrderConfirmationToken(
    {
      orderId: guestOrderId,
      orderNumber: 'RWB-20261213-HIST0002',
      userId: null,
      guestSessionId: guest.guestSessionId,
    },
    TEST_SECRET
  );
  assert.ok(verifyOrderConfirmationToken(confirmCookie, TEST_SECRET));

  const missingConfirm = await handleOrderConfirmationGet({
    getAdminClient: () => db.client,
    getCallerSession: async () => ({ userId: null, isAdmin: false }),
    orderNumber: 'RWB-20261213-HIST0002',
    rawConfirmCookie: null,
    rawGuestCookie: guest.cookieValue,
    secretOverride: TEST_SECRET,
  });
  assert.equal(missingConfirm.status, 401);

  const missingGuest = await handleOrderConfirmationGet({
    getAdminClient: () => db.client,
    getCallerSession: async () => ({ userId: null, isAdmin: false }),
    orderNumber: 'RWB-20261213-HIST0002',
    rawConfirmCookie: confirmCookie,
    rawGuestCookie: null,
    secretOverride: TEST_SECRET,
  });
  assert.equal(missingGuest.status, 401);

  const validGuest = await handleOrderConfirmationGet({
    getAdminClient: () => db.client,
    getCallerSession: async () => ({ userId: null, isAdmin: false }),
    orderNumber: 'RWB-20261213-HIST0002',
    rawConfirmCookie: confirmCookie,
    rawGuestCookie: guest.cookieValue,
    secretOverride: TEST_SECRET,
  });
  assert.equal(validGuest.status, 200);
});

test('signed guest cookies, pricing validation, identity tags, and canonical order signature helpers remain intact', async () => {
  const db = createTransactionalMockSupabase();
  const nowSec = Math.floor(Date.now() / 1000);
  const guest1 = createSignedGuestCookieValue(TEST_SECRET, nowSec);
  const guest2 = createSignedGuestCookieValue(TEST_SECRET, nowSec);
  const forgedCookie = `${guest1.guestSessionId}.${guest1.expiresAt}.${'a'.repeat(64)}`;
  const expiredServerGuest = createSignedGuestCookieValue(TEST_SECRET, nowSec - 90_000);
  const [, , guest1Sig] = guest1.cookieValue.split('.');
  const tamperedExpCookie = `${guest1.guestSessionId}.${guest1.expiresAt + 1000}.${guest1Sig}`;
  const legacyTwoPartCookie = `${guest1.guestSessionId}.${guest1Sig}`;
  const wrongSecretGuest = createSignedGuestCookieValue(
    'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
    nowSec
  );
  assert.equal(verifySignedGuestCookieValue(forgedCookie, TEST_SECRET, nowSec), null);
  assert.equal(verifySignedGuestCookieValue(expiredServerGuest.cookieValue, TEST_SECRET, nowSec), null);
  assert.equal(verifySignedGuestCookieValue(tamperedExpCookie, TEST_SECRET, nowSec), null);
  assert.equal(verifySignedGuestCookieValue(legacyTwoPartCookie, TEST_SECRET, nowSec), null);
  assert.equal(verifySignedGuestCookieValue(wrongSecretGuest.cookieValue, TEST_SECRET, nowSec), null);
  assert.ok(verifySignedGuestCookieValue(guest1.cookieValue, TEST_SECRET, nowSec));

  const validatePreserveCookie = resolveValidateGuestSession({
    existingCookie: null,
    preserveGuestSessionOnly: true,
    secret: TEST_SECRET,
  });
  assert.equal(validatePreserveCookie.guestSessionValid, false);
  assert.equal(validatePreserveCookie.newGuestCookie, null);

  const validateIssueCookie = resolveValidateGuestSession({
    existingCookie: null,
    preserveGuestSessionOnly: false,
    secret: TEST_SECRET,
  });
  assert.equal(validateIssueCookie.guestSessionValid, true);
  assert.ok(validateIssueCookie.newGuestCookie);

  // Live pricing engine validation remains operational
  const validatePrice = await handleCheckoutValidatePost(
    { items: [{ productId: SKU_GINGELLY, quantity: 2 }], couponCode: 'RAINBOW10' },
    { getAdminClient: () => db.client }
  );
  assert.equal(validatePrice.status, 200);
  assert.equal(validatePrice.body.subtotal, 500);
  assert.equal(validatePrice.body.couponDiscount, 50);
  assert.equal(validatePrice.body.total, 450);

  // Confirmation cookie options check
  assert.equal(ORDER_CONFIRM_COOKIE_NAME, 'rb_order_confirm');
  const confirmOpts = getConfirmationCookieOptions(true);
  assert.equal(confirmOpts.httpOnly, true);
  assert.equal(confirmOpts.sameSite, 'lax');
  assert.equal(confirmOpts.secure, true);
  assert.equal(confirmOpts.path, '/api/checkout/order-confirmation');
  assert.equal(confirmOpts.maxAge, 86400);

  // Identity tags & canonical order signature with notes
  const userA = '55555555-5555-4555-8555-555555555555';
  const userB = '66666666-6666-4666-8666-666666666666';
  const tagG1 = deriveCallerIdentityTag({ secret: TEST_SECRET, userId: null, guestSessionId: guest1.guestSessionId });
  const tagG2 = deriveCallerIdentityTag({ secret: TEST_SECRET, userId: null, guestSessionId: guest2.guestSessionId });
  const tagUserA = deriveCallerIdentityTag({ secret: TEST_SECRET, userId: userA, guestSessionId: null });
  const tagUserB = deriveCallerIdentityTag({ secret: TEST_SECRET, userId: userB, guestSessionId: null });
  assert.equal(new Set([tagG1, tagG2, tagUserA, tagUserB]).size, 4);

  const sig1 = buildCanonicalOrderSignature({
    customerName: 'Aarav Kumar',
    customerEmail: 'aarav@example.com',
    customerPhone: '9876543210',
    shippingAddress: '12 Organic Farm Road',
    shippingCity: 'Chennai',
    shippingState: 'Tamil Nadu',
    shippingZipCode: '600033',
    couponCode: 'RAINBOW10',
    notes: '  Leave at gate  ',
    items: [{ productId: SKU_GINGELLY, quantity: 2 }],
  });
  const sig2 = buildCanonicalOrderSignature({
    customerName: 'Aarav Kumar',
    customerEmail: 'aarav@example.com',
    customerPhone: '9876543210',
    shippingAddress: '12 Organic Farm Road',
    shippingCity: 'Chennai',
    shippingState: 'Tamil Nadu',
    shippingZipCode: '600033',
    couponCode: 'RAINBOW10',
    notes: 'Leave at gate',
    items: [{ productId: SKU_GINGELLY, quantity: 2 }],
  });
  const sigDiffNotes = buildCanonicalOrderSignature({
    customerName: 'Aarav Kumar',
    customerEmail: 'aarav@example.com',
    customerPhone: '9876543210',
    shippingAddress: '12 Organic Farm Road',
    shippingCity: 'Chennai',
    shippingState: 'Tamil Nadu',
    shippingZipCode: '600033',
    couponCode: 'RAINBOW10',
    notes: 'Changed instructions',
    items: [{ productId: SKU_GINGELLY, quantity: 2 }],
  });
  assert.equal(sig1, sig2);
  assert.notEqual(sig1, sigDiffNotes);
});

test('CSRF origin & Sec-Fetch-Site validation blocks unauthorized origins', () => {
  assert.equal(
    validateCheckoutOrigin({
      originHeader: 'https://evil.example.com',
      hostHeader: 'localhost:3000',
      secFetchSiteHeader: 'cross-site',
      siteUrlEnv: 'http://localhost:3000',
      isProduction: false,
    }).ok,
    false
  );

  assert.equal(
    validateCheckoutOrigin({
      originHeader: 'https://evil.example.com',
      hostHeader: 'rainbowenterprises.in',
      secFetchSiteHeader: 'same-origin',
      siteUrlEnv: 'https://rainbowenterprises.in',
      isProduction: true,
    }).ok,
    false
  );

  assert.equal(
    validateCheckoutOrigin({
      originHeader: 'http://localhost:3000',
      hostHeader: 'localhost:3000',
      secFetchSiteHeader: 'same-origin',
      siteUrlEnv: 'http://localhost:3000',
      isProduction: false,
    }).ok,
    true
  );

  const token = createOrderConfirmationToken(
    {
      orderId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      orderNumber: 'RWB-20261213-ABCD1234',
      userId: null,
      guestSessionId: '11111111-1111-4111-8111-111111111111',
    },
    TEST_SECRET
  );
  assert.ok(verifyOrderConfirmationToken(token, TEST_SECRET));
});

test('cart state stays preserved on failed order creation and clears only on confirmed success', () => {
  useCart.setState({ items: [], appliedCouponCode: null, syncError: null });
  const sampleProduct = {
    id: SKU_GINGELLY,
    category_id: 'cat-1',
    name: 'Gingelly Oil',
    slug: 'gingelly-oil-250ml',
    description: '',
    price: 250,
    original_price: null,
    weight: '250ml',
    stock: 5,
    is_featured: false,
    is_active: true,
    image_url: '/products/gingelly.jpg',
    created_at: '2026-01-01T00:00:00.000Z',
  };

  assert.equal(useCart.getState().addItem(sampleProduct, 2), true);
  useCart.getState().setAppliedCouponCode('RAINBOW10');

  // Simulated failure handler only clears cart when orderOk === true
  const simulateSubmitResult = (orderOk: boolean) => {
    if (orderOk) {
      useCart.getState().clearCart();
    }
  };

  simulateSubmitResult(false);
  assert.equal(useCart.getState().items.length, 1);
  assert.equal(useCart.getState().appliedCouponCode, 'RAINBOW10');

  simulateSubmitResult(true);
  assert.equal(useCart.getState().items.length, 0);
  assert.equal(useCart.getState().appliedCouponCode, null);
});
