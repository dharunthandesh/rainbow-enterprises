import { resolveAuthCallbackRedirect } from '@/lib/auth/redirect';
import {
  createSignedRecoveryCookieValue,
  extractSessionIdFromJwt,
  getRecoveryCookieOptions,
  getRecoveryCookieSecret,
  sessionHasRecoveryAmr,
} from '@/lib/auth/recovery-cookie';

export interface AuthCallbackExchangeResult {
  error: { message: string } | null;
  userId?: string | null;
  accessToken?: string | null;
}

export interface AuthCallbackDeps {
  exchangeCode: (code: string) => Promise<AuthCallbackExchangeResult>;
  getRecoverySecret?: () => string;
  isProduction?: boolean;
}

export async function handleAuthCallbackGet(
  requestUrl: URL,
  deps: AuthCallbackDeps
): Promise<{
  redirectUrl: string;
  setRecoveryCookieValue?: string;
  recoveryCookieOptions?: ReturnType<typeof getRecoveryCookieOptions>;
}> {
  const authType = requestUrl.searchParams.get('type');
  const rawNext = requestUrl.searchParams.get('next');
  const isRecoveryFlow = authType === 'recovery' || rawNext === '/reset-password';

  let recoveryUserId: string | null = null;
  let recoveryAccessToken: string | null = null;
  let recoveryExchangeSucceeded = false;
  let rejectedTamperedRecovery = false;

  const destination = await resolveAuthCallbackRedirect(requestUrl, async (code) => {
    const exchanged = await deps.exchangeCode(code);
    if (!exchanged.error && isRecoveryFlow) {
      recoveryUserId = exchanged.userId ?? null;
      recoveryAccessToken = exchanged.accessToken ?? null;

      // Reject ordinary authentication codes tampered with ?type=recovery or ?next=/reset-password
      if (!recoveryUserId || !sessionHasRecoveryAmr(recoveryAccessToken)) {
        rejectedTamperedRecovery = true;
      } else {
        recoveryExchangeSucceeded = true;
      }
    }
    return { error: exchanged.error };
  });

  if (rejectedTamperedRecovery) {
    return {
      redirectUrl: `${requestUrl.origin}/reset-password?error=recovery_link_invalid`,
    };
  }

  if (recoveryExchangeSucceeded && recoveryUserId && recoveryAccessToken) {
    const secret = (deps.getRecoverySecret ?? getRecoveryCookieSecret)();
    const sessionId = extractSessionIdFromJwt(recoveryAccessToken);
    const cookieVal = createSignedRecoveryCookieValue(
      { userId: recoveryUserId, sessionId },
      secret
    );
    return {
      redirectUrl: destination,
      setRecoveryCookieValue: cookieVal,
      recoveryCookieOptions: getRecoveryCookieOptions(deps.isProduction),
    };
  }

  return { redirectUrl: destination };
}
