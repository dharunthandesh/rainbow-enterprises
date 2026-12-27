import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseWeightValue,
  getVariantsForProduct,
  isAnyProductVariantInCart,
  resolveCoconutOilRecommendation,
  resolveGheeRecommendations,
  buildAddToCartSuccessMessage,
  validateChatbotProductStock,
} from '@/components/chat/AIChatbot';

import { useCart, isProductAvailable } from '@/store/useCart';

function makeProduct(overrides = {}) {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    category_id: 'cat-1',
    name: 'Coconut Oil',
    slug: 'coconut-oil-100ml',
    description: 'Cold pressed',
    price: 135,
    original_price: null,
    weight: '100ml',
    stock: 10,
    is_featured: false,
    is_active: true,
    image_url: '/img/default.png',
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

test('parseWeightValue orders ml, L, g, kg, and apparel sizes accurately', () => {
  const weights = ['2L', '500ml', '1L', '100ml', '250ml'];
  const sorted = [...weights].sort((a, b) => parseWeightValue(a) - parseWeightValue(b));
  assert.deepEqual(sorted, ['100ml', '250ml', '500ml', '1L', '2L']);

  const gramWeights = ['1Kg', '250g', '2kg', '50g'];
  const sortedGrams = [...gramWeights].sort((a, b) => parseWeightValue(a) - parseWeightValue(b));
  assert.deepEqual(sortedGrams, ['50g', '250g', '1Kg', '2kg']);

  const sizes = ['XL', 'M', 'L'];
  const sortedSizes = [...sizes].sort((a, b) => parseWeightValue(a) - parseWeightValue(b));
  assert.deepEqual(sortedSizes, ['M', 'L', 'XL']);
});

test('getVariantsForProduct preserves each variant SKU UUID, weight, price, stock, and image', () => {
  const v100 = makeProduct({
    id: '00000000-0000-0000-0000-000000000007',
    weight: '100ml',
    price: 135,
    stock: 5,
    image_url: '/img/coconut-100.png',
  });
  const v1L = makeProduct({
    id: '00000000-0000-0000-0000-000000000010',
    weight: '1L',
    price: 680,
    stock: 8,
    image_url: '/img/coconut-1l.png',
  });
  const v500 = makeProduct({
    id: '00000000-0000-0000-0000-000000000009',
    weight: '500ml',
    price: 410,
    stock: 3,
    image_url: '/img/coconut-500.png',
  });

  const variants = getVariantsForProduct(v500, [v1L, v100, v500]);
  assert.deepEqual(
    variants.map((v) => v.size),
    ['100ml', '500ml', '1L']
  );
  assert.equal(variants[1].product.id, v500.id);
  assert.equal(variants[1].product.image_url, '/img/coconut-500.png');
  assert.equal(variants[2].product.id, v1L.id);
  assert.equal(variants[2].product.image_url, '/img/coconut-1l.png');
});

test('recommendation fallback never returns unrelated products when Coconut Oil or Ghee is absent', () => {
  const unrelated = makeProduct({
    id: '00000000-0000-0000-0000-000000000093',
    name: 'Aavaram Poo',
    slug: 'aavaram-poo-20g',
    weight: '20g',
    price: 130,
  });

  assert.equal(resolveCoconutOilRecommendation([unrelated]), null);
  assert.deepEqual(resolveGheeRecommendations([unrelated]), []);

  const ghee = makeProduct({
    id: '00000000-0000-0000-0000-000000000024',
    name: 'Cow Ghee',
    weight: '240g',
    price: 485,
  });
  assert.deepEqual(
    resolveGheeRecommendations([unrelated, ghee]).map((p) => p.id),
    [ghee.id]
  );
});

test('buildAddToCartSuccessMessage reflects only actual available cross-sell products', () => {
  const added = makeProduct({ name: 'Coconut Oil', weight: '500ml' });
  const cross1 = makeProduct({ id: 'c1', name: 'Gingelly Oil' });
  const cross2 = makeProduct({ id: 'c2', name: 'Cave Honey' });

  const withCross = buildAddToCartSuccessMessage(added, '500ml', [cross1, cross2]);
  assert.match(withCross, /Gingelly Oil and Cave Honey/);
  assert.doesNotMatch(withCross, /Wild Mountain Honey/);

  const withoutCross = buildAddToCartSuccessMessage(added, '500ml', []);
  assert.doesNotMatch(withoutCross, /You might also like/);
});

test('cart badge detects any available variant of product without merging different SKU variants in cart', () => {
  useCart.getState().clearCart();

  const sku100 = makeProduct({
    id: '00000000-0000-0000-0000-000000000007',
    name: 'Coconut Oil',
    weight: '100ml',
    price: 135,
    stock: 10,
  });
  const sku500 = makeProduct({
    id: '00000000-0000-0000-0000-000000000009',
    name: 'Coconut Oil',
    weight: '500ml',
    price: 410,
    stock: 10,
  });

  assert.equal(useCart.getState().addItem(sku500, 1), true);
  // Card holding sku100 shows in-cart because sibling variant sku500 is in cart
  assert.equal(isAnyProductVariantInCart(sku100, useCart.getState().items), true);

  // Adding sku100 adds a separate SKU entry rather than colliding with sku500
  assert.equal(useCart.getState().addItem(sku100, 1), true);
  assert.equal(useCart.getState().items.length, 2);
  assert.equal(useCart.getState().getCartCount(), 2);
  assert.equal(useCart.getState().getCartSubtotal(), 545);
});

test('getCartCount excludes unavailable items and clamps quantities consistently with getCartSubtotal', () => {
  useCart.getState().clearCart();

  const activeItem = makeProduct({
    id: 'aaaa0000-0000-0000-0000-000000000001',
    name: 'Gingelly Oil',
    weight: '500ml',
    price: 405,
    stock: 2,
    is_active: true,
  });
  const soonUnavailable = makeProduct({
    id: 'aaaa0000-0000-0000-0000-000000000002',
    name: 'Mountain Honey',
    weight: '250g',
    price: 325,
    stock: 5,
    is_active: true,
  });

  useCart.getState().addItem(activeItem, 2);
  useCart.getState().addItem(soonUnavailable, 3);
  assert.equal(useCart.getState().getCartCount(), 5);
  assert.equal(useCart.getState().getCartSubtotal(), 2 * 405 + 3 * 325);

  // Simulate sync turning soonUnavailable into stock=0 or is_active=false
  useCart.setState({
    items: [
      { product: activeItem, quantity: 2 },
      { product: { ...soonUnavailable, stock: 0 }, quantity: 3 },
    ],
  });
  assert.equal(isProductAvailable(useCart.getState().items[1].product), false);
  assert.equal(useCart.getState().getCartCount(), 2);
  assert.equal(useCart.getState().getCartSubtotal(), 810);

  // Also simulate quantity exceeding available stock
  useCart.setState({
    items: [
      { product: { ...activeItem, stock: 1 }, quantity: 4 },
      { product: { ...soonUnavailable, is_active: false }, quantity: 2 },
    ],
  });
  assert.equal(useCart.getState().getCartCount(), 1);
  assert.equal(useCart.getState().getCartSubtotal(), 405);
});

test('validateChatbotProductStock blocks out-of-stock, inactive, and query-failure cases', async () => {
  const cachedProduct = makeProduct({
    id: 'bbbb0000-0000-0000-0000-000000000001',
    name: 'Cave Honey',
    weight: '500g',
    price: 575,
    stock: 10,
    is_active: true,
  });

  // 1. Out of stock in live DB
  const oosRes = await validateChatbotProductStock(
    cachedProduct,
    async () => [{ ...cachedProduct, stock: 0 }],
    true
  );
  assert.equal(oosRes.ok, false);
  assert.equal(oosRes.reason, 'unavailable');

  // 2. Inactive / omitted by RLS in live DB
  const inactiveRes = await validateChatbotProductStock(
    cachedProduct,
    async () => [],
    true
  );
  assert.equal(inactiveRes.ok, false);
  assert.equal(inactiveRes.reason, 'unavailable');

  // 3. Query error must fail closed without claiming success
  const errRes = await validateChatbotProductStock(
    cachedProduct,
    async () => {
      throw new Error('Network error');
    },
    true
  );
  assert.equal(errRes.ok, false);
  assert.equal(errRes.reason, 'validation_error');

  // 4. Live active & in-stock product returns updated DB record
  const freshRes = await validateChatbotProductStock(
    cachedProduct,
    async () => [{ ...cachedProduct, price: 590, stock: 4 }],
    true
  );
  assert.equal(freshRes.ok, true);
  assert.equal(freshRes.product?.price, 590);
  assert.equal(freshRes.product?.stock, 4);
});
