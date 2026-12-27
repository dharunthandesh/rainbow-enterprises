const INDIAN_MOBILE_REGEX = /^[6-9]\d{9}$/;
const DISALLOWED_HTML_CHARS_REGEX = /[<>]/;

const RESTRICTED_PROFILE_KEYS = new Set([
  'id',
  'user_id',
  'userid',
  'email',
  'role',
  'is_admin',
  'isadmin',
  'created_at',
  'updated_at',
]);

export interface ValidatedProfileUpdate {
  name: string;
  phone: string;
}

export type ValidationResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string };

/**
 * Normalizes and validates a customer's display name for profile updates.
 */
export function validateCustomerName(rawName: unknown): ValidationResult<string> {
  if (typeof rawName !== 'string') {
    return { ok: false, error: 'Full name is required.' };
  }

  const normalized = rawName.trim().replace(/\s+/g, ' ');
  if (normalized.length === 0) {
    return { ok: false, error: 'Full name cannot be empty.' };
  }
  if (normalized.length < 3 || normalized.length > 120) {
    return { ok: false, error: 'Full name must be between 3 and 120 characters.' };
  }
  if (DISALLOWED_HTML_CHARS_REGEX.test(normalized)) {
    return { ok: false, error: 'Full name contains invalid characters.' };
  }

  return { ok: true, data: normalized };
}

/**
 * Normalizes and validates a 10-digit Indian mobile number.
 * Accepts common formatting such as spaces, hyphens, leading 0, or +91 prefix.
 */
export function normalizeIndianMobile(rawPhone: unknown): ValidationResult<string> {
  if (typeof rawPhone !== 'string') {
    return { ok: false, error: 'Mobile number is required.' };
  }

  const trimmed = rawPhone.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'Mobile number cannot be empty.' };
  }

  let digits = trimmed.replace(/[\s\-().]/g, '');
  if (digits.startsWith('+')) {
    digits = digits.slice(1);
  }

  if (digits.length === 12 && digits.startsWith('91')) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
  }

  if (!INDIAN_MOBILE_REGEX.test(digits)) {
    return {
      ok: false,
      error: 'Please enter a valid 10-digit Indian mobile number starting with 6-9.',
    };
  }

  return { ok: true, data: digits };
}

/**
 * Validates profile update payloads using an explicit field allowlist (`name`, `phone`).
 * Rejects attempts to alter `email`, `role`, `is_admin`, or other restricted fields.
 */
export function validateProfileUpdatePayload(
  rawInput: unknown
): ValidationResult<ValidatedProfileUpdate> {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return { ok: false, error: 'Invalid profile update payload.' };
  }

  const input = rawInput as Record<string, unknown>;

  for (const key of Object.keys(input)) {
    const normalizedKey = key.trim().toLowerCase();
    if (RESTRICTED_PROFILE_KEYS.has(normalizedKey)) {
      return {
        ok: false,
        error: `Field "${key}" cannot be modified through customer profile updates.`,
      };
    }
    if (key !== 'name' && key !== 'phone') {
      return {
        ok: false,
        error: `Unsupported profile field "${key}".`,
      };
    }
  }

  const nameResult = validateCustomerName(input.name);
  if (!nameResult.ok) {
    return nameResult;
  }

  const phoneResult = normalizeIndianMobile(input.phone);
  if (!phoneResult.ok) {
    return phoneResult;
  }

  return {
    ok: true,
    data: {
      name: nameResult.data,
      phone: phoneResult.data,
    },
  };
}

/**
 * Executes a validated profile update against an injected profile persistence layer.
 * Ensures client-level validation and field allowlists cannot be bypassed by callers.
 * Note: Database RLS and column privileges remain the authoritative server-side security boundary.
 */
export async function executeValidatedProfileUpdate(
  rawInput: unknown,
  deps: {
    userId: string | null | undefined;
    persistProfileRow: (
      userId: string,
      data: ValidatedProfileUpdate
    ) => Promise<{ ok: boolean; error?: string }>;
    syncAuthMetadata?: (
      data: ValidatedProfileUpdate
    ) => Promise<{ ok: boolean; error?: string }>;
  }
): Promise<ValidatedProfileUpdate> {
  if (!deps.userId) {
    throw new Error('Authentication required to update profile details.');
  }

  const validated = validateProfileUpdatePayload(rawInput);
  if (!validated.ok) {
    throw new Error(validated.error);
  }

  const persisted = await deps.persistProfileRow(deps.userId, validated.data);
  if (!persisted.ok) {
    throw new Error(
      persisted.error || 'Unable to save profile updates right now. Please try again.'
    );
  }

  if (deps.syncAuthMetadata) {
    const synced = await deps.syncAuthMetadata(validated.data);
    if (!synced.ok) {
      throw new Error(
        synced.error || 'Profile saved in database, but account metadata sync failed.'
      );
    }
  }

  return validated.data;
}
