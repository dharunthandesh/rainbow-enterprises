export const GENERIC_FORGOT_PASSWORD_MESSAGE =
  'If an account matches that email address, we have sent password reset instructions. Please check your inbox and spam folder.';

export const AUTH_NOTICE_COOKIE_NAME = 'rainbow_auth_notice';
export const AUTH_NOTICE_EMAIL_CONFIRMED = 'email_confirmed';

const DUMMY_INTERNAL_ORIGIN = 'https://rainbow.local';
const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/;
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);
const ALLOWED_EMAIL_OTP_TYPES = new Set([
  'signup',
  'email',
  'recovery',
  'invite',
  'magiclink',
  'email_change',
]);

function isLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return LOCAL_HOSTNAMES.has(lower) || lower.endsWith('.local');
}

function parseHttpOrigin(
  rawUrl: string | null | undefined,
  options: { requireNonLocal?: boolean; requireHttpsForNonLocal?: boolean } = {}
): string | null {
  if (typeof rawUrl !== 'string') {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const localHost = isLocalHostname(parsed.hostname);
    if (options.requireNonLocal && localHost) {
      return null;
    }
    if ((options.requireHttpsForNonLocal ?? true) && !localHost && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function parseHostOnlyOrigin(rawHost: string | null | undefined): string | null {
  if (typeof rawHost !== 'string') {
    return null;
  }
  const stripped = rawHost.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!stripped) {
    return null;
  }
  return parseHttpOrigin(`https://${stripped}`, { requireNonLocal: true, requireHttpsForNonLocal: true });
}

/**
 * Resolves the authoritative origin for Supabase auth email redirects (`emailRedirectTo` and `redirectTo`)
 * across localhost, Vercel preview/staging, and production deployments.
 * Rejects accidental localhost configuration inside Vercel preview/production environments.
 */
export function resolveAuthSiteOrigin(options?: {
  browserOrigin?: string | null;
  env?: Record<string, string | undefined>;
}): string {
  const browserResolved = parseHttpOrigin(options?.browserOrigin, {
    requireNonLocal: false,
    requireHttpsForNonLocal: false,
  });
  if (browserResolved) {
    return browserResolved;
  }

  const env = options?.env ?? process.env;
  const vercelEnv = env.VERCEL_ENV || env.NEXT_PUBLIC_VERCEL_ENV;

  if (vercelEnv === 'preview') {
    return (
      parseHostOnlyOrigin(env.VERCEL_URL || env.NEXT_PUBLIC_VERCEL_URL) ||
      parseHttpOrigin(env.NEXT_PUBLIC_SITE_URL, { requireNonLocal: true }) ||
      'http://localhost:3000'
    );
  }

  if (vercelEnv === 'production') {
    return (
      parseHttpOrigin(env.NEXT_PUBLIC_SITE_URL, { requireNonLocal: true }) ||
      parseHostOnlyOrigin(env.VERCEL_PROJECT_PRODUCTION_URL) ||
      parseHostOnlyOrigin(env.VERCEL_URL || env.NEXT_PUBLIC_VERCEL_URL) ||
      'http://localhost:3000'
    );
  }

  return (
    parseHttpOrigin(env.NEXT_PUBLIC_SITE_URL, {
      requireNonLocal: false,
      requireHttpsForNonLocal: false,
    }) ||
    parseHostOnlyOrigin(env.VERCEL_URL || env.NEXT_PUBLIC_VERCEL_URL) ||
    'http://localhost:3000'
  );
}

function decodeRedirectIterations(value: string): string | null {
  let current = value;
  for (let i = 0; i < 3; i += 1) {
    try {
      const next = decodeURIComponent(current);
      if (CONTROL_CHAR_REGEX.test(next)) {
        return null;
      }
      if (next === current) {
        return current;
      }
      current = next;
    } catch {
      return null;
    }
  }
  return current;
}

/**
 * Validates post-auth redirect destinations strictly as same-origin relative paths.
 * Rejects protocol-relative URLs (//evil.com), backslashes (/\evil.com),
 * encoded traversal/schemes (%2f%2f, javascript:, https://), control chars, and malformed URIs.
 */
export function sanitizeAuthRedirectPath(
  rawNext: string | null | undefined,
  expectedOrigin?: string | null
): string {
  if (typeof rawNext !== 'string' || rawNext.length === 0) {
    return '/';
  }

  if (CONTROL_CHAR_REGEX.test(rawNext) || /^\s|\s$/.test(rawNext)) {
    return '/';
  }

  if (!rawNext.startsWith('/')) {
    return '/';
  }

  if (rawNext.includes('\\')) {
    return '/';
  }

  if (rawNext.length > 1 && (rawNext[1] === '/' || rawNext[1] === '\\')) {
    return '/';
  }

  const decoded = decodeRedirectIterations(rawNext);
  if (!decoded) {
    return '/';
  }

  if (
    !decoded.startsWith('/') ||
    decoded.startsWith('//') ||
    decoded.includes('\\') ||
    /^\/+[\\/]/.test(decoded) ||
    /^\/[^?#]*@/.test(decoded) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(decoded.slice(1))
  ) {
    return '/';
  }

  let baseOrigin = DUMMY_INTERNAL_ORIGIN;
  if (expectedOrigin && typeof expectedOrigin === 'string') {
    try {
      baseOrigin = new URL(expectedOrigin).origin;
    } catch {
      baseOrigin = DUMMY_INTERNAL_ORIGIN;
    }
  }

  try {
    const parsed = new URL(rawNext, baseOrigin);
    if (
      parsed.origin !== baseOrigin ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      !parsed.pathname.startsWith('/') ||
      parsed.pathname.startsWith('//') ||
      parsed.pathname.includes('\\')
    ) {
      return '/';
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return '/';
  }
}

export function getSignupRedirectUrl(siteOrigin: string, nextPath?: string | null): string {
  const normalizedOrigin = parseHttpOrigin(siteOrigin, {
    requireNonLocal: false,
    requireHttpsForNonLocal: false,
  }) || siteOrigin.replace(/\/+$/, '');
  const safeNext = sanitizeAuthRedirectPath(nextPath, normalizedOrigin);
  if (nextPath && safeNext !== '/') {
    return `${normalizedOrigin}/auth/callback?next=${encodeURIComponent(safeNext)}`;
  }
  return `${normalizedOrigin}/auth/callback`;
}

export function getRecoveryRedirectUrl(siteOrigin: string): string {
  const normalizedOrigin = parseHttpOrigin(siteOrigin, {
    requireNonLocal: false,
    requireHttpsForNonLocal: false,
  }) || siteOrigin.replace(/\/+$/, '');
  return `${normalizedOrigin}/auth/callback?type=recovery&next=${encodeURIComponent('/reset-password')}`;
}

export type ConfirmationLinkErrorCode = 'confirmation_link_expired' | 'confirmation_link_invalid';

export function classifyAuthConfirmationError(params: {
  errorCode?: string | null;
  errorDescription?: string | null;
  exchangeErrorMessage?: string | null;
}): ConfirmationLinkErrorCode {
  const code = (params.errorCode || '').toLowerCase();
  const desc = (params.errorDescription || '').toLowerCase();
  const msg = (params.exchangeErrorMessage || '').toLowerCase();
  if (code === 'otp_expired' || desc.includes('expired') || msg.includes('expired')) {
    return 'confirmation_link_expired';
  }
  return 'confirmation_link_invalid';
}

export async function resolveAuthCallbackRedirect(
  requestUrl: URL,
  exchangeCode: (code: string) => Promise<{ error: { message: string } | null }>,
  verifyOtp?: (params: { tokenHash: string; type: string }) => Promise<{ error: { message: string } | null }>
): Promise<string> {
  const origin = requestUrl.origin;
  const code = requestUrl.searchParams.get('code');
  const tokenHash = requestUrl.searchParams.get('token_hash');
  const authType = requestUrl.searchParams.get('type');
  const rawNext = requestUrl.searchParams.get('next');
  const errorParam = requestUrl.searchParams.get('error');
  const errorCode = requestUrl.searchParams.get('error_code');
  const errorDescription = requestUrl.searchParams.get('error_description');

  const isRecoveryFlow = authType === 'recovery' || rawNext === '/reset-password';
  const safeNext = sanitizeAuthRedirectPath(
    rawNext ?? (isRecoveryFlow ? '/reset-password' : '/'),
    origin
  );

  if (errorParam || errorCode) {
    if (isRecoveryFlow) {
      return `${origin}/reset-password?error=recovery_link_invalid`;
    }
    const authError = classifyAuthConfirmationError({ errorCode, errorDescription });
    return `${origin}/?auth_error=${authError}`;
  }

  if (code) {
    const { error } = await exchangeCode(code);
    if (!error) {
      return `${origin}${safeNext}`;
    }
    console.error('[auth/callback] exchangeCodeForSession error:', error.message);
    if (isRecoveryFlow) {
      return `${origin}/reset-password?error=recovery_link_invalid`;
    }
    const authError = classifyAuthConfirmationError({ exchangeErrorMessage: error.message });
    return `${origin}/?auth_error=${authError}`;
  }

  if (tokenHash && authType && ALLOWED_EMAIL_OTP_TYPES.has(authType) && verifyOtp) {
    const { error } = await verifyOtp({ tokenHash, type: authType });
    if (!error) {
      return `${origin}${safeNext}`;
    }
    console.error('[auth/callback] verifyOtp error:', error.message);
    if (isRecoveryFlow) {
      return `${origin}/reset-password?error=recovery_link_invalid`;
    }
    const authError = classifyAuthConfirmationError({ exchangeErrorMessage: error.message });
    return `${origin}/?auth_error=${authError}`;
  }

  if (isRecoveryFlow) {
    return `${origin}/reset-password?error=recovery_link_invalid`;
  }

  return `${origin}/?auth_error=confirmation_link_invalid`;
}

export function validatePasswordResetInput(
  password: string,
  confirmPassword: string
): { ok: true; password: string } | { ok: false; error: string } {
  if (typeof password !== 'string' || password.length === 0) {
    return { ok: false, error: 'Please enter a new password.' };
  }
  if (password.trim().length === 0) {
    return { ok: false, error: 'Password cannot consist only of spaces.' };
  }
  if (password.length < 8) {
    return { ok: false, error: 'Password must be at least 8 characters long.' };
  }
  if (password.length > 128) {
    return { ok: false, error: 'Password must be 128 characters or fewer.' };
  }
  if (password !== confirmPassword) {
    return { ok: false, error: 'Passwords do not match. Please enter the same password twice.' };
  }
  return { ok: true, password };
}

export function formatPasswordResetError(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '';
  const normalized = raw.toLowerCase();

  if (
    normalized.includes('expired') ||
    normalized.includes('invalid') ||
    normalized.includes('token') ||
    normalized.includes('otp')
  ) {
    return 'This password reset link is invalid or has expired. Please request a new reset email.';
  }

  if (normalized.includes('same password') || normalized.includes('different from the old')) {
    return 'Please choose a new password that differs from your current password.';
  }

  if (normalized.includes('rate limit') || normalized.includes('too many')) {
    return 'Too many password reset attempts right now. Please wait a moment and try again.';
  }

  if (normalized.includes('password')) {
    return raw;
  }

  return 'Unable to update your password right now. Please request a new reset link and try again.';
}
