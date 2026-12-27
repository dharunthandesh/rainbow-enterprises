import React from 'react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ShieldCheck, Heart, ArrowLeft, RefreshCw, Truck, Leaf } from 'lucide-react';
import { getProductBySlug, getProductVariants, getRelatedProducts } from '@/lib/products';
import { buildProductJsonLd, serializeJsonLd } from '@/lib/seo/product-schema';
import { buildPublicPageMetadata, getConfirmedProductionSiteUrl, NOINDEX_ROBOTS } from '@/lib/seo/site';
import { Product } from '@/lib/supabase';
import { PurchaseControls } from '@/components/shop/PurchaseControls';
import { ProductCard } from '@/components/shop/ProductCard';
import { ProductImageGallery } from '@/components/shop/ProductImageGallery';

interface PageProps {
  params: Promise<{ slug: string }>;
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { slug } = await params;
  try {
    const product = await getProductBySlug(slug);
    if (!product || !product.is_active) {
      return {
        title: 'Product Not Found | Rainbow Enterprises',
        robots: NOINDEX_ROBOTS,
      };
    }
    const imageUrl =
      Array.isArray(product.images) && product.images.length > 0
        ? product.images[0]
        : product.image_url;
    return buildPublicPageMetadata({
      title: `${product.name} (${product.weight}) | Rainbow Enterprises`,
      description: product.description || `Pure and authentic ${product.name} from Rainbow Enterprises.`,
      pathname: `/shop/${product.slug}`,
      imageUrl,
    });
  } catch {
    return { title: 'Rainbow Enterprises Store' };
  }
}

export default async function ProductDetailPage({ params }: PageProps) {
  const { slug } = await params;
  let product: Product | null = null;
  try {
    product = await getProductBySlug(slug);
  } catch (error) {
    console.error(`Error loading product with slug "${slug}":`, error);
  }

  if (!product || !product.is_active) {
    notFound();
  }

  // Find active variants with the same name and other related products in the category
  let variants: Product[] = [product];
  const relatedProducts: Product[] = [];
  try {
    const [fetchedVariants, rawRelated] = await Promise.all([
      getProductVariants(product.name),
      getRelatedProducts(product.category_id, product.id, 8),
    ]);
    variants = fetchedVariants.length > 0 ? fetchedVariants : [product];

    const seenNames = new Set<string>();
    for (const item of rawRelated) {
      if (item.name !== product.name && !seenNames.has(item.name)) {
        seenNames.add(item.name);
        relatedProducts.push(item);
        if (relatedProducts.length >= 4) break;
      }
    }
  } catch (error) {
    console.error('Error fetching variants or related products:', error);
  }

  const discount = product.original_price
    ? Math.round(((product.original_price - product.price) / product.original_price) * 100)
    : 0;
  const productJsonLd = buildProductJsonLd(product, getConfirmedProductionSiteUrl());

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-10 space-y-16">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: serializeJsonLd(productJsonLd) }}
      />
      {/* Breadcrumb / Back button */}
      <div className="flex items-center gap-2">
        <Link href="/shop" className="inline-flex items-center gap-1 text-sm font-bold text-muted-foreground hover:text-primary transition-colors">
          <ArrowLeft className="h-4 w-4" />
          Back to Shop
        </Link>
      </div>

      {/* Product Details Columns */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-12 items-start">
        {/* Left: Product Image Gallery */}
        <div className="lg:col-span-5 relative">
          <ProductImageGallery
            images={product.images && product.images.length > 0 ? product.images : (product.image_url ? [product.image_url] : [])}
            name={product.name}
          />
          {discount > 0 && (
            <span className="absolute top-4 left-4 bg-secondary text-secondary-foreground text-xs font-black px-3 py-1.5 rounded-full shadow-sm z-10">
              {discount}% OFF
            </span>
          )}
        </div>

        {/* Right: Product Purchase Options & Details */}
        <div className="lg:col-span-7 space-y-6">
          <div className="space-y-3">
            <span className="text-xs font-bold text-primary uppercase tracking-widest block bg-primary/5 border border-primary/10 rounded-full px-3 py-1 w-max">
              {product.weight} Pack
            </span>
            <h1 className="text-3xl sm:text-4xl font-brand font-black text-[#1e3b26] tracking-tight">
              {product.name}
            </h1>
            
            {/* Size Selector Toggles */}
            {variants.length > 1 && (
              <div className="space-y-2 pt-1">
                <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground block">
                  Select Weight / Quantity:
                </span>
                <div className="flex flex-wrap gap-2">
                  {variants.map((v) => (
                    <Link
                      key={v.id}
                      href={`/shop/${v.slug}`}
                      className={`text-xs font-bold px-4 py-2 rounded-xl border transition-all ${
                        v.id === product.id
                          ? 'bg-[#1e3b26] text-white border-[#1e3b26] shadow-sm font-black'
                          : 'bg-muted/50 text-muted-foreground border-border hover:bg-muted'
                      }`}
                    >
                      {v.weight} — ₹{v.price.toFixed(0)}
                    </Link>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Price */}
          <div className="flex items-baseline gap-3 border-y border-border py-4">
            <span className="text-3xl font-black text-primary">₹{product.price.toFixed(2)}</span>
            {product.original_price && (
              <span className="text-lg text-muted-foreground line-through font-semibold">
                ₹{product.original_price.toFixed(2)}
              </span>
            )}
          </div>

          {/* Description */}
          <p className="text-muted-foreground text-sm leading-relaxed">
            {product.description}
          </p>

          {/* Interactive controls */}
          <PurchaseControls product={product} />

          {/* Logistics Trust Props */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5 pt-4 border-t border-border text-xs font-bold uppercase tracking-wider text-muted-foreground">
            <div className="flex items-center gap-2.5 bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-300 dark:border-emerald-800/40 p-3 rounded-xl text-emerald-900 dark:text-emerald-300">
              <Truck className="h-5 w-5 text-emerald-600 dark:text-emerald-400 flex-shrink-0" />
              <div>
                <span className="block font-black">FREE Delivery Across India</span>
                <span className="text-[10px] font-medium normal-case text-emerald-700 dark:text-emerald-400">On all orders of ₹500 and above</span>
              </div>
            </div>
            <div className="flex items-center gap-2.5 bg-muted/20 border border-border p-3 rounded-xl">
              <ShieldCheck className="h-5 w-5 text-primary flex-shrink-0" />
              <div>
                <span className="block font-bold">Lab Certified Pure</span>
                <span className="text-[10px] font-normal normal-case text-muted-foreground">Zero Preservatives</span>
              </div>
            </div>
            <div className="flex items-center gap-2.5 bg-muted/20 border border-border p-3 rounded-xl">
              <RefreshCw className="h-5 w-5 text-primary flex-shrink-0" />
              <div>
                <span className="block font-bold">7-Day Easy Return</span>
                <span className="text-[10px] font-normal normal-case text-muted-foreground">100% Guaranteed</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Nutritional, Lab & Benefits Details Accordion Section */}
      <section className="border-t border-border pt-12">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-8">
          <div className="bg-card border border-border rounded-2xl p-6 space-y-3">
            <h3 className="font-bold text-base flex items-center gap-2">
              <Leaf className="h-5 w-5 text-primary" />
              Product Benefits
            </h3>
            <ul className="text-sm text-muted-foreground space-y-2 list-disc list-inside">
              <li>Retains natural antioxidants and enzymes</li>
              <li>No synthetic colors, additives or taste enhancers</li>
              <li>Supports healthy gut digestion and metabolism</li>
              <li>Perfect choice for conscious, health-focused recipes</li>
            </ul>
          </div>

          <div className="bg-card border border-border rounded-2xl p-6 space-y-3">
            <h3 className="font-bold text-base flex items-center gap-2">
              <ShieldCheck className="h-5 w-5 text-primary" />
              Lab Quality Standards
            </h3>
            <ul className="text-sm text-muted-foreground space-y-2 list-disc list-inside">
              <li>Free from heavy metals & pesticide residues</li>
              <li>Checked for moisture, acidity, and raw iodine values</li>
              <li>Cold processed under 35°C strictly</li>
              <li>Packed in eco-friendly, food-grade safe containers</li>
            </ul>
          </div>

          <div className="bg-card border border-border rounded-2xl p-6 space-y-3">
            <h3 className="font-bold text-base flex items-center gap-2">
              <Heart className="h-5 w-5 text-primary" />
              Sourcing & Origin
            </h3>
            <p className="text-sm text-muted-foreground leading-relaxed">
              Harvested responsibly from organic farmlands in South India. Our products are packaged locally under clean and hygienic processing environments ensuring absolute zero chemical exposure.
            </p>
          </div>
        </div>
      </section>

      {/* Related Products */}
      {relatedProducts.length > 0 && (
        <section className="space-y-8 pt-6 border-t border-border">
          <h2 className="text-2xl font-brand font-black text-[#1e3b26] tracking-tight">
            Related <span className="font-serif-elegant italic font-normal text-[#b08953] tracking-normal">Products</span>
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
            {relatedProducts.map((p) => (
              <ProductCard key={p.id} product={p} />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
