import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CHECKOUT_VALIDATE_DEBOUNCE_MS,
  buildValidationSnapshotKey,
  canProceedWithValidatedCart,
  createInitialValidationSnapshotState,
  getRateLimitRemainingSeconds,
  getVerifiedResultForSnapshot,
  parseRetryAfterSeconds,
  resolvePricingSummary,
  shouldAcceptValidationResponse,
  type ServerValidationSnapshotState,
} from '@/lib/checkout/validation-state';
import type { CheckoutValidationResult } from '@/lib/checkout/pricing';
import { handleRazorpayOrderInitPost } from '@/lib/payments/razorpay-service';
import { getRazorpayCredentials, createRazorpayClient } from '@/lib/payments/razorpay-client';

const SAMPLE_SKU = 'd0000000-0000-0000-0000-000000000014';

function makeVerifiedResult(overrides?: Partial<CheckoutValidationResult>): CheckoutValidationResult {
  return {
    valid: true,
    items: [
      {
        productId: SAMPLE_SKU,
        name: 'Gingelly Oil',
        slug: 'gingelly-oil-250ml',
        weight: '250ml',
        imageUrl: '/products/RAINBOW ENTERPRISES/1. Cold Pressed Oils/GINGELLY_OIL_1.png',
        unitPrice: 250,
        quantity: 2,
        lineTotal: 500,
        availableStock: 100,
        isActive: true,
      },
    ],
    itemErrors: [],
    subtotal: 500,
    shippingCost: 0,
    freeDeliveryEligible: true,
    freeDeliveryThreshold: 500,
    amountForFreeDelivery: 0,
    couponDiscount: 50,
    appliedCouponCode: 'RAINBOW10',
    couponError: null,
    total: 450,
    ...overrides,
  };
}

test('Bug 1: changing quantity or coupon immediately invalidates previously verified totals', () => {
  const keyQty2 = buildValidationSnapshotKey([{ productId: SAMPLE_SKU, quantity: 2 }], 'RAINBOW10');
  const keyQty3 = buildValidationSnapshotKey([{ productId: SAMPLE_SKU, quantity: 3 }], 'RAINBOW10');
  const keyRemovedCoupon = buildValidationSnapshotKey([{ productId: SAMPLE_SKU, quantity: 2 }], null);

  const verifiedState: ServerValidationSnapshotState<CheckoutValidationResult> = {
    status: 'verified',
    snapshotKey: keyQty2,
    result: makeVerifiedResult(),
    errorMessage: null,
    retryAfterSeconds: null,
    retryAvailableAtMs: null,
  };

  assert.ok(getVerifiedResultForSnapshot(verifiedState, keyQty2));
  assert.equal(getVerifiedResultForSnapshot(verifiedState, keyQty3), null);
  assert.equal(getVerifiedResultForSnapshot(verifiedState, keyRemovedCoupon), null);

  assert.equal(
    canProceedWithValidatedCart({
      hasAvailableItems: true,
      hasUnavailableItems: false,
      validationState: verifiedState,
      currentSnapshotKey: keyQty3,
    }),
    false
  );

  const unverifiedSummary = resolvePricingSummary({
    itemsSubtotalEstimate: 750,
    activeCouponCode: 'RAINBOW10',
    verifiedResult: null,
  });
  assert.equal(unverifiedSummary.isVerified, false);
  assert.equal(unverifiedSummary.total, null);
  assert.equal(unverifiedSummary.couponDiscount, null);
  assert.equal(unverifiedSummary.shippingCost, null);
});

test('Bug 1: overlapping or aborted responses for superseded snapshots are rejected', () => {
  const oldKey = buildValidationSnapshotKey([{ productId: SAMPLE_SKU, quantity: 2 }], null);
  const newKey = buildValidationSnapshotKey([{ productId: SAMPLE_SKU, quantity: 5 }], null);

  assert.equal(
    shouldAcceptValidationResponse({
      requestSeq: 1,
      activeRequestSeq: 2,
      requestSnapshotKey: newKey,
      currentSnapshotKey: newKey,
    }),
    false
  );
  assert.equal(
    shouldAcceptValidationResponse({
      requestSeq: 2,
      activeRequestSeq: 2,
      requestSnapshotKey: oldKey,
      currentSnapshotKey: newKey,
    }),
    false
  );
  assert.equal(
    shouldAcceptValidationResponse({
      requestSeq: 2,
      activeRequestSeq: 2,
      requestSnapshotKey: newKey,
      currentSnapshotKey: newKey,
      signalAborted: true,
    }),
    false
  );
  assert.equal(
    shouldAcceptValidationResponse({
      requestSeq: 2,
      activeRequestSeq: 2,
      requestSnapshotKey: newKey,
      currentSnapshotKey: newKey,
      signalAborted: false,
    }),
    true
  );
});

test('Bug 1: rate limiting parses Retry-After headers, blocks checkout, and counts down cleanly', () => {
  const nowMs = 1_700_000_000_000;
  assert.equal(parseRetryAfterSeconds('15', 10, nowMs), 15);
  assert.equal(parseRetryAfterSeconds('999', 10, nowMs), 300);
  assert.equal(parseRetryAfterSeconds('', 10, nowMs), 10);
  assert.equal(
    parseRetryAfterSeconds(new Date(nowMs + 22_000).toUTCString(), 10, nowMs),
    22
  );

  assert.equal(getRateLimitRemainingSeconds(nowMs + 4_500, nowMs), 5);
  assert.equal(getRateLimitRemainingSeconds(nowMs - 100, nowMs), 0);

  const key = buildValidationSnapshotKey([{ productId: SAMPLE_SKU, quantity: 100 }], 'RAINBOW10');
  const rateLimitedState: ServerValidationSnapshotState<CheckoutValidationResult> = {
    status: 'rate_limited',
    snapshotKey: key,
    result: null,
    errorMessage: 'Too many requests',
    retryAfterSeconds: 15,
    retryAvailableAtMs: nowMs + 15_000,
  };

  assert.equal(
    canProceedWithValidatedCart({
      hasAvailableItems: true,
      hasUnavailableItems: false,
      validationState: rateLimitedState,
      currentSnapshotKey: key,
    }),
    false
  );
  assert.equal(
    canProceedWithValidatedCart({
      hasAvailableItems: true,
      hasUnavailableItems: false,
      validationState: createInitialValidationSnapshotState(),
      currentSnapshotKey: key,
    }),
    false
  );
});

test('Bug 1: cart and checkout pages enforce debouncing, AbortController, and verified checkout gating', () => {
  assert.ok(CHECKOUT_VALIDATE_DEBOUNCE_MS >= 250);
  const cartSource = fs.readFileSync(path.join(process.cwd(), 'src/app/cart/page.tsx'), 'utf8');
  const checkoutSource = fs.readFileSync(
    path.join(process.cwd(), 'src/app/checkout/page.tsx'),
    'utf8'
  );

  assert.match(cartSource, /new AbortController\(\)/);
  assert.match(cartSource, /response\.status === 429/);
  assert.match(cartSource, /Retry-After/);
  assert.match(cartSource, /canProceedWithValidatedCart/);

  assert.match(checkoutSource, /new AbortController\(\)/);
  assert.match(checkoutSource, /response\.status === 429/);
  assert.match(checkoutSource, /Retry-After/);
  assert.match(checkoutSource, /!isCheckoutPricingReady/);
});

test('Bug 2: product image mappings and scoped SQL fix Parboiled Rice and clear mismatched Hair Care Oil asset', () => {
  const seedSql = fs.readFileSync(
    path.join(process.cwd(), 'database/02_safe_production_seed.sql'),
    'utf8'
  );
  const mockData = fs.readFileSync(path.join(process.cwd(), 'src/lib/mockData.ts'), 'utf8');
  const fixSql = fs.readFileSync(
    path.join(process.cwd(), 'database/08_fix_product_image_urls.sql'),
    'utf8'
  );

  assert.ok(
    seedSql.includes(
      "('d0000000-0000-0000-0000-000000000099', 'c0000000-0000-0000-0000-000000000012', 'Parboiled Rice', 'parboiled-rice-1kg'"
    )
  );
  assert.ok(
    seedSql.includes("/products/RAINBOW ENTERPRISES/12. Rice/PARBOILED-RICE-1.jpg'),")
  );
  assert.ok(
    !seedSql.includes(
      "('d0000000-0000-0000-0000-000000000122', 'c0000000-0000-0000-0000-000000000014', 'Hair Care Oil', 'hair-care-oil-100ml', 'Premium quality Hair Care Oil (100ml) sourced naturally and prepared with care.', 175.00, 201.00, '100ml', 100, false, true, '/products/RAINBOW ENTERPRISES/14. Personal Care Products/OIL-CAKE-TREE-POWDER.jpg')"
    )
  );
  const hairBlockMatch = mockData.match(/"slug": "hair-care-oil-100ml"[\s\S]{0,400}/);
  assert.ok(hairBlockMatch, 'Hair Care Oil entry should exist in mockData');
  assert.ok(
    !hairBlockMatch[0].includes('OIL-CAKE-TREE-POWDER.jpg'),
    'Hair Care Oil must not reference OIL-CAKE-TREE-POWDER.jpg'
  );

  const parboiledMatch = mockData.match(/"slug": "parboiled-rice-1kg"[\s\S]{0,400}/);
  assert.ok(parboiledMatch, 'Parboiled Rice entry should exist in mockData');
  assert.ok(
    parboiledMatch[0].includes('/products/RAINBOW ENTERPRISES/12. Rice/PARBOILED-RICE-1.jpg') &&
      !parboiledMatch[0].includes('BROKEN-PARBOILED-RICE.jpg')
  );

  assert.match(fixSql, /BEGIN;/);
  assert.match(fixSql, /d0000000-0000-0000-0000-000000000099/);
  assert.match(fixSql, /d0000000-0000-0000-0000-000000000122/);
  assert.match(fixSql, /COMMIT;/);
});

test('Bug 3: Navbar search control uses a single Link element with no nested Button or button', () => {
  const navbarSource = fs.readFileSync(
    path.join(process.cwd(), 'src/components/layout/Navbar.tsx'),
    'utf8'
  );
  const searchLinkBlock = navbarSource.match(
    /<Link[\s\S]*?aria-label="Search organic products"[\s\S]*?<\/Link>/
  );
  assert.ok(searchLinkBlock, 'Search Link should exist in Navbar');
  assert.ok(
    !searchLinkBlock[0].includes('<Button') && !searchLinkBlock[0].includes('<button'),
    'Search Link must not wrap a nested Button or button element'
  );

  for (const relPath of [
    'src/app/track-order/page.tsx',
    'src/app/order-confirmation/page.tsx',
    'src/app/reset-password/page.tsx',
  ]) {
    const src = fs.readFileSync(path.join(process.cwd(), relPath), 'utf8');
    const nested = src.match(/<Link[\s\S]{0,160}?<Button/g);
    assert.equal(nested, null, `${relPath} must not nest Button inside Link`);
  }

  const chatbotSource = fs.readFileSync(
    path.join(process.cwd(), 'src/components/chat/AIChatbot.tsx'),
    'utf8'
  );
  assert.ok(
    !chatbotSource.includes('/placeholder.png'),
    'AIChatbot must render inline placeholder fallback instead of nonexistent /placeholder.png'
  );
});

test('Bug 4: disabled Razorpay init endpoint returns ONLINE_PAYMENT_UNAVAILABLE even when payload omits paymentMethod', async () => {
  const emptyRes = await handleRazorpayOrderInitPost(
    {},
    {
      getAdminClient: (() => {
        throw new Error('DB should not be called when online payments are disabled');
      }) as never,
      getAuthenticatedUserId: async () => null,
      getRazorpayClient: () => createRazorpayClient(getRazorpayCredentials()),
      env: { ONLINE_PAYMENTS_ENABLED: 'false' },
    }
  );
  assert.equal(emptyRes.status, 503);
  assert.equal(emptyRes.body.code, 'ONLINE_PAYMENT_UNAVAILABLE');

  const rzpMethodRes = await handleRazorpayOrderInitPost(
    { paymentMethod: 'razorpay' },
    {
      getAdminClient: (() => {
        throw new Error('DB should not be called when online payments are disabled');
      }) as never,
      getAuthenticatedUserId: async () => null,
      getRazorpayClient: () => createRazorpayClient(getRazorpayCredentials()),
      env: { ONLINE_PAYMENTS_ENABLED: 'false' },
    }
  );
  assert.equal(rzpMethodRes.status, 503);
  assert.equal(rzpMethodRes.body.code, 'ONLINE_PAYMENT_UNAVAILABLE');

  const codMethodRes = await handleRazorpayOrderInitPost(
    { paymentMethod: 'cod' },
    {
      getAdminClient: (() => {
        throw new Error('DB should not be called when COD is rejected');
      }) as never,
      getAuthenticatedUserId: async () => null,
      getRazorpayClient: () => createRazorpayClient(getRazorpayCredentials()),
      env: { ONLINE_PAYMENTS_ENABLED: 'false' },
    }
  );
  assert.equal(codMethodRes.status, 503);
  assert.equal(codMethodRes.body.code, 'COD_DISABLED_ONLINE_ONLY');
});
