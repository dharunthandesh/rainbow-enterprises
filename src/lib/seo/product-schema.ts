import type { Product } from '@/lib/supabase';

export function serializeJsonLd(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}

function resolveProductImageUrl(imagePath: string, productionSiteUrl: URL | null): string {
  const trimmed = imagePath.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  if (productionSiteUrl && trimmed.startsWith('/')) {
    return new URL(trimmed, productionSiteUrl).toString();
  }
  return trimmed;
}

/**
 * Generates Schema.org Product JSON-LD strictly from live product record fields.
 * Never fabricates aggregateRating, review counts, or unverified offers.
 */
export function buildProductJsonLd(
  product: Product,
  productionSiteUrl: URL | null
): Record<string, unknown> {
  const rawImages =
    Array.isArray(product.images) && product.images.length > 0
      ? product.images
      : product.image_url
        ? [product.image_url]
        : [];

  const resolvedImages = rawImages
    .map((img) => resolveProductImageUrl(img, productionSiteUrl))
    .filter(Boolean);

  const isInStock = Number(product.stock ?? 0) > 0 && product.is_active !== false;
  const offerUrl = productionSiteUrl
    ? new URL(`/shop/${product.slug}`, productionSiteUrl).toString()
    : undefined;

  const jsonLd: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: product.name,
    description:
      product.description?.trim() ||
      `${product.name}${product.weight ? ` (${product.weight})` : ''} by Rainbow Enterprises.`,
    sku: product.id,
    brand: {
      '@type': 'Brand',
      name: 'Rainbow Enterprises',
    },
    offers: {
      '@type': 'Offer',
      priceCurrency: 'INR',
      price: Number(product.price.toFixed(2)),
      availability: isInStock
        ? 'https://schema.org/InStock'
        : 'https://schema.org/OutOfStock',
      itemCondition: 'https://schema.org/NewCondition',
      ...(offerUrl ? { url: offerUrl } : {}),
    },
  };

  if (product.weight) {
    jsonLd.additionalProperty = [
      {
        '@type': 'PropertyValue',
        name: 'Pack Size',
        value: product.weight,
      },
    ];
  }

  if (resolvedImages.length > 0) {
    jsonLd.image = resolvedImages;
  }

  return jsonLd;
}
