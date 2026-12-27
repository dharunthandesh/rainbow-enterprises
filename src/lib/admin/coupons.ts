import type { SupabaseClient } from '@supabase/supabase-js';
import type { AdminRouteAuthResult, AdminRouteResponsePayload } from '@/lib/admin/products';

export type CouponDiscountType = 'percentage' | 'flat';
export type AdminCouponStatusFilter = 'all' | 'active' | 'inactive' | 'expired';
export type AdminCouponTypeFilter = 'all' | 'percentage' | 'flat';

export interface AdminCoupon {
  id: string;
  code: string;
  discount_type: CouponDiscountType;
  discount_value: number;
  min_order_amount: number;
  max_discount_amount: number | null;
  is_active: boolean;
  usage_limit: number | null;
  times_used: number;
  starts_at: string | null;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface AdminCouponsQueryParams {
  search?: string;
  status?: AdminCouponStatusFilter;
  type?: AdminCouponTypeFilter;
}

export interface AdminCouponMutationData {
  code?: string;
  discount_type?: CouponDiscountType;
  discount_value?: number;
  min_order_amount?: number;
  max_discount_amount?: number | null;
  is_active?: boolean;
  usage_limit?: number | null;
  starts_at?: string | null;
  expires_at?: string | null;
}

export class AdminCouponError extends Error {
  public statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'AdminCouponError';
    this.statusCode = statusCode;
  }
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COUPON_CODE_REGEX = /^[A-Z0-9_-]{3,32}$/;

export function isValidCouponUuid(value: string): boolean {
  return UUID_REGEX.test(value.trim());
}

export function normalizeCouponCode(code: string): string {
  return code.trim().toUpperCase();
}

export function normalizeCoupon(raw: Record<string, unknown>): AdminCoupon {
  return {
    id: String(raw.id),
    code: String(raw.code),
    discount_type: raw.discount_type === 'flat' ? 'flat' : 'percentage',
    discount_value: Number(raw.discount_value),
    min_order_amount: Number(raw.min_order_amount ?? 0),
    max_discount_amount:
      raw.max_discount_amount != null ? Number(raw.max_discount_amount) : null,
    is_active: Boolean(raw.is_active),
    usage_limit: raw.usage_limit != null ? Number(raw.usage_limit) : null,
    times_used: Number(raw.times_used ?? 0),
    starts_at: raw.starts_at != null ? String(raw.starts_at) : null,
    expires_at: raw.expires_at != null ? String(raw.expires_at) : null,
    created_at: String(raw.created_at),
    updated_at: String(raw.updated_at || raw.created_at),
  };
}

export function isCouponExpired(
  coupon: Pick<AdminCoupon, 'expires_at'>,
  now: Date = new Date()
): boolean {
  if (!coupon.expires_at) return false;
  const expiresMs = new Date(coupon.expires_at).getTime();
  return Number.isFinite(expiresMs) && expiresMs <= now.getTime();
}

export function isCouponScheduled(
  coupon: Pick<AdminCoupon, 'starts_at'>,
  now: Date = new Date()
): boolean {
  if (!coupon.starts_at) return false;
  const startsMs = new Date(coupon.starts_at).getTime();
  return Number.isFinite(startsMs) && startsMs > now.getTime();
}

export function isCouponUsageExhausted(
  coupon: Pick<AdminCoupon, 'usage_limit' | 'times_used'>
): boolean {
  return coupon.usage_limit !== null && coupon.times_used >= coupon.usage_limit;
}

/**
 * Evaluates whether a coupon is currently redeemable for an order subtotal
 * and returns the resulting discount amount.
 */
export function evaluateCouponEligibility(
  coupon: AdminCoupon,
  orderSubtotal: number,
  now: Date = new Date()
): { valid: true; discountAmount: number } | { valid: false; reason: string } {
  if (!coupon.is_active) {
    return { valid: false, reason: 'This coupon is currently inactive.' };
  }
  if (isCouponScheduled(coupon, now)) {
    return { valid: false, reason: 'This coupon is not active yet.' };
  }
  if (isCouponExpired(coupon, now)) {
    return { valid: false, reason: 'This coupon has expired.' };
  }
  if (isCouponUsageExhausted(coupon)) {
    return { valid: false, reason: 'This coupon has reached its usage limit.' };
  }
  if (orderSubtotal < coupon.min_order_amount) {
    return {
      valid: false,
      reason: `Minimum order of ₹${coupon.min_order_amount.toFixed(0)} required.`,
    };
  }

  let discount =
    coupon.discount_type === 'percentage'
      ? (orderSubtotal * coupon.discount_value) / 100
      : coupon.discount_value;

  if (coupon.max_discount_amount !== null) {
    discount = Math.min(discount, coupon.max_discount_amount);
  }
  discount = Math.min(discount, Math.max(0, orderSubtotal));

  return { valid: true, discountAmount: Math.round(discount * 100) / 100 };
}

function parseOptionalTimestamp(
  value: unknown,
  fieldLabel: string
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (value === null || value === undefined || value === '') {
    return { ok: true, value: null };
  }
  if (typeof value !== 'string') {
    return { ok: false, error: `${fieldLabel} must be a valid date/time.` };
  }
  const parsed = new Date(value.trim());
  if (!Number.isFinite(parsed.getTime())) {
    return { ok: false, error: `${fieldLabel} must be a valid date/time.` };
  }
  return { ok: true, value: parsed.toISOString() };
}

export function validateAdminCouponPayload(
  rawInput: unknown,
  options: { partial?: boolean } = {}
): { ok: true; data: AdminCouponMutationData } | { ok: false; error: string } {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return { ok: false, error: 'Invalid coupon payload.' };
  }

  const input = rawInput as Record<string, unknown>;
  const partial = Boolean(options.partial);
  const data: AdminCouponMutationData = {};

  if (!partial || input.code !== undefined) {
    if (typeof input.code !== 'string') {
      return { ok: false, error: 'Coupon code is required.' };
    }
    const normalized = normalizeCouponCode(input.code);
    if (!COUPON_CODE_REGEX.test(normalized)) {
      return {
        ok: false,
        error: 'Coupon code must be 3–32 characters using A–Z, 0–9, hyphens, or underscores.',
      };
    }
    data.code = normalized;
  }

  if (!partial || input.discount_type !== undefined) {
    if (input.discount_type !== 'percentage' && input.discount_type !== 'flat') {
      return { ok: false, error: 'Discount type must be either "percentage" or "flat".' };
    }
    data.discount_type = input.discount_type;
  }

  if (!partial || input.discount_value !== undefined) {
    const val = Number(input.discount_value);
    if (!Number.isFinite(val) || val <= 0) {
      return { ok: false, error: 'Discount value must be greater than 0.' };
    }
    data.discount_value = Math.round(val * 100) / 100;
  }

  if (
    data.discount_type === 'percentage' &&
    data.discount_value !== undefined &&
    data.discount_value > 100
  ) {
    return { ok: false, error: 'Percentage discount cannot exceed 100%.' };
  }

  if (!partial || input.min_order_amount !== undefined) {
    const rawMin = input.min_order_amount === undefined || input.min_order_amount === '' ? 0 : input.min_order_amount;
    const minAmount = Number(rawMin);
    if (!Number.isFinite(minAmount) || minAmount < 0) {
      return { ok: false, error: 'Minimum order amount must be 0 or greater.' };
    }
    data.min_order_amount = Math.round(minAmount * 100) / 100;
  }

  if (input.max_discount_amount !== undefined) {
    if (input.max_discount_amount === null || input.max_discount_amount === '') {
      data.max_discount_amount = null;
    } else {
      const maxDisc = Number(input.max_discount_amount);
      if (!Number.isFinite(maxDisc) || maxDisc <= 0) {
        return { ok: false, error: 'Maximum discount amount must be greater than 0.' };
      }
      data.max_discount_amount = Math.round(maxDisc * 100) / 100;
    }
  } else if (!partial) {
    data.max_discount_amount = null;
  }

  if (input.usage_limit !== undefined) {
    if (input.usage_limit === null || input.usage_limit === '') {
      data.usage_limit = null;
    } else {
      const limit = Number(input.usage_limit);
      if (!Number.isFinite(limit) || !Number.isInteger(limit) || limit <= 0) {
        return { ok: false, error: 'Usage limit must be a whole number greater than 0.' };
      }
      data.usage_limit = limit;
    }
  } else if (!partial) {
    data.usage_limit = null;
  }

  if (input.is_active !== undefined) {
    if (typeof input.is_active !== 'boolean') {
      return { ok: false, error: 'Active status must be a boolean.' };
    }
    data.is_active = input.is_active;
  } else if (!partial) {
    data.is_active = true;
  }

  if (input.starts_at !== undefined) {
    const parsedStart = parseOptionalTimestamp(input.starts_at, 'Start date');
    if (!parsedStart.ok) return parsedStart;
    data.starts_at = parsedStart.value;
  }

  if (input.expires_at !== undefined) {
    const parsedExp = parseOptionalTimestamp(input.expires_at, 'Expiration date');
    if (!parsedExp.ok) return parsedExp;
    data.expires_at = parsedExp.value;
  } else if (!partial) {
    data.expires_at = null;
  }

  if (data.starts_at && data.expires_at) {
    if (new Date(data.expires_at).getTime() <= new Date(data.starts_at).getTime()) {
      return { ok: false, error: 'Expiration date must be after start date.' };
    }
  }

  if (partial && Object.keys(data).length === 0) {
    return { ok: false, error: 'No coupon fields provided to update.' };
  }

  return { ok: true, data };
}

/**
 * Fetches coupons from public.coupons using the verified admin client.
 * Includes active, inactive, and expired coupons and applies search/filters.
 */
export async function fetchAdminCoupons(
  adminClient: SupabaseClient,
  params: AdminCouponsQueryParams = {}
): Promise<AdminCoupon[]> {
  const search = (params.search || '').trim();
  const status = params.status || 'all';
  const type = params.type || 'all';
  const nowIso = new Date().toISOString();

  let query = adminClient
    .from('coupons')
    .select('*')
    .order('created_at', { ascending: false });

  if (type === 'percentage' || type === 'flat') {
    query = query.eq('discount_type', type);
  }

  if (status === 'inactive') {
    query = query.eq('is_active', false);
  } else if (status === 'expired') {
    query = query.not('expires_at', 'is', null).lte('expires_at', nowIso);
  } else if (status === 'active') {
    query = query.eq('is_active', true).or(`expires_at.is.null,expires_at.gt.${nowIso}`);
  }

  if (search) {
    const safeTerm = search.replace(/[%_,()]/g, '').trim();
    if (safeTerm) {
      if (isValidCouponUuid(safeTerm)) {
        query = query.or(`id.eq.${safeTerm},code.ilike.%${safeTerm}%`);
      } else {
        query = query.ilike('code', `%${safeTerm}%`);
      }
    }
  }

  const { data, error } = await query;
  if (error) {
    throw new AdminCouponError(`Failed to load coupons: ${error.message}`, 500);
  }

  return (data || []).map((row) => normalizeCoupon(row as Record<string, unknown>));
}

async function assertNoDuplicateCouponCode(
  adminClient: SupabaseClient,
  code: string,
  excludeId?: string
) {
  let query = adminClient
    .from('coupons')
    .select('id')
    .ilike('code', code);

  if (excludeId) {
    query = query.neq('id', excludeId);
  }

  const { data, error } = await query.limit(1).maybeSingle();
  if (error) {
    throw new AdminCouponError(`Failed to verify coupon uniqueness: ${error.message}`, 500);
  }
  if (data) {
    throw new AdminCouponError(`Coupon code "${code}" already exists.`, 409);
  }
}

export async function createAdminCoupon(
  adminClient: SupabaseClient,
  rawInput: unknown
): Promise<AdminCoupon> {
  const validation = validateAdminCouponPayload(rawInput, { partial: false });
  if (!validation.ok) {
    throw new AdminCouponError(validation.error, 400);
  }

  const payload = validation.data;
  await assertNoDuplicateCouponCode(adminClient, payload.code!);

  const insertRecord: Record<string, unknown> = {
    code: payload.code!,
    discount_type: payload.discount_type!,
    discount_value: payload.discount_value!,
    min_order_amount: payload.min_order_amount ?? 0,
    max_discount_amount: payload.max_discount_amount ?? null,
    is_active: payload.is_active ?? true,
    usage_limit: payload.usage_limit ?? null,
    expires_at: payload.expires_at ?? null,
  };

  if (payload.starts_at) {
    insertRecord.starts_at = payload.starts_at;
  }

  const { data, error } = await adminClient
    .from('coupons')
    .insert(insertRecord)
    .select('*')
    .single();

  if (error) {
    throw new AdminCouponError(`Failed to create coupon: ${error.message}`, 500);
  }

  return normalizeCoupon(data as Record<string, unknown>);
}

export async function updateAdminCoupon(
  adminClient: SupabaseClient,
  couponId: string,
  rawInput: unknown
): Promise<AdminCoupon> {
  if (!isValidCouponUuid(couponId)) {
    throw new AdminCouponError('Invalid coupon ID.', 400);
  }

  const validation = validateAdminCouponPayload(rawInput, { partial: true });
  if (!validation.ok) {
    throw new AdminCouponError(validation.error, 400);
  }

  const { data: existingRow, error: fetchError } = await adminClient
    .from('coupons')
    .select('*')
    .eq('id', couponId)
    .maybeSingle();

  if (fetchError) {
    throw new AdminCouponError(`Failed to load existing coupon: ${fetchError.message}`, 500);
  }
  if (!existingRow) {
    throw new AdminCouponError('Coupon not found.', 404);
  }

  const existing = normalizeCoupon(existingRow as Record<string, unknown>);
  const updates = validation.data;

  const effectiveType = updates.discount_type ?? existing.discount_type;
  const effectiveValue = updates.discount_value ?? existing.discount_value;
  if (effectiveType === 'percentage' && effectiveValue > 100) {
    throw new AdminCouponError('Percentage discount cannot exceed 100%.', 400);
  }

  const effectiveUsageLimit =
    updates.usage_limit !== undefined ? updates.usage_limit : existing.usage_limit;
  if (effectiveUsageLimit !== null && effectiveUsageLimit < existing.times_used) {
    throw new AdminCouponError(
      `Usage limit cannot be less than current times used (${existing.times_used}).`,
      400
    );
  }

  const effectiveStartsAt =
    updates.starts_at !== undefined ? updates.starts_at : existing.starts_at;
  const effectiveExpiresAt =
    updates.expires_at !== undefined ? updates.expires_at : existing.expires_at;
  if (effectiveStartsAt && effectiveExpiresAt) {
    if (new Date(effectiveExpiresAt).getTime() <= new Date(effectiveStartsAt).getTime()) {
      throw new AdminCouponError('Expiration date must be after start date.', 400);
    }
  }

  if (updates.code && updates.code !== existing.code) {
    await assertNoDuplicateCouponCode(adminClient, updates.code, couponId);
  }

  const { data: updatedRow, error: updateError } = await adminClient
    .from('coupons')
    .update(updates)
    .eq('id', couponId)
    .select('*')
    .single();

  if (updateError) {
    throw new AdminCouponError(`Failed to update coupon: ${updateError.message}`, 500);
  }

  return normalizeCoupon(updatedRow as Record<string, unknown>);
}

/**
 * Safely deletes a coupon only if it has never been used (times_used === 0)
 * and is not referenced by any historical orders. Otherwise rejects with 409.
 */
export async function deleteAdminCoupon(
  adminClient: SupabaseClient,
  couponId: string
): Promise<{ deletedId: string; code: string }> {
  if (!isValidCouponUuid(couponId)) {
    throw new AdminCouponError('Invalid coupon ID.', 400);
  }

  const { data: existingRow, error: fetchError } = await adminClient
    .from('coupons')
    .select('*')
    .eq('id', couponId)
    .maybeSingle();

  if (fetchError) {
    throw new AdminCouponError(`Failed to load coupon: ${fetchError.message}`, 500);
  }
  if (!existingRow) {
    throw new AdminCouponError('Coupon not found.', 404);
  }

  const existing = normalizeCoupon(existingRow as Record<string, unknown>);

  if (existing.times_used > 0) {
    throw new AdminCouponError(
      `Coupon "${existing.code}" has already been used ${existing.times_used} time(s). Deactivate it instead of deleting.`,
      409
    );
  }

  const { count: referencingOrdersCount, error: ordersError } = await adminClient
    .from('orders')
    .select('id', { count: 'exact', head: true })
    .ilike('coupon_code', existing.code);

  if (ordersError) {
    throw new AdminCouponError(
      `Failed to verify coupon order history: ${ordersError.message}`,
      500
    );
  }

  if ((referencingOrdersCount ?? 0) > 0) {
    throw new AdminCouponError(
      `Coupon "${existing.code}" is referenced by existing orders. Deactivate it instead of deleting.`,
      409
    );
  }

  const { error: deleteError } = await adminClient
    .from('coupons')
    .delete()
    .eq('id', couponId);

  if (deleteError) {
    throw new AdminCouponError(`Failed to delete coupon: ${deleteError.message}`, 500);
  }

  return { deletedId: couponId, code: existing.code };
}

export interface AdminCouponsRouteDeps {
  verifyAdmin: () => Promise<AdminRouteAuthResult>;
  getAdminClient: () => SupabaseClient;
}

export async function handleAdminCouponsGet(
  searchParams: URLSearchParams,
  deps: AdminCouponsRouteDeps
): Promise<AdminRouteResponsePayload> {
  try {
    const auth = await deps.verifyAdmin();
    if (auth.status === 'unauthenticated') {
      return { status: 401, body: { error: 'Authentication required' } };
    }
    if (auth.status === 'forbidden') {
      return { status: 403, body: { error: 'Administrative access required' } };
    }

    const search = searchParams.get('search') || '';
    const rawStatus = searchParams.get('status') || 'all';
    const rawType = searchParams.get('type') || 'all';

    const status: AdminCouponStatusFilter =
      rawStatus === 'active' || rawStatus === 'inactive' || rawStatus === 'expired'
        ? rawStatus
        : 'all';
    const type: AdminCouponTypeFilter =
      rawType === 'percentage' || rawType === 'flat' ? rawType : 'all';

    const adminClient = deps.getAdminClient();
    const coupons = await fetchAdminCoupons(adminClient, { search, status, type });
    return { status: 200, body: { coupons } };
  } catch (err) {
    const status = err instanceof AdminCouponError ? err.statusCode : 500;
    const message = err instanceof Error ? err.message : 'Failed to load coupons.';
    console.error('[GET /api/admin/coupons error]:', message);
    return { status, body: { error: message } };
  }
}

export async function handleAdminCouponsPost(
  rawBody: unknown,
  deps: AdminCouponsRouteDeps
): Promise<AdminRouteResponsePayload> {
  try {
    const auth = await deps.verifyAdmin();
    if (auth.status === 'unauthenticated') {
      return { status: 401, body: { error: 'Authentication required' } };
    }
    if (auth.status === 'forbidden') {
      return { status: 403, body: { error: 'Administrative access required' } };
    }

    if (!rawBody) {
      return { status: 400, body: { error: 'Invalid JSON request body.' } };
    }

    const adminClient = deps.getAdminClient();
    const coupon = await createAdminCoupon(adminClient, rawBody);
    return { status: 201, body: { coupon } };
  } catch (err) {
    const status = err instanceof AdminCouponError ? err.statusCode : 500;
    const message = err instanceof Error ? err.message : 'Failed to create coupon.';
    console.error('[POST /api/admin/coupons error]:', message);
    return { status, body: { error: message } };
  }
}

export async function handleAdminCouponPatch(
  couponId: string,
  rawBody: unknown,
  deps: AdminCouponsRouteDeps
): Promise<AdminRouteResponsePayload> {
  try {
    const auth = await deps.verifyAdmin();
    if (auth.status === 'unauthenticated') {
      return { status: 401, body: { error: 'Authentication required' } };
    }
    if (auth.status === 'forbidden') {
      return { status: 403, body: { error: 'Administrative access required' } };
    }

    if (!rawBody) {
      return { status: 400, body: { error: 'Invalid JSON request body.' } };
    }

    const adminClient = deps.getAdminClient();
    const coupon = await updateAdminCoupon(adminClient, couponId, rawBody);
    return { status: 200, body: { coupon } };
  } catch (err) {
    const status = err instanceof AdminCouponError ? err.statusCode : 500;
    const message = err instanceof Error ? err.message : 'Failed to update coupon.';
    console.error('[PATCH /api/admin/coupons/[id] error]:', message);
    return { status, body: { error: message } };
  }
}

export async function handleAdminCouponDelete(
  couponId: string,
  deps: AdminCouponsRouteDeps
): Promise<AdminRouteResponsePayload> {
  try {
    const auth = await deps.verifyAdmin();
    if (auth.status === 'unauthenticated') {
      return { status: 401, body: { error: 'Authentication required' } };
    }
    if (auth.status === 'forbidden') {
      return { status: 403, body: { error: 'Administrative access required' } };
    }

    const adminClient = deps.getAdminClient();
    const result = await deleteAdminCoupon(adminClient, couponId);
    return { status: 200, body: result };
  } catch (err) {
    const status = err instanceof AdminCouponError ? err.statusCode : 500;
    const message = err instanceof Error ? err.message : 'Failed to delete coupon.';
    console.error('[DELETE /api/admin/coupons/[id] error]:', message);
    return { status, body: { error: message } };
  }
}
