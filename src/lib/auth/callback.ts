import {
  AUTH_NOTICE_EMAIL_CONFIRMED,
  resolveAuthCallbackRedirect,
} from '@/lib/auth/redirect';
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
  verifyOtp?: (params: { tokenHash: string; type: string }) => Promise<AuthCallbackExchangeResult>;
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
  setAuthNoticeCookieValue?: string;
  authNoticeCookieOptions?: {
    path: string;
    maxAge: number;
    sameSite: 'lax';
    secure: boolean;
    httpOnly: boolean;
  };
}> {
  const authType = requestUrl.searchParams.get('type');
  const rawNext = requestUrl.searchParams.get('next');
  const isRecoveryFlow = authType === 'recovery' || rawNext === '/reset-password';

  let recoveryUserId: string | null = null;
  let recoveryAccessToken: string | null = null;
  let recoveryExchangeSucceeded = false;
  let confirmationExchangeSucceeded = false;
  let rejectedTamperedRecovery = false;

  const processExchangeResult = (exchanged: AuthCallbackExchangeResult) => {
    if (!exchanged.error) {
      if (isRecoveryFlow) {
        recoveryUserId = exchanged.userId ?? null;
        recoveryAccessToken = exchanged.accessToken ?? null;

        // Reject ordinary authentication codes tampered with ?type=recovery or ?next=/reset-password
        if (!recoveryUserId || !sessionHasRecoveryAmr(recoveryAccessToken)) {
          rejectedTamperedRecovery = true;
        } else {
          recoveryExchangeSucceeded = true;
        }
      } else {
        confirmationExchangeSucceeded = true;
      }
    }
    return { error: exchanged.error };
  };

  const destination = await resolveAuthCallbackRedirect(
    requestUrl,
    async (code) => processExchangeResult(await deps.exchangeCode(code)),
    deps.verifyOtp
      ? async (params) => processExchangeResult(await deps.verifyOtp!(params))
      : undefined
  );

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

  if (confirmationExchangeSucceeded) {
    return {
      redirectUrl: destination,
      setAuthNoticeCookieValue: AUTH_NOTICE_EMAIL_CONFIRMED,
      authNoticeCookieOptions: {
        path: '/',
        maxAge: 60,
        sameSite: 'lax',
        secure: deps.isProduction ?? process.env.NODE_ENV === 'production',
        httpOnly: false,
      },
    };
  }

  return { redirectUrl: destination };
}
