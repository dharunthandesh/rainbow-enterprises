import crypto from 'node:crypto';
import type { DistributedRateLimitStore } from '@/lib/security/rate-limit';

export const RECOVERY_COOKIE_NAME = 'rb_pw_recovery';
export const RECOVERY_COOKIE_MAX_AGE_SECONDS = 15 * 60; // 15 minutes
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class RecoveryReplayStoreError extends Error {
  readonly code = 'RECOVERY_REPLAY_STORE_UNAVAILABLE';

  constructor(message = 'Recovery replay protection store is unavailable.') {
    super(message);
    this.name = 'RecoveryReplayStoreError';
  }
}

export interface VerifiedRecoveryTokenPayload {
  userId: string;
  sessionId: string | null;
  nonce: string;
  exp: number;
}

export function getRecoveryCookieSecret(): string {
  if (typeof window !== 'undefined') {
    throw new Error('SECURITY VIOLATION: Recovery signing secret cannot be accessed in browser.');
  }
  const secret = (process.env.AUTH_RECOVERY_SECRET || process.env.CHECKOUT_RETRY_SECRET || '').trim();
  if (!secret || secret.length < 32) {
    throw new Error('Server auth recovery signing secret is not configured.');
  }
  return secret;
}

function hmacHex(secret: string, payload: string): string {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (!/^[0-9a-f]+$/i.test(a) || !/^[0-9a-f]+$/i.test(b) || a.length !== b.length) {
    return false;
  }
  const bufA = Buffer.from(a.toLowerCase(), 'hex');
  const bufB = Buffer.from(b.toLowerCase(), 'hex');
  if (bufA.length === 0 || bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function getRecoveryCookieOptions(
  isProduction: boolean = process.env.NODE_ENV === 'production'
) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: isProduction,
    path: '/api/auth/recovery-status',
    maxAge: RECOVERY_COOKIE_MAX_AGE_SECONDS,
  };
}

function decodeJwtPayload(accessToken: string | undefined | null): Record<string, unknown> | null {
  if (!accessToken || typeof accessToken !== 'string') {
    return null;
  }
  const parts = accessToken.split('.');
  if (parts.length !== 3 || !parts[1]) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Extracts Supabase Auth's `session_id` claim from an access token JWT when present.
 */
export function extractSessionIdFromJwt(accessToken: string | undefined | null): string | null {
  const payload = decodeJwtPayload(accessToken);
  if (!payload || typeof payload.session_id !== 'string') {
    return null;
  }
  const trimmed = payload.session_id.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Extracts JWT `exp` (Unix seconds) so session replay retention outlives the active JWT.
 */
export function extractExpFromJwt(accessToken: string | undefined | null): number | null {
  const payload = decodeJwtPayload(accessToken);
  if (!payload || typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
    return null;
  }
  return Math.floor(payload.exp);
}

export function computeSessionReplayTtlSeconds(
  accessToken: string | undefined | null,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): number {
  const minRetention = 24 * 60 * 60; // 24 hours minimum so replay guard outlives standard recovery sessions
  const maxRetention = 7 * 24 * 60 * 60;
  const jwtExp = extractExpFromJwt(accessToken);
  const jwtRemainingPlusBuffer = jwtExp ? Math.max(0, jwtExp - nowSeconds) + 3600 : minRetention;
  return Math.min(maxRetention, Math.max(minRetention, RECOVERY_COOKIE_MAX_AGE_SECONDS, jwtRemainingPlusBuffer));
}

/**
 * Parses Supabase JWT `amr` (Authentication Methods References) claim safely.
 * Returns true only when the token contains an explicit `recovery` authentication method.
 */
export function sessionHasRecoveryAmr(accessToken: string | undefined | null): boolean {
  const payload = decodeJwtPayload(accessToken);
  if (!payload || !Array.isArray(payload.amr)) {
    return false;
  }
  return payload.amr.some((entry) =>
    typeof entry === 'string'
      ? entry.toLowerCase() === 'recovery'
      : Boolean(
          entry &&
            typeof entry === 'object' &&
            typeof (entry as { method?: unknown }).method === 'string' &&
            String((entry as { method: string }).method).toLowerCase() === 'recovery'
        )
  );
}

/**
 * Creates an HMAC-signed password recovery cookie bound to the verified user, Supabase session ID,
 * unique anti-replay nonce, and server-enforced 15-minute expiry.
 */
export function createSignedRecoveryCookieValue(
  params: {
    userId: string;
    sessionId?: string | null;
    nonce?: string;
    nowSeconds?: number;
  },
  secret: string
): string {
  const nowSeconds = Math.floor(params.nowSeconds ?? Math.floor(Date.now() / 1000));
  const payload: VerifiedRecoveryTokenPayload = {
    userId: params.userId.trim().toLowerCase(),
    sessionId: params.sessionId ? sha256Hex(params.sessionId.trim()) : null,
    nonce: (params.nonce || crypto.randomUUID()).toLowerCase(),
    exp: nowSeconds + RECOVERY_COOKIE_MAX_AGE_SECONDS,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = hmacHex(secret, `pw-recovery:${encoded}`);
  return `${encoded}.${sig}`;
}

export function parseAndVerifyRecoveryCookieValue(
  rawCookie: string | undefined | null,
  expected: {
    userId: string;
    sessionId?: string | null;
  },
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): VerifiedRecoveryTokenPayload | null {
  if (!rawCookie || typeof rawCookie !== 'string') {
    return null;
  }
  const parts = rawCookie.trim().split('.');
  if (parts.length !== 2) {
    return null;
  }
  const [encodedPayload, providedHex] = parts;
  if (!encodedPayload || providedHex.length !== 64) {
    return null;
  }

  const expectedHex = hmacHex(secret, `pw-recovery:${encodedPayload}`);
  if (!constantTimeHexEqual(expectedHex, providedHex)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encodedPayload, 'base64url').toString('utf8')
    ) as VerifiedRecoveryTokenPayload;

    if (
      !parsed ||
      typeof parsed.userId !== 'string' ||
      !UUID_REGEX.test(parsed.userId) ||
      parsed.userId !== expected.userId.trim().toLowerCase() ||
      typeof parsed.nonce !== 'string' ||
      !UUID_REGEX.test(parsed.nonce) ||
      typeof parsed.exp !== 'number' ||
      !Number.isSafeInteger(parsed.exp) ||
      parsed.exp <= nowSeconds
    ) {
      return null;
    }

    // Bind strictly to current session ID whenever either the cookie or caller carries a session ID
    if (parsed.sessionId !== null || expected.sessionId) {
      const expectedHash = expected.sessionId ? sha256Hex(expected.sessionId.trim()) : null;
      if (!parsed.sessionId || !expectedHash || parsed.sessionId !== expectedHash) {
        return null;
      }
    }

    return parsed;
  } catch {
    return null;
  }
}

export function verifySignedRecoveryCookieValue(
  rawCookie: string | undefined | null,
  expectedUserId: string,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
  expectedSessionId?: string | null
): boolean {
  return Boolean(
    parseAndVerifyRecoveryCookieValue(
      rawCookie,
      { userId: expectedUserId, sessionId: expectedSessionId },
      secret,
      nowSeconds
    )
  );
}

export function buildSessionReplayKeyHash(userId: string, sessionId: string): string {
  return sha256Hex(`recovery-session:${userId.trim().toLowerCase()}:${sessionId.trim()}`);
}

async function checkNonceConsumedSafe(params: {
  replayStore?: DistributedRateLimitStore | null;
  requireReplayStore?: boolean;
  hashes: string[];
  nowMs: number;
}): Promise<boolean> {
  const hasChecker = Boolean(
    params.replayStore?.isAnyNonceConsumed || params.replayStore?.isNonceConsumed
  );
  if (!hasChecker) {
    if (params.requireReplayStore) {
      throw new RecoveryReplayStoreError('Durable recovery replay check store is not configured.');
    }
    return false;
  }

  try {
    if (params.replayStore?.isAnyNonceConsumed) {
      return await params.replayStore.isAnyNonceConsumed(params.hashes, params.nowMs);
    }
    for (const hash of params.hashes) {
      const consumed = await params.replayStore!.isNonceConsumed!(hash, params.nowMs);
      if (consumed) {
        return true;
      }
    }
    return false;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Replay store read failed';
    throw new RecoveryReplayStoreError(message);
  }
}

export async function isVerifiedRecoverySession(params: {
  verifiedUserId: string | null | undefined;
  accessToken?: string | null;
  rawRecoveryCookie?: string | null;
  secret?: string | null;
  replayStore?: DistributedRateLimitStore | null;
  requireReplayStore?: boolean;
  nowSeconds?: number;
}): Promise<boolean> {
  if (!params.verifiedUserId || !params.rawRecoveryCookie || !params.secret) {
    return false;
  }

  const nowSec = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const nowMs = nowSec * 1000;
  const sessionId = extractSessionIdFromJwt(params.accessToken);
  const parsedCookie = parseAndVerifyRecoveryCookieValue(
    params.rawRecoveryCookie,
    { userId: params.verifiedUserId, sessionId },
    params.secret,
    nowSec
  );

  if (!parsedCookie || !sessionId) {
    return false;
  }

  // If access token carries JWT AMR claims, also require recovery provenance (`amr: recovery`).
  const jwtPayload = decodeJwtPayload(params.accessToken);
  if (jwtPayload && Array.isArray(jwtPayload.amr) && !sessionHasRecoveryAmr(params.accessToken)) {
    return false;
  }

  const hashesToCheck: string[] = [sha256Hex(parsedCookie.nonce)];
  if (sessionId) {
    hashesToCheck.push(buildSessionReplayKeyHash(params.verifiedUserId, sessionId));
  }

  const consumed = await checkNonceConsumedSafe({
    replayStore: params.replayStore,
    requireReplayStore: params.requireReplayStore,
    hashes: hashesToCheck,
    nowMs,
  });
  return !consumed;
}

export async function invalidateRecoveryNonce(params: {
  rawRecoveryCookie: string | undefined | null;
  expectedUserId: string | null | undefined;
  expectedSessionId?: string | null;
  accessToken?: string | null;
  secret: string | null;
  replayStore?: DistributedRateLimitStore | null;
  requireReplayStore?: boolean;
  nowSeconds?: number;
}): Promise<boolean> {
  if (!params.expectedUserId) {
    return false;
  }

  const nowSeconds = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const nowMs = nowSeconds * 1000;
  const parsed =
    params.rawRecoveryCookie && params.secret
      ? parseAndVerifyRecoveryCookieValue(
          params.rawRecoveryCookie,
          { userId: params.expectedUserId, sessionId: params.expectedSessionId },
          params.secret,
          nowSeconds
        )
      : null;

  if (!parsed && !params.expectedSessionId) {
    return false;
  }

  const hasAtomicPair = Boolean(params.replayStore?.consumeNoncePairOnce);
  const hasSingle = Boolean(params.replayStore?.consumeNonceOnce);

  if (!hasAtomicPair && !hasSingle) {
    if (params.requireReplayStore) {
      throw new RecoveryReplayStoreError('Durable recovery nonce consumption store is not configured.');
    }
    return Boolean(parsed);
  }

  const entries: Array<{ hash: string; ttlSeconds: number }> = [];
  if (parsed) {
    entries.push({
      hash: sha256Hex(parsed.nonce),
      ttlSeconds: Math.max(1, parsed.exp - nowSeconds),
    });
  }
  if (params.expectedSessionId) {
    entries.push({
      hash: buildSessionReplayKeyHash(params.expectedUserId, params.expectedSessionId),
      ttlSeconds: computeSessionReplayTtlSeconds(params.accessToken, nowSeconds),
    });
  }

  try {
    if (params.replayStore?.consumeNoncePairOnce) {
      return await params.replayStore.consumeNoncePairOnce(entries, nowMs);
    }

    // Fallback for custom single-method stores in tests
    for (const entry of entries) {
      const ok = await params.replayStore!.consumeNonceOnce!(entry.hash, entry.ttlSeconds, nowMs);
      if (!ok) return false;
    }
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Replay store write failed';
    throw new RecoveryReplayStoreError(message);
  }
}

/**
 * Atomically verifies an active recovery session and consumes BOTH its cookie nonce and
 * session replay hash in a single transaction before password update execution.
 */
export async function consumeRecoveryAuthorization(params: {
  verifiedUserId: string | null | undefined;
  accessToken?: string | null;
  rawRecoveryCookie?: string | null;
  secret?: string | null;
  replayStore?: DistributedRateLimitStore | null;
  requireReplayStore?: boolean;
  nowSeconds?: number;
}): Promise<boolean> {
  const verified = await isVerifiedRecoverySession(params);
  if (!verified || !params.verifiedUserId) {
    return false;
  }

  const sessionId = extractSessionIdFromJwt(params.accessToken);
  if (!sessionId) {
    return false;
  }
  return invalidateRecoveryNonce({
    rawRecoveryCookie: params.rawRecoveryCookie,
    expectedUserId: params.verifiedUserId,
    expectedSessionId: sessionId,
    accessToken: params.accessToken,
    secret: params.secret ?? null,
    replayStore: params.replayStore,
    requireReplayStore: params.requireReplayStore,
    nowSeconds: params.nowSeconds,
  });
}
