import { getBrowserSupabaseClient, isSupabaseConfigured } from '@/lib/supabase';
import type { Product, Category } from '@/lib/supabase';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Custom error class for Supabase product & category query operations.
 * Preserves the database error code, details, and hint without leaking sensitive credentials.
 */
export class ProductQueryError extends Error {
  public code?: string;
  public details?: string;
  public hint?: string;

  constructor(
    message: string,
    originalError?: { code?: string; details?: string; hint?: string } | null
  ) {
    super(message);
    this.name = 'ProductQueryError';
    if (originalError) {
      this.code = originalError.code;
      this.details = originalError.details;
      this.hint = originalError.hint;
    }
  }
}

/**
 * Options common to product and category query functions.
 */
export interface ProductQueryOptions {
  /**
   * Optional custom Supabase client.
   * If provided, queries will use this client.
   * If omitted, the function automatically resolves the server Supabase client in server
   * runtimes and the browser singleton in client runtimes.
   */
  client?: SupabaseClient;
}

/**
 * Options for filtering, searching, and sorting products.
 */
export interface GetProductsOptions extends ProductQueryOptions {
  /** Filter by category UUID */
  categoryId?: string;
  /** Filter by category slug (e.g. 'cold-pressed-oils') */
  categorySlug?: string;
  /** Filter only products marked as is_featured = true */
  isFeaturedOnly?: boolean;
  /** Filter by search term matching product name or description */
  searchQuery?: string;
  /** Sort order for returned products */
  sortBy?: 'featured' | 'price-low' | 'price-high' | 'name';
  /** Maximum number of products to return */
  limit?: number;
  /** Number of products to skip (for pagination) */
  offset?: number;
}

/**
 * Safely resolves the appropriate Supabase client.
 * Resolves the Supabase client for product queries.
 * In server environments, uses the server client instance.
 * In client browser environments, uses the singleton browser client from @/lib/supabase.
 */
export async function getActiveClient(customClient?: SupabaseClient): Promise<SupabaseClient> {
  if (customClient) {
    return customClient;
  }
  if (!isSupabaseConfigured) {
    throw new ProductQueryError(
      'Store database connection is not configured for this environment (NEXT_PUBLIC_SUPABASE_URL / key missing or placeholder).'
    );
  }
  return getBrowserSupabaseClient();
}

/**
 * Percent-encodes local `/public` asset path segments cleanly (escaping spaces as `%20`
 * and ampersands as `%26` idempotently) without mutating stored database records.
 */
export function encodePublicAssetPath(url: string): string {
  const trimmed = url.trim();
  if (!trimmed || !trimmed.startsWith('/')) {
    return trimmed;
  }
  return (
    '/' +
    trimmed
      .slice(1)
      .split('/')
      .map((segment) => {
        try {
          return encodeURIComponent(decodeURIComponent(segment));
        } catch {
          return encodeURIComponent(segment);
        }
      })
      .join('/')
  );
}

/**
 * Normalizes raw database product records into strictly-typed Product objects.
 * Handles nullable columns, enforces numeric price/stock types, and sets up image fallbacks safely.
 */
export function normalizeProduct(raw: Record<string, unknown>): Product {
  const images =
    Array.isArray(raw.images) && raw.images.length > 0
      ? raw.images.map((item) => String(item))
      : raw.image_url
        ? [String(raw.image_url)]
        : [];

  return {
    id: String(raw.id),
    category_id: String(raw.category_id),
    name: String(raw.name),
    slug: String(raw.slug),
    description: raw.description != null ? String(raw.description) : '',
    price: Number(raw.price),
    original_price: raw.original_price != null ? Number(raw.original_price) : null,
    weight: String(raw.weight ?? ''),
    stock: Number(raw.stock ?? 0),
    ...(typeof raw.stock_version === 'number' || (typeof raw.stock_version === 'string' && /^\d+$/.test(raw.stock_version))
      ? { stock_version: Number(raw.stock_version) }
      : {}),
    is_featured: Boolean(raw.is_featured),
    is_active: Boolean(raw.is_active ?? true),
    image_url: raw.image_url != null ? String(raw.image_url) : '',
    images,
    created_at: String(raw.created_at),
    updated_at: raw.updated_at ? String(raw.updated_at) : undefined,
  };
}

/**
 * Normalizes raw database category records into strictly-typed Category objects.
 */
export function normalizeCategory(raw: Record<string, unknown>): Category {
  return {
    id: String(raw.id),
    name: String(raw.name),
    slug: String(raw.slug),
    description: raw.description != null ? String(raw.description) : null,
    image_url: raw.image_url != null ? String(raw.image_url) : null,
    created_at: String(raw.created_at),
    updated_at: raw.updated_at ? String(raw.updated_at) : undefined,
  };
}

/**
 * Retrieves all categories from the public.categories table, ordered alphabetically by name.
 * Schema note: Categories have no is_active column; all categories in the database are returned.
 */
export async function getCategories(options?: ProductQueryOptions): Promise<Category[]> {
  const client = await getActiveClient(options?.client);

  const { data, error } = await client
    .from('categories')
    .select('*')
    .order('name', { ascending: true });

  if (error) {
    console.error('[Supabase getCategories error]:', { message: error.message, code: error.code });
    throw new ProductQueryError(`Failed to fetch categories: ${error.message}`, error);
  }

  return (data || []).map(normalizeCategory);
}

/**
 * Retrieves a single category by its unique slug.
 */
export async function getCategoryBySlug(
  slug: string,
  options?: ProductQueryOptions
): Promise<Category | null> {
  const client = await getActiveClient(options?.client);

  const { data, error } = await client
    .from('categories')
    .select('*')
    .eq('slug', slug.trim())
    .maybeSingle();

  if (error) {
    console.error('[Supabase getCategoryBySlug error]:', { slug, message: error.message, code: error.code });
    throw new ProductQueryError(`Failed to fetch category with slug "${slug}": ${error.message}`, error);
  }

  if (!data) return null;
  return normalizeCategory(data);
}

/**
 * Retrieves products matching the given filter criteria from public.products.
 * Automatically enforces is_active = true for public storefront visibility.
 */
export async function getProducts(options?: GetProductsOptions): Promise<Product[]> {
  const client = await getActiveClient(options?.client);

  let targetCategoryId = options?.categoryId;

  // If a category slug was provided instead of UUID, resolve the category ID first
  if (!targetCategoryId && options?.categorySlug && options.categorySlug !== 'all') {
    const category = await getCategoryBySlug(options.categorySlug, { client });
    if (!category) {
      // Slug does not exist in database -> return empty list (0 products found)
      return [];
    }
    targetCategoryId = category.id;
  }

  let query = client
    .from('products')
    .select('*')
    .eq('is_active', true);

  if (targetCategoryId) {
    query = query.eq('category_id', targetCategoryId);
  }

  if (options?.isFeaturedOnly) {
    query = query.eq('is_featured', true);
  }

  if (options?.searchQuery && options.searchQuery.trim() !== '') {
    const term = `%${options.searchQuery.trim()}%`;
    query = query.or(`name.ilike.${term},description.ilike.${term}`);
  }

  // Apply sorting
  switch (options?.sortBy) {
    case 'price-low':
      query = query.order('price', { ascending: true });
      break;
    case 'price-high':
      query = query.order('price', { ascending: false });
      break;
    case 'name':
      query = query.order('name', { ascending: true });
      break;
    case 'featured':
    default:
      query = query.order('is_featured', { ascending: false }).order('name', { ascending: true });
      break;
  }

  if (options?.limit) {
    if (options?.offset) {
      query = query.range(options.offset, options.offset + options.limit - 1);
    } else {
      query = query.limit(options.limit);
    }
  }

  const { data, error } = await query;

  if (error) {
    console.error('[Supabase getProducts error]:', { message: error.message, code: error.code });
    throw new ProductQueryError(`Failed to fetch products: ${error.message}`, error);
  }

  return (data || []).map(normalizeProduct);
}

/**
 * Retrieves a single active product by its unique SKU slug.
 * Exclusively returns active products (is_active = true).
 */
export async function getProductBySlug(
  slug: string,
  options?: ProductQueryOptions
): Promise<Product | null> {
  const client = await getActiveClient(options?.client);

  const { data, error } = await client
    .from('products')
    .select('*')
    .eq('slug', slug.trim())
    .eq('is_active', true)
    .maybeSingle();

  if (error) {
    console.error('[Supabase getProductBySlug error]:', { slug, message: error.message, code: error.code });
    throw new ProductQueryError(`Failed to fetch product "${slug}": ${error.message}`, error);
  }

  if (!data) return null;
  return normalizeProduct(data);
}

/**
 * Retrieves featured active products for storefront homepage showcases.
 * Strictly enforces is_featured = true AND is_active = true.
 */
export async function getFeaturedProducts(
  limit = 4,
  options?: ProductQueryOptions
): Promise<Product[]> {
  const client = await getActiveClient(options?.client);

  const { data, error } = await client
    .from('products')
    .select('*')
    .eq('is_featured', true)
    .eq('is_active', true)
    .order('name', { ascending: true })
    .limit(limit);

  if (error) {
    console.error('[Supabase getFeaturedProducts error]:', { message: error.message, code: error.code });
    throw new ProductQueryError(`Failed to fetch featured products: ${error.message}`, error);
  }

  return (data || []).map(normalizeProduct);
}

/**
 * Retrieves all active variant SKUs sharing the same product name.
 * Different package sizes (e.g. 100ml, 250ml, 500ml, 1kg) are stored as distinct rows.
 * Results are ordered by price ascending to display progressive variant options.
 * Preserves individual SKU IDs, stocks, and authoritative database prices.
 */
export async function getProductVariants(
  productName: string,
  options?: ProductQueryOptions
): Promise<Product[]> {
  const client = await getActiveClient(options?.client);

  const { data, error } = await client
    .from('products')
    .select('*')
    .eq('name', productName.trim())
    .eq('is_active', true)
    .order('price', { ascending: true });

  if (error) {
    console.error('[Supabase getProductVariants error]:', { productName, message: error.message, code: error.code });
    throw new ProductQueryError(`Failed to fetch variants for "${productName}": ${error.message}`, error);
  }

  return (data || []).map(normalizeProduct);
}

/**
 * Retrieves related products in the same category, explicitly excluding the current product SKU.
 * Strictly enforces is_active = true.
 */
export async function getRelatedProducts(
  categoryId: string,
  excludeProductId: string,
  limit = 4,
  options?: ProductQueryOptions
): Promise<Product[]> {
  const client = await getActiveClient(options?.client);

  const { data, error } = await client
    .from('products')
    .select('*')
    .eq('category_id', categoryId)
    .neq('id', excludeProductId)
    .eq('is_active', true)
    .order('name', { ascending: true })
    .limit(limit);

  if (error) {
    console.error('[Supabase getRelatedProducts error]:', { categoryId, excludeProductId, message: error.message, code: error.code });
    throw new ProductQueryError(`Failed to fetch related products: ${error.message}`, error);
  }

  return (data || []).map(normalizeProduct);
}

/**
 * Retrieves products matching the given list of product UUIDs.
 * Used for synchronizing persisted cart items against live Supabase prices, stock, and availability.
 * Note: Public RLS returns only rows where is_active = true for non-admin sessions, so
 * deactivated or deleted products will be omitted from the returned array.
 */
export async function getProductsByIds(
  ids: string[],
  options?: ProductQueryOptions
): Promise<Product[]> {
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const validIds = Array.from(
    new Set(ids.map((id) => id.trim()).filter((id) => uuidRegex.test(id)))
  );

  if (validIds.length === 0) {
    return [];
  }

  const client = await getActiveClient(options?.client);

  const { data, error } = await client
    .from('products')
    .select('*')
    .in('id', validIds);

  if (error) {
    console.error('[Supabase getProductsByIds error]:', { message: error.message, code: error.code });
    throw new ProductQueryError(`Failed to fetch products by IDs: ${error.message}`, error);
  }

  return (data || []).map(normalizeProduct);
}
