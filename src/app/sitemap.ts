import type { MetadataRoute } from 'next';
import { getProducts } from '@/lib/products';
import { getSitemapBaseUrl } from '@/lib/seo/site';

export const PUBLIC_SITEMAP_PATHS = [
  '/',
  '/shop',
  '/about',
  '/corporate-gifting',
  '/wellness',
  '/contact',
  '/faq',
  '/shipping-policy',
  '/returns-policy',
  '/privacy-policy',
  '/terms',
] as const;

export function buildStaticSitemapEntries(baseUrl: string, lastModified: string): MetadataRoute.Sitemap {
  return PUBLIC_SITEMAP_PATHS.map((pathname) => ({
    url: pathname === '/' ? baseUrl : `${baseUrl}${pathname}`,
    lastModified,
    changeFrequency: pathname === '/' || pathname === '/shop' ? 'daily' : 'monthly',
    priority: pathname === '/' ? 1.0 : pathname === '/shop' ? 0.9 : 0.6,
  }));
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const baseUrl = getSitemapBaseUrl();
  const currentDate = new Date().toISOString();

  const staticRoutes = buildStaticSitemapEntries(baseUrl, currentDate);

  // Dynamic product routes from active Supabase products
  let productRoutes: MetadataRoute.Sitemap = [];
  try {
    const products = await getProducts();
    const seenSlugs = new Set<string>();

    productRoutes = products
      .filter((product) => {
        if (!product.slug || !product.is_active) return false;
        if (seenSlugs.has(product.slug)) return false;
        seenSlugs.add(product.slug);
        return true;
      })
      .map((product) => ({
        url: `${baseUrl}/shop/${product.slug}`,
        lastModified: product.updated_at || product.created_at || currentDate,
        changeFrequency: 'weekly',
        priority: 0.8,
      }));
  } catch (error) {
    console.error('[Sitemap] Failed to fetch active products from Supabase:', error);
    productRoutes = [];
  }

  return [...staticRoutes, ...productRoutes];
}
