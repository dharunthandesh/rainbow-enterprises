import type { SupabaseClient } from '@supabase/supabase-js';
import { normalizeCategory, normalizeProduct } from '@/lib/products';
import type { Category, Product } from '@/lib/supabase';

export type AdminProductStatusFilter = 'all' | 'active' | 'inactive';
export type AdminProductStockFilter = 'all' | 'in_stock' | 'low_stock' | 'out_of_stock';

export interface AdminProductsQueryParams {
  page?: number;
  pageSize?: number;
  search?: string;
  categoryId?: string;
  status?: AdminProductStatusFilter;
  stock?: AdminProductStockFilter;
}

export interface AdminProductsListResult {
  products: Product[];
  categories: Category[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface AdminProductMutationData {
  name?: string;
  slug?: string;
  category_id?: string;
  description?: string;
  price?: number;
  original_price?: number | null;
  weight?: string;
  stock?: number;
  is_featured?: boolean;
  is_active?: boolean;
  image_url?: string;
}

export class AdminProductError extends Error {
  public statusCode: number;
  public code?: string;
  public currentProduct?: Product;

  constructor(
    message: string,
    statusCode = 400,
    options?: { code?: string; currentProduct?: Product }
  ) {
    super(message);
    this.name = 'AdminProductError';
    this.statusCode = statusCode;
    this.code = options?.code;
    this.currentProduct = options?.currentProduct;
  }
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isValidUuid(value: string): boolean {
  return UUID_REGEX.test(value.trim());
}

export function generateProductSlug(name: string, weight?: string): string {
  const raw = weight && weight.trim() ? `${name} ${weight}` : name;
  return raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-+|-+$)/g, '');
}

export function isValidImageUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('/')) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function validateAdminProductPayload(
  rawInput: unknown,
  options: { partial?: boolean } = {}
): { ok: true; data: AdminProductMutationData } | { ok: false; error: string } {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return { ok: false, error: 'Invalid product payload.' };
  }

  const input = rawInput as Record<string, unknown>;
  const partial = Boolean(options.partial);
  const data: AdminProductMutationData = {};

  if (!partial || input.name !== undefined) {
    if (typeof input.name !== 'string' || input.name.trim().length < 2) {
      return { ok: false, error: 'Product name must be at least 2 characters.' };
    }
    if (input.name.trim().length > 200) {
      return { ok: false, error: 'Product name must be 200 characters or fewer.' };
    }
    data.name = input.name.trim();
  }

  if (!partial || input.weight !== undefined) {
    if (typeof input.weight !== 'string' || !input.weight.trim()) {
      return { ok: false, error: 'Weight / pack size is required (e.g. 500ml, 250g).' };
    }
    if (input.weight.trim().length > 50) {
      return { ok: false, error: 'Weight / pack size must be 50 characters or fewer.' };
    }
    data.weight = input.weight.trim();
  }

  if (!partial || input.slug !== undefined) {
    const rawSlug =
      typeof input.slug === 'string' && input.slug.trim()
        ? input.slug.trim().toLowerCase()
        : data.name
          ? generateProductSlug(data.name, data.weight)
          : '';

    if (!rawSlug || !SLUG_REGEX.test(rawSlug)) {
      return {
        ok: false,
        error: 'SKU slug must contain only lowercase letters, numbers, and hyphens.',
      };
    }
    data.slug = rawSlug;
  }

  if (!partial || input.category_id !== undefined) {
    if (typeof input.category_id !== 'string' || !isValidUuid(input.category_id)) {
      return { ok: false, error: 'Please select a valid category.' };
    }
    data.category_id = input.category_id.trim();
  }

  if (!partial || input.price !== undefined) {
    const parsedPrice = Number(input.price);
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0) {
      return { ok: false, error: 'Price must be a valid non-negative number.' };
    }
    data.price = Math.round(parsedPrice * 100) / 100;
  }

  if (input.original_price !== undefined) {
    if (input.original_price === null || input.original_price === '') {
      data.original_price = null;
    } else {
      const parsedOriginal = Number(input.original_price);
      if (!Number.isFinite(parsedOriginal) || parsedOriginal < 0) {
        return { ok: false, error: 'Original price must be a valid non-negative number.' };
      }
      data.original_price = Math.round(parsedOriginal * 100) / 100;
    }
  } else if (!partial) {
    data.original_price = null;
  }

  if (
    data.price !== undefined &&
    data.original_price !== undefined &&
    data.original_price !== null &&
    data.original_price < data.price
  ) {
    return {
      ok: false,
      error: 'Original price must be greater than or equal to the selling price.',
    };
  }

  if (!partial || input.stock !== undefined) {
    const parsedStock = Number(input.stock);
    if (!Number.isFinite(parsedStock) || !Number.isInteger(parsedStock) || parsedStock < 0) {
      return { ok: false, error: 'Stock must be a whole number of 0 or more.' };
    }
    data.stock = parsedStock;
  }

  if (input.is_featured !== undefined) {
    if (typeof input.is_featured !== 'boolean') {
      return { ok: false, error: 'Featured flag must be a boolean.' };
    }
    data.is_featured = input.is_featured;
  } else if (!partial) {
    data.is_featured = false;
  }

  if (input.is_active !== undefined) {
    if (typeof input.is_active !== 'boolean') {
      return { ok: false, error: 'Active status must be a boolean.' };
    }
    data.is_active = input.is_active;
  } else if (!partial) {
    data.is_active = true;
  }

  if (input.image_url !== undefined) {
    if (typeof input.image_url !== 'string' || !isValidImageUrl(input.image_url)) {
      return {
        ok: false,
        error: 'Image URL must be a relative path (/...) or a valid http/https URL.',
      };
    }
    data.image_url = input.image_url.trim();
  } else if (!partial) {
    data.image_url = '';
  }

  if (input.description !== undefined) {
    if (typeof input.description !== 'string') {
      return { ok: false, error: 'Description must be text.' };
    }
    if (input.description.trim().length > 4000) {
      return { ok: false, error: 'Description must be 4000 characters or fewer.' };
    }
    data.description = input.description.trim();
  } else if (!partial) {
    data.description = '';
  }

  if (partial && Object.keys(data).length === 0) {
    return { ok: false, error: 'No product fields provided to update.' };
  }

  return { ok: true, data };
}

/**
 * Fetches paginated live products (active + inactive) and categories for the admin Products tab.
 * Called server-side with the verified admin Supabase client so inactive SKUs remain visible.
 */
export async function fetchAdminProducts(
  supabase: SupabaseClient,
  params: AdminProductsQueryParams = {}
): Promise<AdminProductsListResult> {
  const pageSize = Math.min(Math.max(1, Math.floor(params.pageSize ?? 20)), 100);
  const requestedPage = Math.max(1, Math.floor(params.page ?? 1));
  const search = (params.search || '').trim();
  const categoryId = (params.categoryId || 'all').trim();
  const status = params.status || 'all';
  const stock = params.stock || 'all';

  const categoriesPromise = supabase
    .from('categories')
    .select('*')
    .order('name', { ascending: true });

  const buildProductsQuery = (from: number, to: number) => {
    let query = supabase
      .from('products')
      .select('*', { count: 'exact' });

    if (categoryId && categoryId !== 'all') {
      query = query.eq('category_id', categoryId);
    }

    if (status === 'active') {
      query = query.eq('is_active', true);
    } else if (status === 'inactive') {
      query = query.eq('is_active', false);
    }

    if (stock === 'in_stock') {
      query = query.gt('stock', 0);
    } else if (stock === 'low_stock') {
      query = query.gt('stock', 0).lte('stock', 10);
    } else if (stock === 'out_of_stock') {
      query = query.lte('stock', 0);
    }

    if (search) {
      const safeTerm = search.replace(/[%_,()]/g, '').trim();
      if (safeTerm) {
        if (isValidUuid(safeTerm)) {
          query = query.or(`id.eq.${safeTerm},name.ilike.%${safeTerm}%,slug.ilike.%${safeTerm}%`);
        } else {
          query = query.or(`name.ilike.%${safeTerm}%,slug.ilike.%${safeTerm}%`);
        }
      }
    }

    return query
      .order('name', { ascending: true })
      .order('price', { ascending: true })
      .range(from, to);
  };

  const from = (requestedPage - 1) * pageSize;
  const to = from + pageSize - 1;

  const [categoriesRes, productsRes] = await Promise.all([
    categoriesPromise,
    buildProductsQuery(from, to),
  ]);

  if (categoriesRes.error) {
    throw new AdminProductError(`Failed to load categories: ${categoriesRes.error.message}`, 500);
  }
  if (productsRes.error) {
    throw new AdminProductError(`Failed to load products: ${productsRes.error.message}`, 500);
  }

  const totalCount = productsRes.count ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const clampedPage = Math.min(requestedPage, totalPages);

  let finalRows = productsRes.data || [];
  if (requestedPage > totalPages && totalCount > 0) {
    const clampedFrom = (clampedPage - 1) * pageSize;
    const clampedRes = await buildProductsQuery(clampedFrom, clampedFrom + pageSize - 1);
    if (clampedRes.error) {
      throw new AdminProductError(`Failed to load products: ${clampedRes.error.message}`, 500);
    }
    finalRows = clampedRes.data || [];
  }

  return {
    products: finalRows.map(normalizeProduct),
    categories: (categoriesRes.data || []).map(normalizeCategory),
    totalCount,
    page: clampedPage,
    pageSize,
    totalPages,
  };
}

async function assertCategoryExists(adminClient: SupabaseClient, categoryId: string) {
  const { data, error } = await adminClient
    .from('categories')
    .select('id')
    .eq('id', categoryId)
    .maybeSingle();

  if (error) {
    throw new AdminProductError(`Failed to verify category: ${error.message}`, 500);
  }
  if (!data) {
    throw new AdminProductError('Selected category does not exist.', 400);
  }
}

async function assertNoDuplicateSkuOrVariant(
  adminClient: SupabaseClient,
  params: { slug: string; name: string; weight: string; excludeId?: string }
) {
  let slugQuery = adminClient
    .from('products')
    .select('id')
    .ilike('slug', params.slug);

  if (params.excludeId) {
    slugQuery = slugQuery.neq('id', params.excludeId);
  }

  const { data: slugMatch, error: slugErr } = await slugQuery.limit(1).maybeSingle();
  if (slugErr) {
    throw new AdminProductError(`Failed to verify SKU slug uniqueness: ${slugErr.message}`, 500);
  }
  if (slugMatch) {
    throw new AdminProductError(
      `A product SKU with slug "${params.slug}" already exists.`,
      409
    );
  }

  let variantQuery = adminClient
    .from('products')
    .select('id')
    .ilike('name', params.name)
    .ilike('weight', params.weight);

  if (params.excludeId) {
    variantQuery = variantQuery.neq('id', params.excludeId);
  }

  const { data: variantMatch, error: variantErr } = await variantQuery.limit(1).maybeSingle();
  if (variantErr) {
    throw new AdminProductError(`Failed to verify variant uniqueness: ${variantErr.message}`, 500);
  }
  if (variantMatch) {
    throw new AdminProductError(
      `A variant for "${params.name}" (${params.weight}) already exists.`,
      409
    );
  }
}

/**
 * Creates a new product SKU record in public.products (server-only, verified admin required).
 */
export async function createAdminProduct(
  adminClient: SupabaseClient,
  rawInput: unknown
): Promise<Product> {
  const validation = validateAdminProductPayload(rawInput, { partial: false });
  if (!validation.ok) {
    throw new AdminProductError(validation.error, 400);
  }

  const payload = validation.data;
  await assertCategoryExists(adminClient, payload.category_id!);
  await assertNoDuplicateSkuOrVariant(adminClient, {
    slug: payload.slug!,
    name: payload.name!,
    weight: payload.weight!,
  });

  const insertRecord = {
    name: payload.name!,
    slug: payload.slug!,
    category_id: payload.category_id!,
    description: payload.description || '',
    price: payload.price!,
    original_price: payload.original_price ?? null,
    weight: payload.weight!,
    stock: payload.stock!,
    is_featured: payload.is_featured ?? false,
    is_active: payload.is_active ?? true,
    image_url: payload.image_url || '',
    images: payload.image_url ? [payload.image_url] : [],
  };

  const { data, error } = await adminClient
    .from('products')
    .insert(insertRecord)
    .select('*')
    .single();

  if (error) {
    throw new AdminProductError(`Failed to create product: ${error.message}`, 500);
  }

  return normalizeProduct(data);
}

export interface AdminProductConcurrencyTokens {
  expectedUpdatedAt?: string;
  expectedStock?: number;
  expectedStockVersion?: number;
}

export function extractAdminProductConcurrencyTokens(
  rawInput: unknown
): { ok: true; tokens: AdminProductConcurrencyTokens } | { ok: false; error: string } {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return { ok: true, tokens: {} };
  }

  const input = rawInput as Record<string, unknown>;
  const tokens: AdminProductConcurrencyTokens = {};

  if (input.expectedUpdatedAt !== undefined && input.expectedUpdatedAt !== null) {
    if (typeof input.expectedUpdatedAt !== 'string' || !input.expectedUpdatedAt.trim()) {
      return { ok: false, error: 'expectedUpdatedAt must be a valid timestamp string.' };
    }
    const parsedTime = Date.parse(input.expectedUpdatedAt.trim());
    if (!Number.isFinite(parsedTime)) {
      return { ok: false, error: 'expectedUpdatedAt must be a valid ISO timestamp.' };
    }
    tokens.expectedUpdatedAt = input.expectedUpdatedAt.trim();
  }

  if (input.expectedStock !== undefined && input.expectedStock !== null) {
    const parsedStock = Number(input.expectedStock);
    if (!Number.isInteger(parsedStock) || parsedStock < 0) {
      return { ok: false, error: 'expectedStock must be a non-negative integer.' };
    }
    tokens.expectedStock = parsedStock;
  }

  if (input.expectedStockVersion !== undefined && input.expectedStockVersion !== null) {
    const parsedVersion = Number(input.expectedStockVersion);
    if (!Number.isInteger(parsedVersion) || parsedVersion < 1) {
      return { ok: false, error: 'expectedStockVersion must be a positive integer.' };
    }
    tokens.expectedStockVersion = parsedVersion;
  }

  return { ok: true, tokens };
}

const ISO_TIMESTAMP_REGEX =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})$/i;

function normalizePrecisionTimestamp(
  rawValue: string
): { epochSeconds: number; nanos: string } | null {
  const trimmed = rawValue.trim();
  const match = ISO_TIMESTAMP_REGEX.exec(trimmed);
  if (!match) {
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) return null;
    const wholeSec = Math.floor(ms / 1000);
    const remMs = ((ms % 1000) + 1000) % 1000;
    return {
      epochSeconds: wholeSec,
      nanos: String(remMs).padStart(3, '0') + '000000',
    };
  }

  const [, datePart, timePart, fracPart = '', tzPart] = match;
  const normalizedTz =
    tzPart.toUpperCase() === 'Z'
      ? 'Z'
      : tzPart.includes(':')
        ? tzPart
        : `${tzPart.slice(0, 3)}:${tzPart.slice(3)}`;

  const baseMs = Date.parse(`${datePart}T${timePart}${normalizedTz}`);
  if (!Number.isFinite(baseMs)) return null;

  return {
    epochSeconds: Math.floor(baseMs / 1000),
    nanos: fracPart.slice(0, 9).padEnd(9, '0'),
  };
}

export function updatedAtMatches(
  currentUpdatedAt: string | undefined,
  expectedUpdatedAt: string
): boolean {
  if (!currentUpdatedAt) return false;
  if (currentUpdatedAt.trim() === expectedUpdatedAt.trim()) return true;
  const current = normalizePrecisionTimestamp(currentUpdatedAt);
  const expected = normalizePrecisionTimestamp(expectedUpdatedAt);
  return (
    current !== null &&
    expected !== null &&
    current.epochSeconds === expected.epochSeconds &&
    current.nanos === expected.nanos
  );
}

/**
 * Updates an existing product SKU record in public.products with optimistic concurrency protection
 * so stale admin forms cannot silently overwrite concurrent checkout/admin stock or metadata changes.
 */
export async function updateAdminProduct(
  adminClient: SupabaseClient,
  productId: string,
  rawInput: unknown
): Promise<Product> {
  if (!isValidUuid(productId)) {
    throw new AdminProductError('Invalid product ID.', 400);
  }

  const validation = validateAdminProductPayload(rawInput, { partial: true });
  if (!validation.ok) {
    throw new AdminProductError(validation.error, 400);
  }

  const tokenCheck = extractAdminProductConcurrencyTokens(rawInput);
  if (!tokenCheck.ok) {
    throw new AdminProductError(tokenCheck.error, 400);
  }
  const { expectedUpdatedAt, expectedStock, expectedStockVersion } = tokenCheck.tokens;
  const updates = validation.data;

  const isStockOnlyWithToken =
    updates.stock !== undefined &&
    Object.keys(updates).length === 1 &&
    (expectedStock !== undefined || expectedStockVersion !== undefined);

  if (expectedUpdatedAt === undefined && !isStockOnlyWithToken) {
    throw new AdminProductError(
      updates.stock !== undefined
        ? 'Updating product stock requires expectedUpdatedAt, expectedStock, or expectedStockVersion to prevent overwriting concurrent orders.'
        : 'Updating product details requires expectedUpdatedAt to prevent overwriting concurrent edits.',
      400,
      { code: 'CONCURRENCY_TOKEN_REQUIRED' }
    );
  }

  const { data: existingRow, error: fetchError } = await adminClient
    .from('products')
    .select('*')
    .eq('id', productId)
    .maybeSingle();

  if (fetchError) {
    throw new AdminProductError(`Failed to load existing product: ${fetchError.message}`, 500);
  }
  if (!existingRow) {
    throw new AdminProductError('Product not found.', 404);
  }

  const existing = normalizeProduct(existingRow);

  if (
    (expectedUpdatedAt !== undefined && !updatedAtMatches(existing.updated_at, expectedUpdatedAt)) ||
    (expectedStock !== undefined && existing.stock !== expectedStock) ||
    (expectedStockVersion !== undefined &&
      existing.stock_version !== undefined &&
      existing.stock_version !== expectedStockVersion)
  ) {
    throw new AdminProductError(
      `Product "${existing.name} (${existing.weight})" was updated concurrently (current stock: ${existing.stock}). Refresh the latest values before retrying.`,
      409,
      { code: 'CONCURRENCY_CONFLICT', currentProduct: existing }
    );
  }

  const effectivePrice = updates.price !== undefined ? updates.price : existing.price;
  const effectiveOriginalPrice =
    updates.original_price !== undefined
      ? updates.original_price
      : existing.original_price ?? null;

  if (effectiveOriginalPrice !== null && effectiveOriginalPrice < effectivePrice) {
    throw new AdminProductError(
      'Original price must be greater than or equal to the selling price.',
      400
    );
  }

  if (updates.category_id && updates.category_id !== existing.category_id) {
    await assertCategoryExists(adminClient, updates.category_id);
  }

  const effectiveSlug = updates.slug ?? existing.slug;
  const effectiveName = updates.name ?? existing.name;
  const effectiveWeight = updates.weight ?? existing.weight;

  if (
    updates.slug !== undefined ||
    updates.name !== undefined ||
    updates.weight !== undefined
  ) {
    await assertNoDuplicateSkuOrVariant(adminClient, {
      slug: effectiveSlug,
      name: effectiveName,
      weight: effectiveWeight,
      excludeId: productId,
    });
  }

  const updatePatch: Record<string, unknown> = { ...updates };

  // Preserve multi-angle images if present, updating primary image cleanly when image_url changes
  if (updates.image_url !== undefined) {
    const existingImages = Array.isArray(existing.images) ? existing.images : [];
    if (!updates.image_url) {
      updatePatch.images = existingImages.filter((img) => img !== existing.image_url);
    } else if (existingImages.length === 0) {
      updatePatch.images = [updates.image_url];
    } else if (existingImages[0] === existing.image_url) {
      updatePatch.images = [
        updates.image_url,
        ...existingImages.slice(1).filter((img) => img !== updates.image_url),
      ];
    } else {
      updatePatch.images = [
        updates.image_url,
        ...existingImages.filter((img) => img !== updates.image_url),
      ];
    }
  }

  let updateQuery = adminClient
    .from('products')
    .update(updatePatch)
    .eq('id', productId);

  if (expectedUpdatedAt !== undefined) {
    updateQuery = updateQuery.eq('updated_at', String((existingRow as Record<string, unknown>).updated_at));
  }
  if (expectedStock !== undefined) {
    updateQuery = updateQuery.eq('stock', existing.stock);
  }
  if (expectedStockVersion !== undefined && existing.stock_version !== undefined) {
    updateQuery = updateQuery.eq('stock_version', existing.stock_version);
  }

  const { data: updatedRow, error: updateError } = await updateQuery
    .select('*')
    .maybeSingle();

  if (updateError) {
    throw new AdminProductError(`Failed to update product: ${updateError.message}`, 500);
  }

  if (!updatedRow) {
    const { data: latestRow } = await adminClient
      .from('products')
      .select('*')
      .eq('id', productId)
      .maybeSingle();
    const latestProduct = latestRow ? normalizeProduct(latestRow) : undefined;
    throw new AdminProductError(
      latestProduct
        ? `Product "${latestProduct.name} (${latestProduct.weight})" changed concurrently while saving (current stock: ${latestProduct.stock}). Refresh the latest values before retrying.`
        : 'Product changed concurrently while saving. Refresh the latest values before retrying.',
      409,
      { code: 'CONCURRENCY_CONFLICT', currentProduct: latestProduct }
    );
  }

  return normalizeProduct(updatedRow);
}

export interface AdminRouteAuthResult {
  status: 'unauthenticated' | 'forbidden' | 'authorized';
  user?: { id: string } | null;
  userId?: string | null;
}

export interface AdminProductsRouteDeps {
  verifyAdmin: () => Promise<AdminRouteAuthResult>;
  getAdminClient: () => SupabaseClient;
  revalidateStorefront?: (slug?: string) => void;
}

export interface AdminRouteResponsePayload {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Authorization-first GET handler logic for /api/admin/products.
 * Verifies admin session before instantiating the server-only admin client for reads.
 */
export async function handleAdminProductsGet(
  searchParams: URLSearchParams,
  deps: AdminProductsRouteDeps
): Promise<AdminRouteResponsePayload> {
  try {
    const auth = await deps.verifyAdmin();

    if (auth.status === 'unauthenticated') {
      return { status: 401, body: { error: 'Authentication required' } };
    }
    if (auth.status === 'forbidden') {
      return { status: 403, body: { error: 'Administrative access required' } };
    }

    const page = Number(searchParams.get('page') || '1');
    const pageSize = Number(searchParams.get('pageSize') || '20');
    const search = searchParams.get('search') || '';
    const categoryId = searchParams.get('categoryId') || 'all';
    const rawStatus = searchParams.get('status') || 'all';
    const rawStock = searchParams.get('stock') || 'all';

    const status: AdminProductStatusFilter =
      rawStatus === 'active' || rawStatus === 'inactive' ? rawStatus : 'all';
    const stock: AdminProductStockFilter =
      rawStock === 'in_stock' || rawStock === 'low_stock' || rawStock === 'out_of_stock'
        ? rawStock
        : 'all';

    const adminClient = deps.getAdminClient();
    const result = await fetchAdminProducts(adminClient, {
      page,
      pageSize,
      search,
      categoryId,
      status,
      stock,
    });

    return { status: 200, body: result as unknown as Record<string, unknown> };
  } catch (err) {
    const status = err instanceof AdminProductError ? err.statusCode : 500;
    const message = err instanceof Error ? err.message : 'Failed to load products.';
    console.error('[GET /api/admin/products error]:', message);
    return { status, body: { error: message } };
  }
}

/**
 * Authorization-first POST handler logic for /api/admin/products.
 */
export async function handleAdminProductsPost(
  rawBody: unknown,
  deps: AdminProductsRouteDeps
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
    const product = await createAdminProduct(adminClient, rawBody);
    deps.revalidateStorefront?.(product.slug);

    return { status: 201, body: { product } };
  } catch (err) {
    const status = err instanceof AdminProductError ? err.statusCode : 500;
    const message = err instanceof Error ? err.message : 'Failed to create product.';
    console.error('[POST /api/admin/products error]:', message);
    return { status, body: { error: message } };
  }
}

/**
 * Authorization-first PATCH handler logic for /api/admin/products/[id].
 */
export async function handleAdminProductPatch(
  productId: string,
  rawBody: unknown,
  deps: AdminProductsRouteDeps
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
    const product = await updateAdminProduct(adminClient, productId, rawBody);
    deps.revalidateStorefront?.(product.slug);

    return { status: 200, body: { product } };
  } catch (err) {
    const status = err instanceof AdminProductError ? err.statusCode : 500;
    const message = err instanceof Error ? err.message : 'Failed to update product.';
    console.error('[PATCH /api/admin/products/[id] error]:', message);
    return {
      status,
      body: {
        error: message,
        ...(err instanceof AdminProductError && err.code ? { code: err.code } : {}),
        ...(err instanceof AdminProductError && err.currentProduct
          ? { currentProduct: err.currentProduct }
          : {}),
      },
    };
  }
}
