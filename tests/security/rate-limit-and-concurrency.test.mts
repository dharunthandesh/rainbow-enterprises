import test from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  ENDPOINT_RATE_LIMIT_POLICIES,
  buildRateLimitKeyHash,
  createEndpointRateLimiter,
  createSupabaseRateLimitStore,
  createTestInMemoryRateLimitStore,
  createUpstashRedisRateLimitStore,
  enforceEndpointRateLimit,
  extractTrustedClientIp,
} from '@/lib/security/rate-limit';
import { handleOrderTrackPost } from '@/lib/account/orders';
import {
  AdminProductError,
  handleAdminProductPatch,
  updateAdminProduct,
  updatedAtMatches,
} from '@/lib/admin/products';
import { encodePublicAssetPath } from '@/lib/products';

test('extractTrustedClientIp rejects spoofed headers and trusts only configured platform proxy headers', () => {
  const makeHeaders = (map: Record<string, string>) => ({
    get(name: string) {
      return map[name.toLowerCase()] ?? null;
    },
  });

  // Without trusted proxy configuration (`none`), ALL forwarding headers are ignored cleanly (prevents IP spoofing bypass)
  assert.equal(
    extractTrustedClientIp(
      makeHeaders({
        'x-real-ip': '198.51.100.55',
        'cf-connecting-ip': '198.51.100.66',
        'x-forwarded-for': '9.9.9.9, 8.8.8.8',
        'x-vercel-forwarded-for': '203.0.113.42',
      }),
      { env: {} }
    ),
    null
  );

  // Under Vercel edge (`VERCEL=1`), prefers x-vercel-forwarded-for and ignores spoofable XFF/CF headers
  assert.equal(
    extractTrustedClientIp(
      makeHeaders({
        'x-forwarded-for': '9.9.9.9, 8.8.8.8',
        'cf-connecting-ip': '1.2.3.4',
        'x-vercel-forwarded-for': '203.0.113.42',
      }),
      { env: { VERCEL: '1' } }
    ),
    '203.0.113.42'
  );

  // Under Cloudflare proxy mode, trusts only cf-connecting-ip
  assert.equal(
    extractTrustedClientIp(
      makeHeaders({
        'x-forwarded-for': '9.9.9.9',
        'cf-connecting-ip': '198.51.100.88',
      }),
      { env: { RATE_LIMIT_TRUSTED_PROXY: 'cloudflare' } }
    ),
    '198.51.100.88'
  );

  // Under explicit reverse_proxy mode, uses x-real-ip or rightmost proxy-appended IP
  assert.equal(
    extractTrustedClientIp(
      makeHeaders({
        'x-forwarded-for': '127.0.0.1, 198.51.100.77',
      }),
      { env: { RATE_LIMIT_TRUSTED_PROXY: 'reverse_proxy' } }
    ),
    '198.51.100.77'
  );

  assert.equal(
    extractTrustedClientIp(makeHeaders({ 'x-forwarded-for': 'not-an-ip' }), {
      env: { RATE_LIMIT_TRUSTED_PROXY: 'reverse_proxy' },
    }),
    null
  );

  const hash = buildRateLimitKeyHash({
    policyId: 'coupon_validate',
    identifier: 'customer@example.com',
    salt: 'test-salt',
  });
  assert.equal(hash.length, 64);
  assert.equal(hash.includes('customer@example.com'), false);
});

test('createSupabaseRateLimitStore delegates atomic counters and recovery nonces to Supabase RPCs', async () => {
  const calls: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const fakeAdmin = {
    async rpc(fn: string, args: Record<string, unknown>) {
      calls.push({ fn, args });
      if (fn === 'check_rate_limit_atomic') {
        return { data: [{ allowed: true, remaining: 14, retry_after_seconds: 60 }], error: null };
      }
      if (fn === 'consume_recovery_pair_atomic') {
        const pairCalls = calls.filter((c) => c.fn === fn).length;
        return { data: pairCalls === 1 || pairCalls === 3, error: null };
      }
      if (fn === 'is_recovery_pair_consumed') {
        return { data: true, error: null };
      }
      return { data: null, error: { message: 'Unknown RPC' } };
    },
  } as unknown as SupabaseClient;

  const store = createSupabaseRateLimitStore(fakeAdmin);
  const rl = await store.incrementAndCheck({
    keyHash: 'a'.repeat(64),
    limit: 15,
    windowSeconds: 60,
  });
  assert.equal(rl.allowed, true);
  assert.equal(rl.remaining, 14);

  const firstConsume = await store.consumeNonceOnce?.('b'.repeat(64), 900);
  const replayConsume = await store.consumeNonceOnce?.('b'.repeat(64), 900);
  const pairConsume = await store.consumeNoncePairOnce?.([
    { hash: 'c'.repeat(64), ttlSeconds: 900 },
    { hash: 'd'.repeat(64), ttlSeconds: 86400 },
  ]);
  const consumedCheck = await store.isAnyNonceConsumed?.(['c'.repeat(64), 'd'.repeat(64)]);
  assert.equal(firstConsume, true);
  assert.equal(replayConsume, false);
  assert.equal(pairConsume, true);
  assert.equal(consumedCheck, true);
});

test('distributed rate limiting enforces 429 + Retry-After, window reset, fail-open, and fail-closed modes', async () => {
  const store = createTestInMemoryRateLimitStore();
  const baseTime = 1_700_000_000_000;
  const tightPolicy = {
    ...ENDPOINT_RATE_LIMIT_POLICIES.couponValidate,
    limit: 2,
    windowSeconds: 60,
  };

  const first = await enforceEndpointRateLimit({
    store,
    policy: tightPolicy,
    identifier: '203.0.113.10',
    nowMs: baseTime,
  });
  assert.equal(first.allowed, true);

  const second = await enforceEndpointRateLimit({
    store,
    policy: tightPolicy,
    identifier: '203.0.113.10',
    nowMs: baseTime + 5_000,
  });
  assert.equal(second.allowed, true);

  const third = await enforceEndpointRateLimit({
    store,
    policy: tightPolicy,
    identifier: '203.0.113.10',
    nowMs: baseTime + 10_000,
  });
  assert.equal(third.allowed, false);
  if (!third.allowed) {
    assert.equal(third.status, 429);
    assert.ok(Number(third.headers['Retry-After']) >= 1);
    assert.equal(third.headers['Cache-Control'], 'no-store');
  }

  // Next window recovers cleanly
  const nextWindow = await enforceEndpointRateLimit({
    store,
    policy: tightPolicy,
    identifier: '203.0.113.10',
    nowMs: baseTime + 65_000,
  });
  assert.equal(nextWindow.allowed, true);

  // Failing backend obeys fail-open vs fail-closed policy
  const failingStore = {
    async incrementAndCheck() {
      throw new Error('Redis timeout');
    },
  };

  const failOpenRes = await enforceEndpointRateLimit({
    store: failingStore,
    policy: ENDPOINT_RATE_LIMIT_POLICIES.checkoutValidate,
    identifier: '203.0.113.10',
  });
  assert.equal(failOpenRes.allowed, true);

  const failClosedRes = await enforceEndpointRateLimit({
    store: failingStore,
    policy: ENDPOINT_RATE_LIMIT_POLICIES.authRecoveryStatus,
    identifier: '203.0.113.10',
  });
  assert.equal(failClosedRes.allowed, false);
  if (!failClosedRes.allowed) {
    assert.equal(failClosedRes.status, 503);
  }

  // Guest credential tracking stays disabled (503) when limiter is absent, and enforces 429 when supplied
  const disabledTrack = await handleOrderTrackPost({
    getVerifiedUserId: async () => null,
    getServerClient: async () => ({} as SupabaseClient),
    getAdminClient: () => ({} as SupabaseClient),
    rateLimiter: null,
    guestTrackingEnabled: false,
    body: { orderNumber: 'RWB-1', email: 'a@b.com', phone: '9876543210' },
  });
  assert.equal(disabledTrack.status, 503);

  const upstashStore = createUpstashRedisRateLimitStore({
    url: 'https://mock-upstash.example',
    token: 'secret-token',
    fetchImpl: (async () =>
      new Response(JSON.stringify([{ result: 3 }, { result: 1 }, { result: 45 }]), {
        status: 200,
      })) as typeof fetch,
  });
  const upstashDecision = await upstashStore.incrementAndCheck({
    keyHash: 'a'.repeat(64),
    limit: 2,
    windowSeconds: 60,
  });
  assert.equal(upstashDecision.allowed, false);
  assert.equal(upstashDecision.retryAfterSeconds, 45);
  assert.ok(createEndpointRateLimiter(upstashStore, ENDPOINT_RATE_LIMIT_POLICIES.orderTrackGuest));

  let capturedPipelineBody: unknown = null;
  const upstashPairStore = createUpstashRedisRateLimitStore({
    url: 'https://mock-upstash.example',
    token: 'secret-token',
    fetchImpl: (async (_url, init) => {
      capturedPipelineBody = JSON.parse(String(init?.body || '[]'));
      return new Response(JSON.stringify([{ result: 1 }]), { status: 200 });
    }) as typeof fetch,
  });
  const sharedKey = 'f'.repeat(64);
  assert.equal(
    await upstashPairStore.consumeNoncePairOnce?.([
      { hash: sharedKey, ttlSeconds: 900 },
      { hash: sharedKey, ttlSeconds: 86400 },
    ]),
    true
  );
  const evalArgs = (capturedPipelineBody as Array<unknown[]>)[0];
  assert.equal(evalArgs[0], 'EVAL');
  assert.equal(evalArgs[2], 1); // deduplicated to 1 unique Redis key
  assert.equal(evalArgs[3], `nonce:${sharedKey}`);
  assert.equal(evalArgs[4], 86400); // greater TTL retained
});

test('admin product updates reject blind/stale stock overwrites with 409 CONCURRENCY_CONFLICT and preserve inactive status', async () => {
  const PROD_ID = 'd0000000-0000-0000-0000-000000000014';
  const CAT_ID = 'c0000000-0000-0000-0000-000000000001';

  const productRow: Record<string, unknown> = {
    id: PROD_ID,
    category_id: CAT_ID,
    name: 'Gingelly Oil',
    slug: 'gingelly-oil-250ml',
    description: 'Traditional oil',
    price: 250,
    original_price: 288,
    weight: '250ml',
    stock: 10,
    is_featured: false,
    is_active: false, // deactivated by admin
    image_url: '/products/gingelly.png',
    images: ['/products/gingelly.png'],
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-12-20T10:00:00.000Z',
  };

  let simulateConcurrentCheckoutDuringUpdate = false;

  const mockClient = {
    from() {
      const eqFilters: Array<[string, unknown]> = [];
      let updatePayload: Record<string, unknown> | null = null;
      const builder = {
        select() {
          return builder;
        },
        eq(col: string, val: unknown) {
          eqFilters.push([col, val]);
          return builder;
        },
        neq() {
          return builder;
        },
        ilike() {
          return builder;
        },
        limit() {
          return builder;
        },
        update(payload: Record<string, unknown>) {
          updatePayload = payload;
          return builder;
        },
        async maybeSingle() {
          if (updatePayload && simulateConcurrentCheckoutDuringUpdate) {
            // Simulate concurrent checkout decrement right before conditional UPDATE runs
            productRow.stock = 8;
            productRow.updated_at = '2026-12-20T10:01:00.000Z';
            simulateConcurrentCheckoutDuringUpdate = false;
          }
          const matches = eqFilters.every(([col, val]) => String(productRow[col]) === String(val));
          if (!matches) {
            return { data: null, error: null };
          }
          if (updatePayload) {
            Object.assign(productRow, updatePayload, {
              updated_at: '2026-12-20T10:02:00.000Z',
            });
          }
          return { data: { ...productRow }, error: null };
        },
      };
      return builder;
    },
  } as unknown as SupabaseClient;

  // 1. Blind stock update without concurrency token is rejected (400)
  await assert.rejects(
    () => updateAdminProduct(mockClient, PROD_ID, { stock: 25 }),
    (err) => err instanceof AdminProductError && err.statusCode === 400 && err.code === 'CONCURRENCY_TOKEN_REQUIRED'
  );
  assert.equal(productRow.stock, 10);

  // 2. Concurrent checkout changes stock 10 -> 9 after admin opened form -> stale PATCH returns 409 with currentProduct
  productRow.stock = 9;
  productRow.updated_at = '2026-12-20T10:00:30.000Z';

  const stalePatch = await handleAdminProductPatch(
    PROD_ID,
    {
      stock: 50,
      expectedUpdatedAt: '2026-12-20T10:00:00.000Z',
      expectedStock: 10,
    },
    {
      verifyAdmin: async () => ({ status: 'authorized' }),
      getAdminClient: () => mockClient,
    }
  );
  assert.equal(stalePatch.status, 409);
  assert.equal(stalePatch.body.code, 'CONCURRENCY_CONFLICT');
  assert.equal((stalePatch.body.currentProduct as { stock: number }).stock, 9);
  assert.equal(productRow.stock, 9);

  // 3. In-flight race between SELECT and conditional UPDATE fails closed with 409
  simulateConcurrentCheckoutDuringUpdate = true;
  const racePatch = await handleAdminProductPatch(
    PROD_ID,
    {
      stock: 30,
      expectedUpdatedAt: '2026-12-20T10:00:30.000Z',
      expectedStock: 9,
    },
    {
      verifyAdmin: async () => ({ status: 'authorized' }),
      getAdminClient: () => mockClient,
    }
  );
  assert.equal(racePatch.status, 409);
  assert.equal(racePatch.body.code, 'CONCURRENCY_CONFLICT');
  assert.equal((racePatch.body.currentProduct as { stock: number }).stock, 8);
  assert.equal(productRow.stock, 8);

  // 4. Refresh with current values succeeds cleanly and preserves inactive status + unrelated fields
  const refreshedOk = await handleAdminProductPatch(
    PROD_ID,
    {
      stock: 15,
      expectedUpdatedAt: '2026-12-20T10:01:00.000Z',
      expectedStock: 8,
    },
    {
      verifyAdmin: async () => ({ status: 'authorized' }),
      getAdminClient: () => mockClient,
    }
  );
  assert.equal(refreshedOk.status, 200);
  const updated = refreshedOk.body.product as { stock: number; is_active: boolean; price: number };
  assert.equal(updated.stock, 15);
  assert.equal(updated.is_active, false);
  assert.equal(updated.price, 250);

  // 5. Microsecond-level PostgreSQL timestamps must not suffer Date.parse millisecond truncation
  assert.equal(
    updatedAtMatches('2026-12-20T10:00:00.123456Z', '2026-12-20T15:30:00.123456+05:30'),
    true
  );
  assert.equal(
    updatedAtMatches('2026-12-20T10:00:00.123456Z', '2026-12-20T10:00:00.123999Z'),
    false
  );

  // 6. Stale metadata PATCH without changing stock must also fail closed (409 CONCURRENCY_CONFLICT)
  const staleMetadataPatch = await handleAdminProductPatch(
    PROD_ID,
    {
      name: 'Renamed Oil',
      expectedUpdatedAt: '2026-12-20T10:01:00.000Z',
    },
    {
      verifyAdmin: async () => ({ status: 'authorized' }),
      getAdminClient: () => mockClient,
    }
  );
  assert.equal(staleMetadataPatch.status, 409);
  assert.equal(staleMetadataPatch.body.code, 'CONCURRENCY_CONFLICT');

  // 7. stock_version CAS: once column exists, stale expectedStockVersion fails (409) & valid version succeeds (incrementing only on stock change)
  productRow.stock_version = 4;
  const staleVersionPatch = await handleAdminProductPatch(
    PROD_ID,
    {
      stock: 20,
      expectedUpdatedAt: '2026-12-20T10:02:00.000Z',
      expectedStock: 15,
      expectedStockVersion: 3,
    },
    {
      verifyAdmin: async () => ({ status: 'authorized' }),
      getAdminClient: () => mockClient,
    }
  );
  assert.equal(staleVersionPatch.status, 409);
  assert.equal(staleVersionPatch.body.code, 'CONCURRENCY_CONFLICT');

  const validVersionPatch = await handleAdminProductPatch(
    PROD_ID,
    {
      stock: 20,
      expectedUpdatedAt: '2026-12-20T10:02:00.000Z',
      expectedStock: 15,
      expectedStockVersion: 4,
    },
    {
      verifyAdmin: async () => ({ status: 'authorized' }),
      getAdminClient: () => mockClient,
    }
  );
  assert.equal(validVersionPatch.status, 200);

  // Stock-only update with stock_version token (without expectedUpdatedAt) works cleanly
  productRow.stock_version = 5;
  const stockOnlyVersionPatch = await handleAdminProductPatch(
    PROD_ID,
    {
      stock: 22,
      expectedStockVersion: 5,
    },
    {
      verifyAdmin: async () => ({ status: 'authorized' }),
      getAdminClient: () => mockClient,
    }
  );
  assert.equal(stockOnlyVersionPatch.status, 200);

  // Stale full-product edit where inventory changed concurrently returns 409 and never overwrites stock
  productRow.stock_version = 6;
  productRow.stock = 19;
  productRow.updated_at = '2026-12-20T10:05:00.000Z';
  const staleFullForm = await handleAdminProductPatch(
    PROD_ID,
    {
      name: 'Gingelly Oil',
      price: 270,
      expectedUpdatedAt: '2026-12-20T10:02:00.000Z',
      expectedStockVersion: 5,
    },
    {
      verifyAdmin: async () => ({ status: 'authorized' }),
      getAdminClient: () => mockClient,
    }
  );
  assert.equal(staleFullForm.status, 409);
  assert.equal(staleFullForm.body.code, 'CONCURRENCY_CONFLICT');
  assert.equal(productRow.stock, 19);

  // encodePublicAssetPath handles & and spaces idempotently for local assets while leaving HTTP URLs untouched
  assert.equal(
    encodePublicAssetPath('/products/RAINBOW ENTERPRISES/16.Hygiene & Utility Products/HERBAL-TOOTH-POWDER.jpg'),
    '/products/RAINBOW%20ENTERPRISES/16.Hygiene%20%26%20Utility%20Products/HERBAL-TOOTH-POWDER.jpg'
  );
  assert.equal(
    encodePublicAssetPath(
      encodePublicAssetPath('/products/RAINBOW ENTERPRISES/13. Millets & Pulses/kodo millet.jpg')
    ),
    '/products/RAINBOW%20ENTERPRISES/13.%20Millets%20%26%20Pulses/kodo%20millet.jpg'
  );
  assert.equal(
    encodePublicAssetPath('/products/RAINBOW ENTERPRISES/13. Millets & Pulses/FOXTAIL-MILLET-300x300.jpg'),
    '/products/RAINBOW%20ENTERPRISES/13.%20Millets%20%26%20Pulses/FOXTAIL-MILLET-300x300.jpg'
  );
  assert.equal(encodePublicAssetPath('https://images.unsplash.com/photo-1'), 'https://images.unsplash.com/photo-1');
});
