import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  VERIFIED_BUSINESS_WHATSAPP_NUMBER,
  buildContactWhatsAppMessage,
  buildContactWhatsAppUrl,
  validateContactEnquiry,
} from '@/lib/contact/whatsapp';
import {
  buildPublicPageMetadata,
  getConfirmedProductionSiteUrl,
  getMetadataAlternates,
  getSitemapBaseUrl,
} from '@/lib/seo/site';
import { buildProductJsonLd, serializeJsonLd } from '@/lib/seo/product-schema';
import { PUBLIC_SITEMAP_PATHS, buildStaticSitemapEntries } from '@/app/sitemap';
import type { Product } from '@/lib/supabase';

test('contact WhatsApp helper validates enquiry inputs and constructs encoded business URL', () => {
  assert.equal(
    validateContactEnquiry({
      name: 'A',
      email: 'bad',
      subject: 'Hi',
      message: 'Short',
    }).ok,
    false
  );

  const valid = validateContactEnquiry({
    name: '  Meera Nair  ',
    email: 'meera@example.com',
    subject: 'Cold-pressed Gingelly Oil & Ghee',
    message: 'Hello, do you supply 5L tins & festive boxes for delivery?',
  });
  assert.equal(valid.ok, true);

  const msg = buildContactWhatsAppMessage({
    name: 'Meera Nair',
    email: 'meera@example.com',
    subject: 'Cold-pressed Gingelly Oil & Ghee',
    message: 'Hello, do you supply 5L tins & festive boxes for delivery?',
  });
  assert.match(msg, /Meera Nair/);
  assert.match(msg, /meera@example\.com/);

  const url = buildContactWhatsAppUrl({
    name: 'Meera Nair',
    email: 'meera@example.com',
    subject: 'Cold-pressed Gingelly Oil & Ghee',
    message: 'Hello, do you supply 5L tins & festive boxes for delivery?',
  });
  assert.ok(url.startsWith(`https://wa.me/${VERIFIED_BUSINESS_WHATSAPP_NUMBER}?text=`));
  const decoded = decodeURIComponent(url.split('?text=')[1]);
  assert.equal(decoded, msg);
});

test('SEO site configuration never assumes rainbowenterprises.in or emits localhost/preview canonicals', () => {
  // Local dev and preview environments must NOT publish canonical URLs
  assert.equal(
    getConfirmedProductionSiteUrl({ NEXT_PUBLIC_SITE_URL: 'http://localhost:3000' }),
    null
  );
  assert.equal(
    getConfirmedProductionSiteUrl({ NEXT_PUBLIC_SITE_URL: 'https://127.0.0.1:3000' }),
    null
  );
  assert.equal(
    getConfirmedProductionSiteUrl({
      NEXT_PUBLIC_SITE_URL: 'https://confirmed-store.example.com',
      VERCEL_ENV: 'preview',
    }),
    null
  );
  assert.equal(getConfirmedProductionSiteUrl({}), null);
  assert.equal(getMetadataAlternates('/shop', { NEXT_PUBLIC_SITE_URL: 'http://localhost:3000' }), undefined);

  // Explicit HTTPS production URL produces exact canonical + sitemap origin
  const prodEnv = {
    NEXT_PUBLIC_SITE_URL: 'https://confirmed-store.example.com/',
    VERCEL_ENV: 'production',
  };
  const prodUrl = getConfirmedProductionSiteUrl(prodEnv);
  assert.equal(prodUrl?.origin, 'https://confirmed-store.example.com');
  assert.deepEqual(getMetadataAlternates('/shop', prodEnv), {
    canonical: 'https://confirmed-store.example.com/shop',
  });
  assert.equal(getSitemapBaseUrl({}), 'http://localhost:3000');
  assert.equal(getSitemapBaseUrl(prodEnv), 'https://confirmed-store.example.com');

  const meta = buildPublicPageMetadata({
    title: 'About | Rainbow Enterprises',
    description: 'Store story',
    pathname: '/about',
    env: prodEnv,
  });
  assert.deepEqual(meta.alternates, { canonical: 'https://confirmed-store.example.com/about' });
});

test('sitemap excludes private/transactional routes and robots/noindex configuration is consistent', () => {
  const forbiddenPaths = [
    '/cart',
    '/checkout',
    '/dashboard',
    '/track-order',
    '/order-confirmation',
    '/reset-password',
    '/admin',
    '/auth',
  ];

  const entries = buildStaticSitemapEntries('https://confirmed-store.example.com', '2026-12-22T00:00:00.000Z');
  assert.equal(entries.length, PUBLIC_SITEMAP_PATHS.length);

  for (const forbidden of forbiddenPaths) {
    assert.equal(
      entries.some((e) => e.url.includes(forbidden)),
      false,
      `Sitemap must not include ${forbidden}`
    );
  }

  for (const privateRoute of [
    'src/app/cart/layout.tsx',
    'src/app/checkout/layout.tsx',
    'src/app/dashboard/layout.tsx',
    'src/app/track-order/layout.tsx',
    'src/app/order-confirmation/layout.tsx',
    'src/app/reset-password/layout.tsx',
    'src/app/admin/layout.tsx',
  ]) {
    const content = fs.readFileSync(path.join(process.cwd(), privateRoute), 'utf8');
    assert.equal(
      content.includes('NOINDEX_ROBOTS'),
      true,
      `${privateRoute} must enforce NOINDEX_ROBOTS`
    );
  }

  const robotsSrc = fs.readFileSync(path.join(process.cwd(), 'src/app/robots.ts'), 'utf8');
  assert.equal(robotsSrc.includes("'/admin/'"), false);
  assert.equal(robotsSrc.includes("'/dashboard/'"), false);
  assert.equal(robotsSrc.includes('rainbowenterprises.in'), false);
});

test('Product JSON-LD reflects actual SKU price and stock without fabricated ratings or offers', () => {
  const sampleProduct: Product = {
    id: 'd0000000-0000-0000-0000-000000000014',
    category_id: 'c0000000-0000-0000-0000-000000000001',
    name: 'Gingelly Oil',
    slug: 'gingelly-oil-250ml',
    description: 'Traditional cold-pressed sesame oil </script><test>',
    price: 250,
    original_price: 280,
    weight: '250ml',
    stock: 100,
    is_featured: true,
    is_active: true,
    image_url: '/products/gingelly.png',
    images: ['/products/gingelly.png'],
    created_at: '2026-01-01T00:00:00.000Z',
  };

  const siteUrl = new URL('https://confirmed-store.example.com');
  const inStockLd = buildProductJsonLd(sampleProduct, siteUrl);
  assert.equal(inStockLd['@type'], 'Product');
  assert.equal(inStockLd.sku, sampleProduct.id);
  assert.equal('aggregateRating' in inStockLd, false);
  assert.equal('review' in inStockLd, false);
  const offers = inStockLd.offers as Record<string, unknown>;
  assert.equal(offers.priceCurrency, 'INR');
  assert.equal(offers.price, 250);
  assert.equal(offers.availability, 'https://schema.org/InStock');
  assert.equal(offers.url, 'https://confirmed-store.example.com/shop/gingelly-oil-250ml');

  const outOfStockLd = buildProductJsonLd({ ...sampleProduct, stock: 0 }, null);
  assert.equal((outOfStockLd.offers as Record<string, unknown>).availability, 'https://schema.org/OutOfStock');
  assert.equal('url' in (outOfStockLd.offers as Record<string, unknown>), false);

  const serialized = serializeJsonLd(inStockLd);
  assert.equal(serialized.includes('</script>'), false);
  assert.equal(serialized.includes('\\u003c/script>'), true);
});

test('storefront accuracy, COD cleanup, and accessibility attributes remain in place across templates', () => {
  const homeSrc = fs.readFileSync(path.join(process.cwd(), 'src/app/page.tsx'), 'utf8');
  const heroSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/home/EditorialHero.tsx'), 'utf8');
  const cardSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/shop/ProductCard.tsx'), 'utf8');
  const footerSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/layout/Footer.tsx'), 'utf8');
  const contactSrc = fs.readFileSync(path.join(process.cwd(), 'src/app/contact/page.tsx'), 'utf8');
  const shopSrc = fs.readFileSync(path.join(process.cwd(), 'src/app/shop/page.tsx'), 'utf8');
  const faqSrc = fs.readFileSync(path.join(process.cwd(), 'src/app/faq/page.tsx'), 'utf8');

  assert.equal(homeSrc.includes('12 products'), false);
  assert.equal(heroSrc.includes('/5 Rating'), false);
  assert.equal(heroSrc.includes('All 50+ Products'), false);
  assert.equal(cardSrc.includes('(120+)'), false);
  assert.equal(footerSrc.includes('href="#"'), false);
  assert.equal(contactSrc.includes('setTimeout'), false);
  assert.equal(contactSrc.includes('Message Sent Successfully'), false);
  assert.equal(contactSrc.includes('htmlFor="contact-name"'), true);
  assert.equal(shopSrc.includes('htmlFor="shop-search"'), true);
  assert.equal(shopSrc.includes('htmlFor="shop-sort"'), true);
  assert.equal(faqSrc.includes('Cash on Delivery (COD) for eligible'), false);

  const navSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/layout/Navbar.tsx'), 'utf8');
  assert.equal(navSrc.includes('hidden xs:inline'), false);
  assert.equal(navSrc.includes('FREE Delivery Across India'), true);
  assert.equal(navSrc.includes('on orders of ₹500 and above'), true);
  assert.equal(homeSrc.includes("'FREE Delivery Across India'"), false);
  assert.equal(heroSrc.includes('₹500+'), true);
  assert.equal(cardSrc.includes('₹500+'), true);
});
