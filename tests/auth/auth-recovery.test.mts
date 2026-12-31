import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  AUTH_NOTICE_EMAIL_CONFIRMED,
  GENERIC_FORGOT_PASSWORD_MESSAGE,
  classifyAuthConfirmationError,
  formatPasswordResetError,
  getRecoveryRedirectUrl,
  getSignupRedirectUrl,
  resolveAuthCallbackRedirect,
  resolveAuthSiteOrigin,
  sanitizeAuthRedirectPath,
  validatePasswordResetInput,
} from '@/lib/auth/redirect';
import {
  RECOVERY_COOKIE_NAME,
  RecoveryReplayStoreError,
  consumeRecoveryAuthorization,
  createSignedRecoveryCookieValue,
  extractSessionIdFromJwt,
  getRecoveryCookieOptions,
  invalidateRecoveryNonce,
  isVerifiedRecoverySession,
  sessionHasRecoveryAmr,
  verifySignedRecoveryCookieValue,
} from '@/lib/auth/recovery-cookie';
import { handleAuthCallbackGet } from '@/lib/auth/callback';
import { buildRobotsRules } from '@/app/robots';
import { createTestInMemoryRateLimitStore } from '@/lib/security/rate-limit';
import { isPreviewDeployment } from '@/lib/seo/site';
import { supabase } from '@/lib/supabase';
import { useAuth } from '@/store/useAuth';

test('sanitizeAuthRedirectPath accepts safe relative destinations and rejects open-redirect vectors', () => {
  const origin = 'https://rainbowenterprises.example';

  assert.equal(sanitizeAuthRedirectPath('/', origin), '/');
  assert.equal(sanitizeAuthRedirectPath('/dashboard', origin), '/dashboard');
  assert.equal(
    sanitizeAuthRedirectPath('/reset-password?error=recovery_link_invalid', origin),
    '/reset-password?error=recovery_link_invalid'
  );
  assert.equal(sanitizeAuthRedirectPath('/shop?category=oils#top', origin), '/shop?category=oils#top');

  const maliciousInputs = [
    null,
    undefined,
    '',
    '   ',
    ' /dashboard',
    '/dashboard ',
    '//evil.com',
    '///evil.com',
    '////evil.com/path',
    '/\\evil.com',
    '\\/evil.com',
    '\\evil.com',
    '/%2f/evil.com',
    '/%2Fevil.com',
    '/%5cevil.com',
    '%2f%2fevil.com',
    '%252f%252fevil.com',
    '/%09/evil.com',
    '/path\r\n//evil.com',
    '/@evil.com',
    '//user:pass@evil.com',
    'https://evil.com/dashboard',
    'http://evil.com',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    '/javascript:alert(1)',
    'evil.com/dashboard',
    '/%E0%A4%A', // malformed UTF-8 sequence
  ];

  for (const input of maliciousInputs) {
    assert.equal(
      sanitizeAuthRedirectPath(input, origin),
      '/',
      `Expected malicious/invalid redirect "${String(input)}" to sanitize to "/"`
    );
  }
});

test('resolveAuthCallbackRedirect enforces safe redirects and handles recovery links cleanly', async () => {
  const origin = 'http://localhost:3000';

  const maliciousNextUrl = new URL(
    `${origin}/auth/callback?code=valid-pkce-code&next=${encodeURIComponent('//evil.com/phish')}`
  );
  assert.equal(
    await resolveAuthCallbackRedirect(maliciousNextUrl, async () => ({ error: null })),
    `${origin}/`
  );

  const encodedBackslashUrl = new URL(
    `${origin}/auth/callback?code=valid-pkce-code&next=${encodeURIComponent('/\\evil.com')}`
  );
  assert.equal(
    await resolveAuthCallbackRedirect(encodedBackslashUrl, async () => ({ error: null })),
    `${origin}/`
  );

  const validRecoveryUrl = new URL(
    `${origin}/auth/callback?type=recovery&next=%2Freset-password&code=good-recovery-code`
  );
  assert.equal(
    await resolveAuthCallbackRedirect(validRecoveryUrl, async () => ({ error: null })),
    `${origin}/reset-password`
  );

  const expiredRecoveryUrl = new URL(
    `${origin}/auth/callback?type=recovery&next=%2Freset-password&code=expired-code`
  );
  assert.equal(
    await resolveAuthCallbackRedirect(expiredRecoveryUrl, async () => ({
      error: { message: 'otp_expired' },
    })),
    `${origin}/reset-password?error=recovery_link_invalid`
  );

  const missingCodeRecoveryUrl = new URL(
    `${origin}/auth/callback?type=recovery&next=%2Freset-password`
  );
  assert.equal(
    await resolveAuthCallbackRedirect(missingCodeRecoveryUrl, async () => ({ error: null })),
    `${origin}/reset-password?error=recovery_link_invalid`
  );

  const providerErrorRecoveryUrl = new URL(
    `${origin}/auth/callback?type=recovery&error=access_denied&error_code=otp_expired`
  );
  assert.equal(
    await resolveAuthCallbackRedirect(providerErrorRecoveryUrl, async () => ({ error: null })),
    `${origin}/reset-password?error=recovery_link_invalid`
  );
});

test('password recovery helpers enforce non-enumerating output and strong password validation', async () => {
  assert.equal(
    getRecoveryRedirectUrl('http://localhost:3000/'),
    'http://localhost:3000/auth/callback?type=recovery&next=%2Freset-password'
  );

  assert.equal(validatePasswordResetInput('', '').ok, false);
  assert.equal(validatePasswordResetInput('        ', '        ').ok, false);
  assert.equal(validatePasswordResetInput('1234567', '1234567').ok, false);
  assert.equal(validatePasswordResetInput('ValidPass1!', 'Mismatch1!').ok, false);
  assert.deepEqual(validatePasswordResetInput('StrongPass123!', 'StrongPass123!'), {
    ok: true,
    password: 'StrongPass123!',
  });

  assert.match(formatPasswordResetError(new Error('Token has expired or is invalid')), /expired/i);

  const mutableSupabase = supabase as unknown as Record<string, unknown>;
  const origAuth = mutableSupabase.auth;
  try {
    // Even if Supabase returns a soft non-rate-limit error, UI returns the same non-enumerating message
    mutableSupabase.auth = {
      resetPasswordForEmail: async () => ({
        data: {},
        error: null,
      }),
    };

    const okResult = await useAuth.getState().requestPasswordReset('customer@example.com');
    assert.equal(okResult.message, GENERIC_FORGOT_PASSWORD_MESSAGE);

    mutableSupabase.auth = {
      resetPasswordForEmail: async () => ({
        data: {},
        error: { message: 'User not found' },
      }),
    };

    const missingResult = await useAuth.getState().requestPasswordReset('nonexistent@example.com');
    assert.equal(missingResult.message, GENERIC_FORGOT_PASSWORD_MESSAGE);

    await assert.rejects(() => useAuth.getState().requestPasswordReset('bad-email'), /valid email/i);
  } finally {
    if (origAuth === undefined) {
      delete mutableSupabase.auth;
    } else {
      mutableSupabase.auth = origAuth;
    }
  }
});

test('useAuth guards against same-account rapid logout/relogin, overlapping logins, and stale profile updates', async () => {
  const prevState = useAuth.getState();
  const mutableSupabase = supabase as unknown as Record<string, unknown>;
  const origAuth = mutableSupabase.auth;
  const origFrom = mutableSupabase.from;

  try {
    useAuth.setState({
      user: {
        id: 'same-user-1',
        name: 'Initial Name',
        email: 'same@example.com',
        phone: '9876543210',
      },
      authSessionSeq: 10,
      isUpdatingProfile: false,
      isLoading: false,
    });

    // 1. Stale profile update when same user logs out and rapidly logs back in
    let releasePersist!: () => void;
    const persistGate = new Promise<void>((resolve) => {
      releasePersist = resolve;
    });

    mutableSupabase.from = () => ({
      update: () => ({
        eq: () => ({
          select: () => ({
            maybeSingle: async () => {
              await persistGate;
              return { data: { name: 'Stale Name', phone: '9876543210' }, error: null };
            },
          }),
        }),
      }),
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: {
              name: 'Fresh Relogin Name',
              email: 'same@example.com',
              phone: '9876543210',
              is_admin: false,
              created_at: '2026-01-01T00:00:00.000Z',
            },
            error: null,
          }),
        }),
      }),
    });

    const authStub = {
      signOut: async () => ({ error: null }),
      signInWithPassword: async () => ({
        data: {
          user: {
            id: 'same-user-1',
            email: 'same@example.com',
            created_at: '2026-01-01T00:00:00.000Z',
            user_metadata: {},
          },
          session: {},
        },
        error: null,
      }),
      updateUser: async () => ({ data: {}, error: null }),
    };
    mutableSupabase.auth = authStub;

    const staleProfilePromise = useAuth.getState().updateProfile({
      name: 'Stale Name',
      phone: '9876543210',
    });

    await useAuth.getState().logout();
    const seqAfterLogout = useAuth.getState().authSessionSeq;
    assert.equal(useAuth.getState().user, null);
    assert.ok(seqAfterLogout > 10);

    await useAuth.getState().login('same@example.com', 'Password123!');
    const seqAfterRelogin = useAuth.getState().authSessionSeq;
    assert.equal(useAuth.getState().user?.id, 'same-user-1');
    assert.equal(useAuth.getState().user?.name, 'Fresh Relogin Name');
    assert.ok(seqAfterRelogin > seqAfterLogout);

    // Release slow profile update from pre-logout session -> MUST reject cleanly and NOT overwrite relogin user!
    releasePersist();
    await assert.rejects(() => staleProfilePromise, /Account session changed/i);
    assert.equal(useAuth.getState().user?.name, 'Fresh Relogin Name');
    assert.equal(useAuth.getState().authSessionSeq, seqAfterRelogin);

    // 2. Overlapping login(A) followed immediately by logout() -> user MUST end signed out!
    let resolveSlowSignIn!: () => void;
    const signInGate = new Promise<void>((resolve) => {
      resolveSlowSignIn = resolve;
    });
    authStub.signInWithPassword = async () => {
      await signInGate;
      return {
        data: {
          user: {
            id: 'same-user-1',
            email: 'same@example.com',
            created_at: '2026-01-01T00:00:00.000Z',
            user_metadata: {},
          },
          session: {},
        },
        error: null,
      };
    };

    const pendingLogin = useAuth.getState().login('same@example.com', 'Password123!');
    const pendingLogout = useAuth.getState().logout();
    resolveSlowSignIn();

    await assert.rejects(() => pendingLogin, /superseded/i);
    await pendingLogout;
    assert.equal(useAuth.getState().user, null);
  } finally {
    if (origAuth === undefined) {
      delete mutableSupabase.auth;
    } else {
      mutableSupabase.auth = origAuth;
    }
    if (origFrom === undefined) {
      delete mutableSupabase.from;
    } else {
      mutableSupabase.from = origFrom;
    }
    useAuth.setState({
      user: prevState.user,
      authSessionSeq: prevState.authSessionSeq,
      isUpdatingProfile: prevState.isUpdatingProfile,
      isLoading: prevState.isLoading,
    });
  }
});

test('dashboard sessionKey isolation and UI checkout/reset-password guardrails are wired cleanly', () => {
  const dashboardSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/app/dashboard/page.tsx'),
    'utf8'
  );
  const checkoutSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/app/checkout/page.tsx'),
    'utf8'
  );
  const resetSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/app/reset-password/page.tsx'),
    'utf8'
  );

  assert.equal(dashboardSrc.includes('authSessionSeq'), true);
  assert.equal(dashboardSrc.includes('detailRequestSeqRef'), true);
  assert.equal(dashboardSrc.includes('key={sessionKey'), true);

  assert.equal(checkoutSrc.includes('Cash on Delivery (COD)'), false);
  assert.equal(checkoutSrc.includes('serverValidation?.onlinePaymentsAvailable === true'), true);
  assert.equal(checkoutSrc.includes('ONLINE_PAYMENTS_AVAILABLE = false'), false);
  assert.equal(checkoutSrc.includes('Place Cash on Delivery Order'), false);

  assert.equal(resetSrc.includes('confirmPasswordReset'), true);
  assert.equal(resetSrc.includes('recovery_link_invalid') || resetSrc.includes('errorCode'), true);
  assert.equal(resetSrc.includes('/api/auth/recovery-status'), true);
});

function makeJwtWithClaims(claims: Record<string, unknown>): string {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${h}.${p}.sig`;
}

test('recovery session verification distinguishes recovery sessions, binds session_id, blocks tampered type=recovery, and prevents replay', async () => {
  const secret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const userId = '11111111-1111-4111-8111-111111111111';
  const otherUserId = '22222222-2222-4222-8222-222222222222';
  const sessionA = 'aaaa1111-1111-4111-8111-111111111111';
  const sessionB = 'bbbb2222-2222-4222-8222-222222222222';
  const nowSec = Math.floor(Date.now() / 1000);

  const ordinaryPasswordToken = makeJwtWithClaims({
    sub: userId,
    session_id: sessionA,
    amr: [{ method: 'password', timestamp: nowSec }],
  });
  const recoveryAmrToken = makeJwtWithClaims({
    sub: userId,
    session_id: sessionA,
    amr: [{ method: 'recovery', timestamp: nowSec }],
  });
  const reloginOrdinaryToken = makeJwtWithClaims({
    sub: userId,
    session_id: sessionB,
    amr: [{ method: 'password', timestamp: nowSec + 10 }],
  });

  assert.equal(sessionHasRecoveryAmr(ordinaryPasswordToken), false);
  assert.equal(sessionHasRecoveryAmr(recoveryAmrToken), true);
  assert.equal(extractSessionIdFromJwt(recoveryAmrToken), sessionA);

  // 1. Tampered ?type=recovery on an ordinary authentication code MUST NOT mint recovery cookie
  const origin = 'https://confirmed-store.example.com';
  const tamperedCallback = await handleAuthCallbackGet(
    new URL(`${origin}/auth/callback?type=recovery&next=%2Freset-password&code=ordinary-code`),
    {
      exchangeCode: async () => ({
        error: null,
        userId,
        accessToken: ordinaryPasswordToken,
      }),
      getRecoverySecret: () => secret,
      isProduction: true,
    }
  );
  assert.equal(tamperedCallback.setRecoveryCookieValue, undefined);
  assert.equal(tamperedCallback.redirectUrl, `${origin}/reset-password?error=recovery_link_invalid`);

  // 2. Genuine recovery PKCE code exchange mints session-bound Secure HttpOnly cookie
  const genuineCallback = await handleAuthCallbackGet(
    new URL(`${origin}/auth/callback?type=recovery&next=%2Freset-password&code=real-recovery-code`),
    {
      exchangeCode: async () => ({
        error: null,
        userId,
        accessToken: recoveryAmrToken,
      }),
      getRecoverySecret: () => secret,
      isProduction: true,
    }
  );
  assert.ok(genuineCallback.setRecoveryCookieValue);
  assert.equal(genuineCallback.recoveryCookieOptions?.secure, true);
  assert.equal(genuineCallback.recoveryCookieOptions?.httpOnly, true);
  assert.equal(genuineCallback.recoveryCookieOptions?.sameSite, 'lax');
  assert.equal(genuineCallback.redirectUrl, `${origin}/reset-password`);

  // 3. Ordinary signed-in session without cookie MUST fail
  assert.equal(
    await isVerifiedRecoverySession({
      verifiedUserId: userId,
      accessToken: ordinaryPasswordToken,
      rawRecoveryCookie: null,
      secret,
      nowSeconds: nowSec,
    }),
    false
  );

  // 4. Valid cookie bound to userId + sessionA succeeds, while relogin sessionB or otherUserId FAILS
  const validCookie = createSignedRecoveryCookieValue(
    { userId, sessionId: sessionA, nowSeconds: nowSec },
    secret
  );
  assert.equal(verifySignedRecoveryCookieValue(validCookie, userId, secret, nowSec, sessionA), true);
  assert.equal(verifySignedRecoveryCookieValue(validCookie, userId, secret, nowSec, sessionB), false);
  assert.equal(verifySignedRecoveryCookieValue(validCookie, otherUserId, secret, nowSec, sessionA), false);

  assert.equal(
    await isVerifiedRecoverySession({
      verifiedUserId: userId,
      accessToken: reloginOrdinaryToken,
      rawRecoveryCookie: validCookie,
      secret,
      nowSeconds: nowSec,
    }),
    false
  );

  // 5. Replay protection: once consumed via invalidateRecoveryNonce, replay is rejected immediately
  const replayStore = createTestInMemoryRateLimitStore();
  const invalidated = await invalidateRecoveryNonce({
    rawRecoveryCookie: validCookie,
    expectedUserId: userId,
    expectedSessionId: sessionA,
    secret,
    replayStore,
    nowSeconds: nowSec,
  });
  assert.equal(invalidated, true);

  assert.equal(
    await isVerifiedRecoverySession({
      verifiedUserId: userId,
      accessToken: recoveryAmrToken,
      rawRecoveryCookie: validCookie,
      secret,
      replayStore,
      nowSeconds: nowSec,
    }),
    false
  );

  // Second replay attempt returns false (already consumed)
  assert.equal(
    await invalidateRecoveryNonce({
      rawRecoveryCookie: validCookie,
      expectedUserId: userId,
      expectedSessionId: sessionA,
      secret,
      replayStore,
      nowSeconds: nowSec,
    }),
    false
  );

  const opts = getRecoveryCookieOptions(true);
  assert.equal(RECOVERY_COOKIE_NAME, 'rb_pw_recovery');
  assert.equal(opts.secure, true);

  // 6. Concurrent submissions & cookie-less JWT replay fail closed; provider outages throw RecoveryReplayStoreError
  const concurrentStore = createTestInMemoryRateLimitStore();
  const concurrentCookie = createSignedRecoveryCookieValue(
    { userId, sessionId: sessionA, nowSeconds: nowSec },
    secret
  );
  const [firstClaim, secondClaim] = await Promise.all([
    consumeRecoveryAuthorization({
      verifiedUserId: userId,
      accessToken: recoveryAmrToken,
      rawRecoveryCookie: concurrentCookie,
      secret,
      replayStore: concurrentStore,
      requireReplayStore: true,
      nowSeconds: nowSec,
    }),
    consumeRecoveryAuthorization({
      verifiedUserId: userId,
      accessToken: recoveryAmrToken,
      rawRecoveryCookie: concurrentCookie,
      secret,
      replayStore: concurrentStore,
      requireReplayStore: true,
      nowSeconds: nowSec,
    }),
  ]);
  assert.equal([firstClaim, secondClaim].filter(Boolean).length, 1);

  // Once session is consumed, even stripping the cookie cannot allow the same session_id JWT to reset again
  assert.equal(
    await isVerifiedRecoverySession({
      verifiedUserId: userId,
      accessToken: recoveryAmrToken,
      rawRecoveryCookie: null,
      secret,
      replayStore: concurrentStore,
      requireReplayStore: true,
      nowSeconds: nowSec,
    }),
    false
  );

  // Missing durable replay store when required MUST throw instead of silently bypassing replay protection
  await assert.rejects(
    () =>
      isVerifiedRecoverySession({
        verifiedUserId: userId,
        accessToken: recoveryAmrToken,
        rawRecoveryCookie: concurrentCookie,
        secret,
        replayStore: null,
        requireReplayStore: true,
        nowSeconds: nowSec,
      }),
    (err) => err instanceof RecoveryReplayStoreError
  );

  // Provider outage on replay store fails closed cleanly
  await assert.rejects(
    () =>
      consumeRecoveryAuthorization({
        verifiedUserId: userId,
        accessToken: recoveryAmrToken,
        rawRecoveryCookie: concurrentCookie,
        secret,
        replayStore: {
          async incrementAndCheck() {
            throw new Error('down');
          },
          async isNonceConsumed() {
            throw new Error('Supabase outage');
          },
          async consumeNonceOnce() {
            throw new Error('Supabase outage');
          },
        },
        requireReplayStore: true,
        nowSeconds: nowSec,
      }),
    (err) => err instanceof RecoveryReplayStoreError
  );

  // 7. Partial consumption guard, identical-hash max TTL retention, & expired replay / long-lived JWT protection
  const pairStore = createTestInMemoryRateLimitStore();
  // Identical nonce/session hashes must retain GREATEST(ttl1, ttl2) rather than shrinking to shorter TTL
  const sharedHash = 'identical-hash'.padEnd(64, 'c');
  const sharedOk = await pairStore.consumeNoncePairOnce?.(
    [
      { hash: sharedHash, ttlSeconds: 900 },
      { hash: sharedHash, ttlSeconds: 86400 },
    ],
    nowSec * 1000
  );
  assert.equal(sharedOk, true);
  // After 1000s (beyond 900s cookie TTL), hash must STILL be active due to 86400s retention
  assert.equal(await pairStore.isNonceConsumed?.(sharedHash, (nowSec + 1000) * 1000), true);
  assert.equal(await pairStore.isNonceConsumed?.(sharedHash, (nowSec + 86405) * 1000), false);

  // Suppose sessionHash is already consumed first
  await pairStore.consumeNonceOnce?.('session-consumed'.padEnd(64, 'a'), 86400, nowSec * 1000);
  const partialCheck = await pairStore.consumeNoncePairOnce?.(
    [
      { hash: 'nonce-fresh'.padEnd(64, 'b'), ttlSeconds: 900 },
      { hash: 'session-consumed'.padEnd(64, 'a'), ttlSeconds: 86400 },
    ],
    nowSec * 1000
  );
  assert.equal(partialCheck, false);
  // Fresh nonce MUST NOT have been partially consumed when pair check rejected
  assert.equal(
    await pairStore.isNonceConsumed?.('nonce-fresh'.padEnd(64, 'b'), nowSec * 1000),
    false
  );

  // Even 25 hours later (after replay record expires), expired recovery cookie or cookie-less JWT CANNOT reauthorize
  const expiredTimeSec = nowSec + 25 * 3600;
  assert.equal(
    await isVerifiedRecoverySession({
      verifiedUserId: userId,
      accessToken: recoveryAmrToken,
      rawRecoveryCookie: concurrentCookie,
      secret,
      replayStore: concurrentStore,
      requireReplayStore: true,
      nowSeconds: expiredTimeSec,
    }),
    false
  );

  // Recovery authorization MUST reject tokens without a verified session_id claim
  const missingSessionJwt = makeJwtWithClaims({
    sub: userId,
    amr: [{ method: 'recovery', timestamp: nowSec }],
  });
  const missingSessionCookie = createSignedRecoveryCookieValue(
    { userId, sessionId: null, nowSeconds: nowSec },
    secret
  );
  assert.equal(
    await isVerifiedRecoverySession({
      verifiedUserId: userId,
      accessToken: missingSessionJwt,
      rawRecoveryCookie: missingSessionCookie,
      secret,
      replayStore: pairStore,
      requireReplayStore: true,
      nowSeconds: nowSec,
    }),
    false
  );

  // Client page must re-verify server /api/auth/recovery-status on PASSWORD_RECOVERY, claim before update,
  // and clear session cleanly on post-consumption password update failure
  const resetPageSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/app/reset-password/page.tsx'),
    'utf8'
  );
  assert.equal(
    /if\s*\(\s*event\s*===\s*'PASSWORD_RECOVERY'\s*\)\s*\{[\s\S]*?void verifyRecoverySession\(\);/.test(
      resetPageSrc
    ),
    true
  );
  const postClaimIdx = resetPageSrc.indexOf("method: 'POST'");
  const confirmCallIdx = resetPageSrc.indexOf('await confirmPasswordReset(');
  assert.ok(postClaimIdx > 0 && confirmCallIdx > postClaimIdx);
  assert.equal(resetPageSrc.includes('supabase.auth.signOut()'), true);
});

test('preview deployments are marked noindex across robots.txt and deployment helper', () => {
  assert.equal(isPreviewDeployment({ VERCEL_ENV: 'preview' }), true);
  assert.equal(isPreviewDeployment({ VERCEL_ENV: 'production' }), false);

  const previewRobots = buildRobotsRules({
    VERCEL_ENV: 'preview',
    NEXT_PUBLIC_SITE_URL: 'https://preview-branch.vercel.app',
  });
  assert.deepEqual(previewRobots, {
    rules: [{ userAgent: '*', disallow: '/' }],
  });
});

test('signup & recovery redirect helpers distinguish production, staging/preview, and local development', async () => {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const mutableSupabase = supabase as unknown as Record<string, unknown>;
  const origAuth = mutableSupabase.auth;
  const origFrom = mutableSupabase.from;

  try {
    // 1. Production origin helper & rejection of accidental localhost NEXT_PUBLIC_SITE_URL on Vercel
    assert.equal(
      resolveAuthSiteOrigin({
        browserOrigin: 'https://rainbow-enterprises-three.vercel.app',
        env: { VERCEL_ENV: 'production', NEXT_PUBLIC_SITE_URL: 'http://localhost:3000' },
      }),
      'https://rainbow-enterprises-three.vercel.app'
    );
    assert.equal(
      resolveAuthSiteOrigin({
        browserOrigin: undefined,
        env: {
          VERCEL_ENV: 'production',
          NEXT_PUBLIC_SITE_URL: 'http://localhost:3000',
          VERCEL_PROJECT_PRODUCTION_URL: 'rainbow-enterprises-three.vercel.app',
        },
      }),
      'https://rainbow-enterprises-three.vercel.app'
    );

    // 2. Staging / Vercel preview origin
    assert.equal(
      resolveAuthSiteOrigin({
        browserOrigin: undefined,
        env: {
          VERCEL_ENV: 'preview',
          NEXT_PUBLIC_SITE_URL: 'https://rainbow-enterprises-three.vercel.app',
          VERCEL_URL: 'rainbow-enterprises-three-git-stage.vercel.app',
        },
      }),
      'https://rainbow-enterprises-three-git-stage.vercel.app'
    );

    // 3. Local development fallback
    assert.equal(
      resolveAuthSiteOrigin({
        browserOrigin: undefined,
        env: {},
      }),
      'http://localhost:3000'
    );

    // 4. Signup URL builder + open redirect sanitization
    assert.equal(
      getSignupRedirectUrl('https://rainbow-enterprises-three.vercel.app/'),
      'https://rainbow-enterprises-three.vercel.app/auth/callback'
    );
    assert.equal(
      getSignupRedirectUrl('http://localhost:3000/'),
      'http://localhost:3000/auth/callback'
    );
    assert.equal(
      getSignupRedirectUrl('https://rainbow-enterprises-three.vercel.app', '//evil.com'),
      'https://rainbow-enterprises-three.vercel.app/auth/callback'
    );
    assert.equal(
      getSignupRedirectUrl('https://rainbow-enterprises-three.vercel.app', '/dashboard'),
      'https://rainbow-enterprises-three.vercel.app/auth/callback?next=%2Fdashboard'
    );

    // 5. Mocked useAuth.signup in Production browser context supplies production emailRedirectTo
    const capturedCalls: Array<{ emailRedirectTo?: string; recoveryRedirectTo?: string }> = [];
    mutableSupabase.auth = {
      signUp: async (payload: { options?: { emailRedirectTo?: string } }) => {
        capturedCalls.push({ emailRedirectTo: payload.options?.emailRedirectTo });
        return { data: { user: { id: 'u-1' }, session: null }, error: null };
      },
      resetPasswordForEmail: async (_email: string, opts?: { redirectTo?: string }) => {
        capturedCalls.push({ recoveryRedirectTo: opts?.redirectTo });
        return { data: {}, error: null };
      },
    };
    mutableSupabase.from = () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: null, error: null }),
        }),
      }),
    });

    (globalThis as Record<string, unknown>).window = {
      location: { origin: 'https://rainbow-enterprises-three.vercel.app' },
    };
    const prodSignup = await useAuth.getState().signup('Asha', 'asha@example.com', 'Secret123!');
    assert.equal(prodSignup.needsEmailConfirmation, true);
    assert.equal(
      capturedCalls[0]?.emailRedirectTo,
      'https://rainbow-enterprises-three.vercel.app/auth/callback'
    );

    await useAuth.getState().requestPasswordReset('asha@example.com');
    assert.equal(
      capturedCalls[1]?.recoveryRedirectTo,
      'https://rainbow-enterprises-three.vercel.app/auth/callback?type=recovery&next=%2Freset-password'
    );

    // 6. Mocked useAuth.signup in Local Development context supplies localhost emailRedirectTo
    (globalThis as Record<string, unknown>).window = {
      location: { origin: 'http://localhost:3000' },
    };
    await useAuth.getState().signup('Ravi', 'ravi@example.com', 'Secret123!');
    assert.equal(capturedCalls[2]?.emailRedirectTo, 'http://localhost:3000/auth/callback');
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
    if (origAuth === undefined) {
      delete mutableSupabase.auth;
    } else {
      mutableSupabase.auth = origAuth;
    }
    if (origFrom === undefined) {
      delete mutableSupabase.from;
    } else {
      mutableSupabase.from = origFrom;
    }
    useAuth.setState({ user: null, isLoading: false });
  }
});

test('email confirmation callback establishes verified session, rejects open redirects, and handles expired/invalid/used links', async () => {
  const prodOrigin = 'https://rainbow-enterprises-three.vercel.app';
  const sessionJwt = makeJwtWithClaims({
    sub: 'customer-123',
    session_id: 'sess-confirm-1',
    amr: [{ method: 'otp', timestamp: Math.floor(Date.now() / 1000) }],
  });

  // 1. Valid PKCE email confirmation exchanges code cleanly, sets notice cookie, NEVER mints recovery cookie
  let exchangedCode: string | null = null;
  const confirmOk = await handleAuthCallbackGet(
    new URL(`${prodOrigin}/auth/callback?code=pkce-confirm-code-123`),
    {
      exchangeCode: async (code) => {
        exchangedCode = code;
        return { error: null, userId: 'customer-123', accessToken: sessionJwt };
      },
      isProduction: true,
    }
  );
  assert.equal(exchangedCode, 'pkce-confirm-code-123');
  assert.equal(confirmOk.redirectUrl, `${prodOrigin}/`);
  assert.equal(confirmOk.setRecoveryCookieValue, undefined);
  assert.equal(confirmOk.setAuthNoticeCookieValue, AUTH_NOTICE_EMAIL_CONFIRMED);
  assert.equal(confirmOk.authNoticeCookieOptions?.secure, true);

  // 2. Valid token_hash confirmation path also succeeds cleanly
  let verifiedOtpArgs: { tokenHash: string; type: string } | null = null;
  const otpConfirmOk = await handleAuthCallbackGet(
    new URL(`${prodOrigin}/auth/callback?token_hash=th-123&type=signup&next=%2Fdashboard`),
    {
      exchangeCode: async () => ({ error: { message: 'not used' } }),
      verifyOtp: async (params) => {
        verifiedOtpArgs = params;
        return { error: null, userId: 'customer-123', accessToken: sessionJwt };
      },
      isProduction: true,
    }
  );
  assert.deepEqual(verifiedOtpArgs, { tokenHash: 'th-123', type: 'signup' });
  assert.equal(otpConfirmOk.redirectUrl, `${prodOrigin}/dashboard`);
  assert.equal(otpConfirmOk.setAuthNoticeCookieValue, AUTH_NOTICE_EMAIL_CONFIRMED);

  // 3. Open redirect protection preserves same-origin safety even during valid email confirmation
  const openRedirectConfirm = await handleAuthCallbackGet(
    new URL(`${prodOrigin}/auth/callback?code=pkce-confirm-code-456&next=${encodeURIComponent('https://evil.com')}`),
    {
      exchangeCode: async () => ({ error: null, userId: 'customer-123', accessToken: sessionJwt }),
      isProduction: true,
    }
  );
  assert.equal(openRedirectConfirm.redirectUrl, `${prodOrigin}/`);

  // 4. Expired confirmation link (provider error OR exchange failure)
  assert.equal(
    classifyAuthConfirmationError({ errorCode: 'otp_expired' }),
    'confirmation_link_expired'
  );
  const expiredProviderCb = await handleAuthCallbackGet(
    new URL(`${prodOrigin}/auth/callback?error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired`),
    {
      exchangeCode: async () => ({ error: null }),
      isProduction: true,
    }
  );
  assert.equal(expiredProviderCb.redirectUrl, `${prodOrigin}/?auth_error=confirmation_link_expired`);
  assert.equal(expiredProviderCb.setAuthNoticeCookieValue, undefined);

  const expiredExchangeCb = await handleAuthCallbackGet(
    new URL(`${prodOrigin}/auth/callback?code=expired-pkce-code`),
    {
      exchangeCode: async () => ({ error: { message: 'Token has expired or is invalid' } }),
      isProduction: true,
    }
  );
  assert.equal(expiredExchangeCb.redirectUrl, `${prodOrigin}/?auth_error=confirmation_link_expired`);

  // 5. Already-used / invalid / missing code confirmation links fail gracefully
  const usedCodeCb = await handleAuthCallbackGet(
    new URL(`${prodOrigin}/auth/callback?code=already-used-code`),
    {
      exchangeCode: async () => ({ error: { message: 'both auth code and code verifier should be non-empty' } }),
      isProduction: true,
    }
  );
  assert.equal(usedCodeCb.redirectUrl, `${prodOrigin}/?auth_error=confirmation_link_invalid`);
  assert.equal(usedCodeCb.setAuthNoticeCookieValue, undefined);

  const missingCodeCb = await handleAuthCallbackGet(
    new URL(`${prodOrigin}/auth/callback`),
    {
      exchangeCode: async () => ({ error: null }),
      isProduction: true,
    }
  );
  assert.equal(missingCodeCb.redirectUrl, `${prodOrigin}/?auth_error=confirmation_link_invalid`);

  // 6. Route handler source guarantees explicit pendingCookies attachment and Cache-Control: no-store
  const routeSrc = fs.readFileSync(
    path.join(process.cwd(), 'src/app/auth/callback/route.ts'),
    'utf8'
  );
  assert.equal(routeSrc.includes('pendingCookies'), true);
  assert.equal(routeSrc.includes("response.headers.set('Cache-Control', 'no-store')"), true);
  assert.equal(routeSrc.includes('response.cookies.set(cookie.name, cookie.value, cookie.options)'), true);
});
