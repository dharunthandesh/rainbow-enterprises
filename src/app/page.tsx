import React from 'react';
import type { Metadata } from 'next';
import Link from 'next/link';
import Image from 'next/image';
import {
  ArrowRight, Leaf, ShieldCheck,
  FlaskConical, Truck,
} from 'lucide-react';
import { encodePublicAssetPath, getCategories, getFeaturedProducts, getProducts } from '@/lib/products';
import { Product } from '@/lib/supabase';
import { buildPublicPageMetadata } from '@/lib/seo/site';
import { ProductCard } from '@/components/shop/ProductCard';
import { StoreMap } from '@/components/ui/StoreMap';
import { EditorialHero } from '@/components/home/EditorialHero';
import GoogleReviewsSection from '@/components/home/GoogleReviewsSection';
import { WhyChooseRootsVeyr } from '@/components/home/WhyChooseRootsVeyr';

export const metadata: Metadata = buildPublicPageMetadata({
  title: 'Rainbow Enterprises | Premium Organic & Cold-Pressed Store',
  description:
    'Sustainably sourced, 100% natural organic products, traditional cold-pressed oils, rich desi cow ghee, rare honey, ancient millets, and healthy snacks from West Mambalam, Chennai.',
  pathname: '/',
});

export default async function Home() {
  let featuredProducts: Product[] = [];
  const uniqueCountBySlug = new Map<string, number>();
  let totalUniqueProducts: number | null = null;

  try {
    const [featuredRes, categoriesRes, productsRes] = await Promise.all([
      getFeaturedProducts(4),
      getCategories(),
      getProducts(),
    ]);
    featuredProducts = featuredRes;

    const slugByCategoryId = new Map<string, string>();
    for (const cat of categoriesRes) {
      slugByCategoryId.set(cat.id, cat.slug);
    }

    const uniqueNamesBySlug = new Map<string, Set<string>>();
    const allUniqueNames = new Set<string>();

    for (const prod of productsRes) {
      if (!prod.is_active) continue;
      allUniqueNames.add(prod.name);
      const slug = slugByCategoryId.get(prod.category_id);
      if (!slug) continue;
      let set = uniqueNamesBySlug.get(slug);
      if (!set) {
        set = new Set<string>();
        uniqueNamesBySlug.set(slug, set);
      }
      set.add(prod.name);
    }

    for (const [slug, namesSet] of uniqueNamesBySlug.entries()) {
      uniqueCountBySlug.set(slug, namesSet.size);
    }
    totalUniqueProducts = allUniqueNames.size;
  } catch (error) {
    console.error('Failed to load live homepage data from Supabase:', error);
    featuredProducts = [];
  }

  const formatCategorySubtitle = (slug: string, noun: string) => {
    const count = uniqueCountBySlug.get(slug);
    if (typeof count === 'number' && count > 0) {
      return `${count} ${count === 1 ? noun.replace(/s$|ies$/, (m) => (m === 'ies' ? 'y' : '')) : noun}`;
    }
    return 'Explore range';
  };

  return (
    <div className="bg-[#f4ece0] min-h-screen overflow-x-hidden">

      {/* ═══════════════════════════════════════════════════════════════
          HERO — Editorial Showcase adapted from reference image
          Featuring top products, rotating badge & shoppable hotspots
      ═══════════════════════════════════════════════════════════════ */}
      <EditorialHero totalProductsCount={totalUniqueProducts} />

      {/* ═══════════════ TRUST STRIP ═══════════════ */}
      <div className="bg-[#1d3824]">
        <div className="max-w-6xl mx-auto px-4 py-4 flex flex-wrap justify-center md:justify-between items-center gap-y-3 gap-x-6">
          {([
            { icon: <Leaf className="h-3.5 w-3.5" />, label: 'Sustainably Sourced' },
            { icon: <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><path d="M4 10a8 8 0 0 0 16 0v-2H4v2Z"/><path d="M12 4v4"/><path d="M10 2h4"/></svg>, label: 'Traditional Methods' },
            { icon: <FlaskConical className="h-3.5 w-3.5" />, label: 'Lab Tested for Purity' },
            { icon: <ShieldCheck className="h-3.5 w-3.5" />, label: 'No Added Preservatives' },
            { icon: <Truck className="h-3.5 w-3.5 text-amber-300" />, label: 'FREE Delivery on Orders ₹500+' },
          ] as { icon: React.ReactNode; label: string }[]).map((item, idx, arr) => (
            <React.Fragment key={idx}>
              <div className="flex items-center gap-2 text-white/90">
                <span className="text-[#c5a880]">{item.icon}</span>
                <span className="text-[10.5px] font-bold uppercase tracking-wider whitespace-nowrap">{item.label}</span>
              </div>
              {idx < arr.length - 1 && <span className="hidden md:block w-px h-3 bg-white/15" />}
            </React.Fragment>
          ))}
        </div>
      </div>

      {/* ═══════════════ CATEGORY CARDS ═══════════════ */}
      <section className="py-14 px-4 sm:px-6 lg:px-10 bg-[#f4ece0]">
        <div className="max-w-[1400px] mx-auto">
          <div className="flex items-end justify-between mb-8">
            <div>
              <p className="text-[10px] font-black uppercase tracking-[0.2em] text-[#b08953] mb-1.5">Browse the Range</p>
              <h2 className="text-2xl sm:text-3xl font-brand font-black text-[#1e3b26] tracking-tight">
                Shop by <span className="font-serif-elegant italic font-normal text-[#b08953] tracking-normal">Category</span>
              </h2>
            </div>
            <Link href="/shop" className="inline-flex items-center gap-1.5 text-sm font-bold text-[#1e3b26] hover:text-[#b08953] transition-colors group">
              All Products <ArrowRight className="h-4 w-4 group-hover:translate-x-1 transition-transform" />
            </Link>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            {[
              { title: 'Cold Pressed\nOils', slug: 'cold-pressed-oils', sub: formatCategorySubtitle('cold-pressed-oils', 'products'), img: '/products/RAINBOW ENTERPRISES/1. Cold Pressed Oils/Groundnut_Oil_1.png', href: '/shop?category=cold-pressed-oils', bg: 'bg-amber-50' },
              { title: 'Millets &\nGrains', slug: 'millets-pulses', sub: formatCategorySubtitle('millets-pulses', 'products'), img: '/products/RAINBOW ENTERPRISES/13. Millets & Pulses/FOXTAIL-MILLET-300x300.jpg', href: '/shop?category=millets-pulses', bg: 'bg-green-50' },
              { title: 'Pure Honey', slug: 'honeys', sub: formatCategorySubtitle('honeys', 'varieties'), img: '/products/RAINBOW ENTERPRISES/3. Honeys/CAVE_HONEY_1.jpg', href: '/shop?category=honeys', bg: 'bg-orange-50' },
              { title: 'Desi Ghee', slug: 'ghees', sub: formatCategorySubtitle('ghees', 'products'), img: '/products/RAINBOW ENTERPRISES/2. Ghees/COW GHEE_1.png', href: '/shop?category=ghees', bg: 'bg-yellow-50' },
              { title: 'Traditional\nFoods', slug: 'healthy-snacks-drinks', sub: formatCategorySubtitle('healthy-snacks-drinks', 'items'), img: '/products/RAINBOW ENTERPRISES/5. Cookies/MULTIGRAIN_COOKIES.JPG', href: '/shop?category=healthy-snacks-drinks', bg: 'bg-stone-50' },
            ].map((cat) => (
              <Link key={cat.slug} href={cat.href} className="group">
                <div className={`${cat.bg} border border-white/80 hover:border-[#b08953]/25 rounded-2xl p-4 sm:p-5 relative overflow-hidden min-h-[135px] sm:min-h-[155px] shadow-sm hover:shadow-lg hover:-translate-y-1 transition-all duration-300`}>
                  <div className="absolute -right-3 -bottom-3 w-[80px] h-[80px] sm:w-[95px] sm:h-[95px] opacity-90 group-hover:scale-110 group-hover:opacity-100 transition-all duration-400">
                    <Image src={encodePublicAssetPath(cat.img)} alt={`${cat.title.replace(/\n/g, ' ')} organic category`} fill className="object-contain" sizes="95px" />
                  </div>
                  <div className="relative z-10 flex flex-col h-full justify-between gap-8">
                    <div>
                      <div className="font-brand font-bold text-sm sm:text-base text-[#1e3b26] leading-tight whitespace-pre-line">{cat.title}</div>
                      <div className="text-[9px] text-[#1e3b26]/45 font-semibold mt-0.5">{cat.sub}</div>
                    </div>
                    <div className="w-7 h-7 rounded-full bg-[#1e3b26] text-white flex items-center justify-center group-hover:bg-[#b08953] transition-colors duration-300">
                      <ArrowRight className="h-3.5 w-3.5" />
                    </div>
                  </div>
                </div>
              </Link>
            ))}
          </div>
        </div>
      </section>

      {/* ═══════════════ BEST SELLERS ═══════════════ */}
      <section className="py-14 px-4 sm:px-6 lg:px-10 bg-white/35">
        <div className="max-w-[1400px] mx-auto space-y-8">
          <div className="flex items-end justify-between">
            <div>
              <p className="text-[10px] font-black uppercase tracking-[0.2em] text-[#b08953] mb-1.5">Customer Favourites</p>
              <h2 className="text-2xl sm:text-3xl font-brand font-black text-[#1e3b26] tracking-tight">
                Best <span className="font-serif-elegant italic font-normal text-[#b08953] tracking-normal">Sellers</span>
              </h2>
            </div>
            <Link href="/shop" className="inline-flex items-center gap-1.5 text-sm font-bold text-[#1e3b26] hover:text-[#b08953] transition-colors group">
              View All <ArrowRight className="h-4 w-4 group-hover:translate-x-1 transition-transform" />
            </Link>
          </div>
          {featuredProducts.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
              {featuredProducts.slice(0, 4).map((product) => (
                <ProductCard key={product.id} product={product} />
              ))}
            </div>
          ) : (
            <div className="text-center py-12 text-muted-foreground bg-white/40 rounded-2xl border border-dashed border-border/80">
              <p className="text-sm font-medium">Featured products are currently being updated.</p>
              <Link href="/shop" className="inline-flex items-center gap-1.5 text-xs font-bold text-primary hover:underline mt-2">
                Browse Shop Catalogue <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            </div>
          )}
        </div>
      </section>

      {/* ═══════════════ WHY CHOOSE ROOTS VEYR ═══════════════ */}
      <WhyChooseRootsVeyr />

      {/* ═══════════════ VERIFIED GOOGLE MAPS REVIEWS ═══════════════ */}
      <GoogleReviewsSection />

      {/* ═══════════════ MAP ═══════════════ */}
      <section className="py-16 bg-[#f4ece0]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-8">
          <div className="text-center space-y-3">
            <p className="text-[10px] font-black uppercase tracking-[0.2em] text-[#b08953]">Find Us</p>
            <h2 className="text-2xl sm:text-3xl font-brand font-black text-[#1e3b26] tracking-tight">
              Visit Our <span className="font-serif-elegant italic font-normal text-[#b08953] tracking-normal">Store</span>
            </h2>
            <p className="text-[#1e3b26]/65 text-sm max-w-md mx-auto leading-relaxed">
              Experience our full organic range in person. Visit us at No:1, Vandikaran St, opp. Srinivasa Theatre, West Mambalam, Chennai – 600033.
            </p>
          </div>
          <StoreMap height={460} showInfoBar />
        </div>
      </section>
    </div>
  );
}
