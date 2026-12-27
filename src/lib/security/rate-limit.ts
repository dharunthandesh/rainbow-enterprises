import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

export type RateLimitFailureMode = 'fail-open' | 'fail-closed';

export interface EndpointRateLimitPolicy {
  id: string;
  limit: number;
  windowSeconds: number;
  failureMode: RateLimitFailureMode;
  description: string;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
  bypassedDueToBackendError?: boolean;
}

export interface DistributedRateLimitStore {
  incrementAndCheck(params: {
    keyHash: string;
    limit: number;
    windowSeconds: number;
    nowMs?: number;
  }): Promise<RateLimitDecision>;

  /**
   * Optional one-time token/nonce replay guard backed by the same distributed store.
   * Returns true if consumed now (first use), false if already consumed (replay).
   */
  consumeNonceOnce?(nonceHash: string, ttlSeconds: number, nowMs?: number): Promise<boolean>;
  isNonceConsumed?(nonceHash: string, nowMs?: number): Promise<boolean>;

  /**
   * Atomically checks & consumes multiple linked replay hashes (e.g., cookie nonce + session hash)
   * in a single store transaction so neither is partially consumed if the other already exists.
   */
  consumeNoncePairOnce?(
    entries: Array<{ hash: string; ttlSeconds: number }>,
    nowMs?: number
  ): Promise<boolean>;
  isAnyNonceConsumed?(hashes: string[], nowMs?: number): Promise<boolean>;
}

/**
 * Legacy-compatible endpoint limiter interface shared with src/lib/account/orders.ts.
 */
export interface DistributedRateLimiter {
  consume(key: string): Promise<{
    allowed: boolean;
    retryAfterSeconds?: number;
    headers?: Record<string, string>;
  }>;
}

export const ENDPOINT_RATE_LIMIT_POLICIES = {
  checkoutValidate: {
    id: 'checkout_validate',
    limit: 30,
    windowSeconds: 60,
    failureMode: 'fail-open',
    description: 'Server cart & pricing validation (generous per-minute allowance)',
  },
  guestSessionInit: {
    id: 'guest_session_init',
    limit: 15,
    windowSeconds: 600,
    failureMode: 'fail-open',
    description: 'New signed guest cookie issuance per caller IP hash',
  },
  couponValidate: {
    id: 'coupon_validate',
    limit: 12,
    windowSeconds: 300,
    failureMode: 'fail-open',
    description: 'Promo code verification throttle to deter code enumeration',
  },
  checkoutCreateOrder: {
    id: 'checkout_create_order',
    limit: 10,
    windowSeconds: 600,
    failureMode: 'fail-closed',
    description: 'Future Razorpay order initiation throttle per verified caller',
  },
  orderConfirmation: {
    id: 'order_confirmation',
    limit: 20,
    windowSeconds: 300,
    failureMode: 'fail-open',
    description: 'Order confirmation receipt lookups',
  },
  orderTrackAuth: {
    id: 'order_track_auth',
    limit: 30,
    windowSeconds: 300,
    failureMode: 'fail-open',
    description: 'Authenticated customer order status lookups',
  },
  orderTrackGuest: {
    id: 'order_track_guest',
    limit: 10,
    windowSeconds: 900,
    failureMode: 'fail-closed',
    description: 'Guest credential-based tracking (kept disabled unless durable store active)',
  },
  authRecoveryStatus: {
    id: 'auth_recovery_status',
    limit: 20,
    windowSeconds: 300,
    failureMode: 'fail-closed',
    description: 'Password recovery session verification polling/abuse protection',
  },
  futureRazorpayVerify: {
    id: 'razorpay_verify',
    limit: 15,
    windowSeconds: 300,
    failureMode: 'fail-open',
    description: 'Payment capture verification (generous to avoid blocking legitimate retries)',
  },
  adminPaymentRead: {
    id: 'admin_payment_read',
    limit: 60,
    windowSeconds: 60,
    failureMode: 'fail-open',
    description: 'Admin payment & refund ledger queries',
  },
  adminPaymentMutation: {
    id: 'admin_payment_mutation',
    limit: 20,
    windowSeconds: 300,
    failureMode: 'fail-closed',
    description: 'Admin refund initiation, reconciliation & unpaid cancellation mutations',
  },
} as const satisfies Record<string, EndpointRateLimitPolicy>;

const IPV4_OR_V6_BASIC = /^[0-9a-fA-F:.]{3,45}$/;

export type TrustedProxyMode = 'vercel' | 'cloudflare' | 'reverse_proxy' | 'none';

export function resolveTrustedProxyMode(
  env: Record<string, string | undefined> = process.env
): TrustedProxyMode {
  const configured = env.RATE_LIMIT_TRUSTED_PROXY?.trim().toLowerCase();
  if (
    configured === 'vercel' ||
    configured === 'cloudflare' ||
    configured === 'reverse_proxy' ||
    configured === 'none'
  ) {
    return configured;
  }
  if (env.VERCEL === '1') {
    return 'vercel';
  }
  return 'none';
}

/**
 * Extracts a trusted client IP strictly from platform-authenticated proxy headers.
 * Rejects spoofable `x-real-ip`, `cf-connecting-ip`, and `x-forwarded-for` headers
 * unless the runtime environment explicitly asserts an authenticated proxy layer.
 */
export function extractTrustedClientIp(
  headers: {
    get(name: string): string | null;
  },
  options?: {
    env?: Record<string, string | undefined>;
    trustedProxy?: TrustedProxyMode;
  }
): string | null {
  const proxyMode = options?.trustedProxy ?? resolveTrustedProxyMode(options?.env);

  if (proxyMode === 'vercel') {
    // Per Vercel documentation, Vercel overwrites x-vercel-forwarded-for, x-real-ip, and
    // x-forwarded-for from the verified client TCP connection when sitting in front of traffic.
    const vercelIp = headers.get('x-vercel-forwarded-for')?.trim();
    if (vercelIp) {
      const first = vercelIp.split(',')[0].trim();
      if (IPV4_OR_V6_BASIC.test(first)) return first;
    }
    if (headers.get('x-vercel-id')?.trim()) {
      const realIp = headers.get('x-real-ip')?.trim();
      if (realIp && IPV4_OR_V6_BASIC.test(realIp)) {
        return realIp;
      }
      const xff = headers.get('x-forwarded-for')?.trim();
      if (xff) {
        const first = xff.split(',')[0].trim();
        if (IPV4_OR_V6_BASIC.test(first)) return first;
      }
    }
    return null;
  }

  if (proxyMode === 'cloudflare') {
    const cfIp = headers.get('cf-connecting-ip')?.trim();
    if (cfIp && IPV4_OR_V6_BASIC.test(cfIp)) {
      return cfIp;
    }
    return null;
  }

  if (proxyMode === 'reverse_proxy') {
    const realIp = headers.get('x-real-ip')?.trim();
    if (realIp && IPV4_OR_V6_BASIC.test(realIp)) {
      return realIp;
    }
    const xff = headers.get('x-forwarded-for')?.trim();
    if (xff) {
      const parts = xff
        .split(',')
        .map((s) => s.trim())
        .filter((s) => IPV4_OR_V6_BASIC.test(s));
      if (parts.length > 0) {
        return parts[parts.length - 1];
      }
    }
    return null;
  }

  // Without an authenticated reverse proxy, never trust forwarding headers.
  return null;
}

/**
 * Derives a non-reversible SHA-256/HMAC bucket key so raw customer PII (IP, email, userId)
 * is never persisted inside Redis/PostgreSQL rate limit stores or error logs.
 */
export function buildRateLimitKeyHash(params: {
  policyId: string;
  identifier: string;
  salt?: string;
}): string {
  const normalized = params.identifier.trim().toLowerCase() || 'anonymous';
  const effectiveSalt = params.salt ?? process.env.CHECKOUT_RETRY_SECRET ?? 'rainbow-rate-limit';
  return crypto
    .createHmac('sha256', effectiveSalt)
    .update(`${params.policyId}:${normalized}`)
    .digest('hex');
}

export function buildRateLimitExceededResponse(retryAfterSeconds: number): {
  status: 429;
  body: Record<string, unknown>;
  headers: Record<string, string>;
} {
  const retry = Math.max(1, Math.ceil(retryAfterSeconds));
  return {
    status: 429,
    body: {
      code: 'RATE_LIMIT_EXCEEDED',
      error: 'Too many requests. Please wait a moment before trying again.',
      retryAfterSeconds: retry,
    },
    headers: {
      'Retry-After': String(retry),
      'Cache-Control': 'no-store',
    },
  };
}

export async function enforceEndpointRateLimit(params: {
  store: DistributedRateLimitStore | null | undefined;
  policy: EndpointRateLimitPolicy;
  identifier: string | null | undefined;
  salt?: string;
  nowMs?: number;
}): Promise<
  | { allowed: true; headers?: Record<string, string>; remaining?: number }
  | {
      allowed: false;
      status: 429 | 503;
      body: Record<string, unknown>;
      headers: Record<string, string>;
    }
> {
  if (!params.store) {
    // No external durable store wired yet -> allow except endpoints explicitly gated elsewhere (e.g. guest tracking).
    return { allowed: true };
  }

  const keyHash = buildRateLimitKeyHash({
    policyId: params.policy.id,
    identifier: params.identifier || 'unknown-caller',
    salt: params.salt,
  });

  try {
    const decision = await params.store.incrementAndCheck({
      keyHash,
      limit: params.policy.limit,
      windowSeconds: params.policy.windowSeconds,
      nowMs: params.nowMs,
    });

    if (!decision.allowed) {
      return {
        allowed: false,
        ...buildRateLimitExceededResponse(decision.retryAfterSeconds),
      };
    }

    return {
      allowed: true,
      remaining: decision.remaining,
      headers: {
        'X-RateLimit-Limit': String(decision.limit),
        'X-RateLimit-Remaining': String(Math.max(0, decision.remaining)),
      },
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Rate limit backend unavailable';
    console.error(`[RateLimit:${params.policy.id}] Backend failure:`, msg);

    if (params.policy.failureMode === 'fail-closed') {
      return {
        allowed: false,
        status: 503,
        body: {
          code: 'RATE_LIMIT_UNAVAILABLE',
          error: 'Security verification service temporarily unavailable. Please try again shortly.',
        },
        headers: {
          'Retry-After': '30',
          'Cache-Control': 'no-store',
        },
      };
    }

    return { allowed: true };
  }
}

export function createEndpointRateLimiter(
  store: DistributedRateLimitStore | null | undefined,
  policy: EndpointRateLimitPolicy
): DistributedRateLimiter | null {
  if (!store) return null;
  return {
    async consume(identifier: string) {
      const result = await enforceEndpointRateLimit({
        store,
        policy,
        identifier,
      });
      if (!result.allowed) {
        return {
          allowed: false,
          retryAfterSeconds: Number(result.headers['Retry-After'] || policy.windowSeconds),
          headers: result.headers,
        };
      }
      return { allowed: true, headers: result.headers };
    },
  };
}

/**
 * Provider Adapter 1: Upstash Redis REST fixed-window counter + replay nonce guard (zero npm packages).
 * Activated only when UPSTASH_REDIS_REST_URL & UPSTASH_REDIS_REST_TOKEN are explicitly configured.
 */
export function createUpstashRedisRateLimitStore(config: {
  url: string;
  token: string;
  fetchImpl?: typeof fetch;
}): DistributedRateLimitStore {
  const baseUrl = config.url.replace(/\/+$/, '');
  const f = config.fetchImpl ?? fetch;

  async function execPipeline(commands: Array<Array<string | number>>) {
    const res = await f(`${baseUrl}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(commands),
      cache: 'no-store',
    });
    if (!res.ok) {
      throw new Error(`Upstash REST returned HTTP ${res.status}`);
    }
    return (await res.json()) as Array<{ result?: unknown; error?: string }>;
  }

  return {
    async incrementAndCheck({ keyHash, limit, windowSeconds, nowMs = Date.now() }) {
      const bucket = Math.floor(nowMs / 1000 / windowSeconds);
      const redisKey = `rl:${keyHash}:${bucket}`;
      const results = await execPipeline([
        ['INCR', redisKey],
        ['EXPIRE', redisKey, windowSeconds + 5, 'NX'],
        ['TTL', redisKey],
      ]);

      const count = Number(results?.[0]?.result ?? 0);
      const ttl = Number(results?.[2]?.result ?? windowSeconds);
      if (!Number.isFinite(count) || count <= 0) {
        throw new Error('Unexpected Upstash INCR response.');
      }

      const retryAfterSeconds = ttl > 0 ? ttl : windowSeconds;
      const remaining = Math.max(0, limit - count);
      return {
        allowed: count <= limit,
        limit,
        remaining,
        retryAfterSeconds,
      };
    },

    async consumeNonceOnce(nonceHash: string, ttlSeconds: number) {
      const res = await execPipeline([['SET', `nonce:${nonceHash}`, '1', 'EX', Math.max(1, ttlSeconds), 'NX']]);
      return res?.[0]?.result === 'OK';
    },

    async isNonceConsumed(nonceHash: string) {
      const res = await execPipeline([['EXISTS', `nonce:${nonceHash}`]]);
      return Number(res?.[0]?.result ?? 0) > 0;
    },

    async consumeNoncePairOnce(entries) {
      const merged = new Map<string, number>();
      for (const entry of entries) {
        if (!entry.hash) continue;
        const ttl = Math.max(1, Math.floor(entry.ttlSeconds));
        merged.set(entry.hash, Math.max(merged.get(entry.hash) ?? 0, ttl));
      }
      if (merged.size === 0) return false;
      const luaScript = [
        'for i = 1, #KEYS do',
        "  if redis.call('EXISTS', KEYS[i]) == 1 then return 0 end",
        'end',
        'for i = 1, #KEYS do',
        "  redis.call('SET', KEYS[i], '1', 'EX', tonumber(ARGV[i]))",
        'end',
        'return 1',
      ].join('\n');
      const keys = Array.from(merged.keys()).map((h) => `nonce:${h}`);
      const ttls = Array.from(merged.values());
      const res = await execPipeline([['EVAL', luaScript, keys.length, ...keys, ...ttls]]);
      return Number(res?.[0]?.result ?? 0) === 1;
    },

    async isAnyNonceConsumed(hashes) {
      const valid = hashes.filter(Boolean);
      if (valid.length === 0) return false;
      const res = await execPipeline([['EXISTS', ...valid.map((h) => `nonce:${h}`)]]);
      return Number(res?.[0]?.result ?? 0) > 0;
    },
  };
}

/**
 * Provider Adapter 2: Supabase PostgreSQL atomic rate limit & recovery nonce RPC adapter.
 * Calls proposed SQL RPCs in `database/04_supabase_rate_limiting_and_nonces.sql`.
 */
export function createSupabaseRateLimitStore(
  adminClient: SupabaseClient
): DistributedRateLimitStore {
  return {
    async incrementAndCheck({ keyHash, limit, windowSeconds }) {
      const { data, error } = await adminClient.rpc('check_rate_limit_atomic', {
        p_key_hash: keyHash,
        p_limit: limit,
        p_window_seconds: windowSeconds,
      });

      if (error || !data) {
        throw new Error(error?.message || 'Supabase rate limit RPC failed.');
      }

      const row = Array.isArray(data) ? data[0] : data;
      return {
        allowed: Boolean(row.allowed),
        limit,
        remaining: Math.max(0, Number(row.remaining ?? 0)),
        retryAfterSeconds: Math.max(1, Number(row.retry_after_seconds ?? windowSeconds)),
      };
    },

    async consumeNonceOnce(nonceHash: string, ttlSeconds: number) {
      const { data, error } = await adminClient.rpc('consume_recovery_pair_atomic', {
        p_nonce_hash: nonceHash,
        p_session_hash: null,
        p_nonce_ttl_seconds: Math.max(1, Math.floor(ttlSeconds)),
        p_session_ttl_seconds: Math.max(1, Math.floor(ttlSeconds)),
      });

      if (error || typeof data !== 'boolean') {
        throw new Error(error?.message || 'Supabase recovery nonce consume RPC failed.');
      }

      return data;
    },

    async isNonceConsumed(nonceHash: string) {
      const { data, error } = await adminClient.rpc('is_recovery_pair_consumed', {
        p_nonce_hash: nonceHash,
        p_session_hash: null,
      });

      if (error || typeof data !== 'boolean') {
        throw new Error(error?.message || 'Supabase recovery nonce check RPC failed.');
      }

      return data;
    },

    async consumeNoncePairOnce(entries) {
      const nonceEntry = entries[0];
      const sessionEntry = entries[1];
      const { data, error } = await adminClient.rpc('consume_recovery_pair_atomic', {
        p_nonce_hash: nonceEntry?.hash ?? null,
        p_session_hash: sessionEntry?.hash ?? null,
        p_nonce_ttl_seconds: Math.max(1, Math.floor(nonceEntry?.ttlSeconds ?? 900)),
        p_session_ttl_seconds: Math.max(1, Math.floor(sessionEntry?.ttlSeconds ?? 86400)),
      });

      if (error || typeof data !== 'boolean') {
        throw new Error(error?.message || 'Supabase recovery pair consume RPC failed.');
      }

      return data;
    },

    async isAnyNonceConsumed(hashes) {
      const { data, error } = await adminClient.rpc('is_recovery_pair_consumed', {
        p_nonce_hash: hashes[0] ?? null,
        p_session_hash: hashes[1] ?? null,
      });

      if (error || typeof data !== 'boolean') {
        throw new Error(error?.message || 'Supabase recovery pair check RPC failed.');
      }

      return data;
    },
  };
}

/**
 * Resolves configured distributed store from environment ONLY when durable backend vars exist.
 * Returns null in production when not yet configured — never silently deploys per-instance memory limiting.
 */
export function resolveConfiguredDistributedRateLimitStore(params?: {
  adminClient?: SupabaseClient;
  getAdminClient?: () => SupabaseClient;
  env?: Record<string, string | undefined>;
}): DistributedRateLimitStore | null {
  const env = params?.env ?? process.env;
  const upstashUrl = env.UPSTASH_REDIS_REST_URL?.trim();
  const upstashToken = env.UPSTASH_REDIS_REST_TOKEN?.trim();

  if (upstashUrl && upstashToken) {
    return createUpstashRedisRateLimitStore({ url: upstashUrl, token: upstashToken });
  }

  if (env.SUPABASE_RATE_LIMIT_RPC_ENABLED === 'true') {
    const client = params?.adminClient ?? params?.getAdminClient?.();
    if (client) {
      return createSupabaseRateLimitStore(client);
    }
  }

  return null;
}

/**
 * Deterministic in-memory store strictly for local/Node automated unit testing.
 * Throws if constructed directly in Vercel production runtime.
 */
export function createTestInMemoryRateLimitStore(
  options: { allowInTestOnly?: boolean } = { allowInTestOnly: true }
): DistributedRateLimitStore {
  if (
    !options.allowInTestOnly ||
    (process.env.VERCEL_ENV === 'production' && process.env.NODE_ENV === 'production')
  ) {
    throw new Error('In-memory rate limit store must not be used in production.');
  }

  const buckets = new Map<string, { count: number; expiresAtMs: number }>();
  const nonces = new Map<string, number>();

  return {
    async incrementAndCheck({ keyHash, limit, windowSeconds, nowMs = Date.now() }) {
      const bucketId = Math.floor(nowMs / 1000 / windowSeconds);
      const mapKey = `${keyHash}:${bucketId}`;
      const existing = buckets.get(mapKey);
      const windowEndMs = (bucketId + 1) * windowSeconds * 1000;

      if (!existing || existing.expiresAtMs <= nowMs) {
        buckets.set(mapKey, { count: 1, expiresAtMs: windowEndMs });
        return {
          allowed: 1 <= limit,
          limit,
          remaining: Math.max(0, limit - 1),
          retryAfterSeconds: Math.max(1, Math.ceil((windowEndMs - nowMs) / 1000)),
        };
      }

      existing.count += 1;
      const retryAfterSeconds = Math.max(1, Math.ceil((existing.expiresAtMs - nowMs) / 1000));
      return {
        allowed: existing.count <= limit,
        limit,
        remaining: Math.max(0, limit - existing.count),
        retryAfterSeconds,
      };
    },

    async consumeNonceOnce(nonceHash: string, ttlSeconds: number, nowMs = Date.now()) {
      const exp = nonces.get(nonceHash);
      if (exp !== undefined && exp > nowMs) {
        return false;
      }
      nonces.set(nonceHash, nowMs + Math.max(1, ttlSeconds) * 1000);
      return true;
    },

    async isNonceConsumed(nonceHash: string, nowMs = Date.now()) {
      const exp = nonces.get(nonceHash);
      return exp !== undefined && exp > nowMs;
    },

    async consumeNoncePairOnce(entries, nowMs = Date.now()) {
      const merged = new Map<string, number>();
      for (const entry of entries) {
        if (!entry.hash) continue;
        const ttl = Math.max(1, Math.floor(entry.ttlSeconds));
        merged.set(entry.hash, Math.max(merged.get(entry.hash) ?? 0, ttl));
      }
      if (merged.size === 0) return false;
      for (const hash of merged.keys()) {
        const exp = nonces.get(hash);
        if (exp !== undefined && exp > nowMs) {
          return false;
        }
      }
      for (const [hash, ttl] of merged.entries()) {
        nonces.set(hash, nowMs + ttl * 1000);
      }
      return true;
    },

    async isAnyNonceConsumed(hashes, nowMs = Date.now()) {
      for (const hash of hashes) {
        const exp = nonces.get(hash);
        if (exp !== undefined && exp > nowMs) {
          return true;
        }
      }
      return false;
    },
  };
}
