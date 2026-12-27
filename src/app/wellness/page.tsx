'use client';

import React, { useState, useEffect, useMemo, useCallback } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Heart,
  Activity,
  Smile,
  ShieldAlert,
  Sparkles,
  Flame,
  Search,
  ChevronRight,
  ShieldCheck,
  Leaf,
  FlaskConical,
  Scale,
  Award,
  ArrowRight,
  CheckCircle2,
  XCircle,
  HelpCircle,
  TrendingDown,
  Info,
  AlertCircle
} from 'lucide-react';
import { getProducts } from '@/lib/products';
import { Product } from '@/lib/supabase';
import { ProductCard } from '@/components/shop/ProductCard';
import { Button } from '@/components/ui/button';

// Health Conditions & Recommended Products
const healthConditions = [
  {
    id: 'heart',
    name: 'Heart Health & Cholesterol',
    shortName: 'Heart Health',
    icon: Heart,
    color: 'from-rose-500/10 to-red-500/5 text-rose-700 border-rose-200',
    activeBtn: 'bg-rose-700 text-white',
    badge: 'Cardiovascular Vitality',
    problem: 'Excess consumption of refined industrial seed oils stripped of antioxidants and loaded with trans-fats increases LDL cholesterol oxidation.',
    solution: 'Cold-pressed unrefined oils and bilona ghee contain natural plant sterols, intact Vitamin E, and MUFAs that support healthy HDL ratios and vascular elasticity.',
    keyNutrients: [
      { name: 'Monounsaturated Fats (MUFA)', desc: 'Maintains healthy HDL-to-LDL cholesterol balance' },
      { name: 'Natural Plant Sterols', desc: 'Inhibits arterial cholesterol absorption' },
      { name: 'Intact Vitamin E', desc: 'Powerful lipid-soluble antioxidant protecting heart tissue' }
    ],
    recommendedSlugs: ['coconut-oil-500ml', 'gingelly-oil-500ml', 'desi-cow-ghee-240g'],
    quickTip: 'Switching your daily tadka and sautéing from refined oil to cold-pressed groundnut or sesame oil eliminates industrial solvent residues.'
  },
  {
    id: 'diabetes',
    name: 'Diabetes & Blood Sugar Control',
    shortName: 'Blood Sugar',
    icon: Activity,
    color: 'from-amber-500/10 to-yellow-500/5 text-amber-800 border-amber-200',
    activeBtn: 'bg-amber-700 text-white',
    badge: 'Low Glycemic Index',
    problem: 'Polished white carbohydrates spike blood glucose rapidly, forcing constant insulin surges and afternoon energy crashes.',
    solution: 'Unpolished ancient millets and traditional black rice are packed with slow-digesting resistant starch and complex prebiotic fiber for smooth, steady glucose levels.',
    keyNutrients: [
      { name: 'High Soluble Fiber (8g/100g)', desc: 'Slows carbohydrate breakdown into the bloodstream' },
      { name: 'Bioavailable Magnesium', desc: 'Crucial cofactor for cellular glucose uptake' },
      { name: 'Anthocyanins & Flavonoids', desc: 'Protects pancreatic beta cells from oxidative damage' }
    ],
    recommendedSlugs: ['black-kavuni-1kg', 'finger-millet-1kg', 'kodo-millet-1kg'],
    quickTip: 'Substituting polished rice with Black Kavuni or Kodo Millet 3 days a week significantly improves HbA1c control.'
  },
  {
    id: 'digestion',
    name: 'Digestion, Gut Health & Acidity',
    shortName: 'Gut & Acidity',
    icon: Smile,
    color: 'from-emerald-500/10 to-teal-500/5 text-emerald-800 border-emerald-200',
    activeBtn: 'bg-[#1e3b26] text-white',
    badge: 'Microbiome & Acid Balance',
    problem: 'Ultra-processed preservatives erode the gut epithelial barrier, leading to constant bloating, acid reflux, and sluggish bowel motility.',
    solution: 'A2 bilona ghee lubricates the intestinal tract with butyric acid, while real rose petal gulkand provides natural alkaline cooling for burning sensations.',
    keyNutrients: [
      { name: 'Butyric Fatty Acids', desc: 'Primary fuel that repairs and seals colon lining cells' },
      { name: 'Active Prebiotic Enzymes', desc: 'Nourishes beneficial gut bacteria' },
      { name: 'Natural Rosa Centifolia', desc: 'Pitta-pacifying cooling agent reducing chronic acidity' }
    ],
    recommendedSlugs: ['desi-cow-ghee-240g', 'cave-honey-500g', 'rose-petals-in-honey-200g'],
    quickTip: '1 teaspoon of warm A2 desi cow ghee with warm water in the morning coats the mucosal lining and naturally relieves acidity.'
  },
  {
    id: 'immunity',
    name: 'Immunity & Seasonal Defense',
    shortName: 'Immunity',
    icon: Sparkles,
    color: 'from-purple-500/10 to-indigo-500/5 text-purple-800 border-purple-200',
    activeBtn: 'bg-purple-800 text-white',
    badge: 'Antibacterial Bio-Shield',
    problem: 'Urban smog and processed diets deplete our immune response, leaving families vulnerable to seasonal colds and respiratory congestion.',
    solution: 'Raw mountain honeys — especially stingless bee honey (Siru Then) — contain live bio-enzymes, polyphenols, and propolis that fight pathogens.',
    keyNutrients: [
      { name: 'Inherent Hydrogen Peroxide Bio-Index', desc: 'Natural antibacterial agent that soothes throat infections' },
      { name: 'Unheated Wild Pollens', desc: 'Builds innate immune tolerance and cellular resilience' },
      { name: 'Trace Zinc & Selenium', desc: 'Essential micronutrients for white blood cell activation' }
    ],
    recommendedSlugs: ['siru-honey-500g', 'cave-honey-500g', 'black-kavuni-1kg'],
    quickTip: 'Take 1/2 teaspoon of raw Stingless Bee Honey mixed with freshly ground black pepper for stubborn morning coughs.'
  },
  {
    id: 'bones',
    name: 'Joints, Bones & Inflammation',
    shortName: 'Joints & Bones',
    icon: ShieldCheck,
    color: 'from-orange-500/10 to-amber-500/5 text-orange-800 border-orange-200',
    activeBtn: 'bg-orange-800 text-white',
    badge: 'Calcium & Anti-Inflammatory',
    problem: 'Calcium depletion and chronic low-grade inflammation cause stiff joints, arthritis pain, and brittle bone density as we age.',
    solution: 'Wood-pressed sesame (gingelly) oil contains potent sesamin lignans and bioavailable calcium that deeply lubricate joints and strengthen skeletal tissue.',
    keyNutrients: [
      { name: 'Natural Sesamol & Sesamin', desc: 'Inhibits inflammatory COX-2 enzymes in joint cartilage' },
      { name: 'Organic Calcium & Zinc', desc: 'Readily assimilated without requiring synthetic binders' },
      { name: 'Ricinoleic Acid (Castor)', desc: 'Ancient remedy for severe joint swelling and stiffness' }
    ],
    recommendedSlugs: ['gingelly-oil-500ml', 'finger-millet-1kg', 'castor-oil-100ml'],
    quickTip: 'Weekly abhyanga (self-massage) with warm wood-pressed gingelly oil deeply penetrates connective tissues to relieve stiff joints.'
  },
  {
    id: 'skin-hair',
    name: 'Skin Radiance, Hair & Anti-Aging',
    shortName: 'Skin & Hair',
    icon: Flame,
    color: 'from-pink-500/10 to-rose-500/5 text-pink-800 border-pink-200',
    activeBtn: 'bg-pink-800 text-white',
    badge: 'Pure Cellular Nourishment',
    problem: 'Chemical cosmetics and mineral oil hair treatments dehydrate follicles and trigger premature graying, breakouts, and fine lines.',
    solution: 'Sulphur-free cold-pressed virgin coconut and castor oils deliver deep lauric acid hydration right to follicle roots without silicones.',
    keyNutrients: [
      { name: 'Lauric Acid (MCTs)', desc: 'Penetrates hair shafts deeply, preventing keratin protein loss' },
      { name: 'Ricinoleic Fatty Acids', desc: 'Stimulates micro-circulation in the scalp for hair density' },
      { name: 'Pure Raw Honey Humectants', desc: 'Draws moisture into facial skin cells for natural dewiness' }
    ],
    recommendedSlugs: ['virgin-coconut-oil-500ml', 'castor-oil-100ml', 'cave-honey-500g'],
    quickTip: 'Mix equal parts cold-pressed coconut oil and pure castor oil for an overnight hair mask that visibly curbs hair thinning.'
  }
];

export default function WellnessAndFoodLabPage() {
  const [activeConditionId, setActiveConditionId] = useState<string>('heart');
  const [allProducts, setAllProducts] = useState<Product[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const loadProducts = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const data = await getProducts();
      setAllProducts(data);
    } catch (err: any) {
      console.error('Failed to load wellness products:', err);
      setError(err?.message || 'Failed to load products. Please check your connection.');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadProducts();
  }, [loadProducts]);

  const activeCondition = healthConditions.find((c) => c.id === activeConditionId) || healthConditions[0];

  // Group all products by name for variant resolution on each card
  const variantsByName = useMemo(() => {
    const map = new Map<string, Product[]>();
    for (const p of allProducts) {
      const list = map.get(p.name);
      if (list) {
        list.push(p);
      } else {
        map.set(p.name, [p]);
      }
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.price - b.price);
    }
    return map;
  }, [allProducts]);

  // Resolve matching product items for the active condition in order
  const recommendedProducts = useMemo(() => {
    return activeCondition.recommendedSlugs
      .map((slug) => allProducts.find((p) => p.slug === slug))
      .filter((p): p is Product => Boolean(p && p.is_active));
  }, [activeCondition.recommendedSlugs, allProducts]);

  return (
    <div className="bg-[#fbf8f3] min-h-screen text-[#1e3b26] pb-24 space-y-16 sm:space-y-24">
      {/* ═══════════════════════════════════════════════════════════════
          HERO — Crisp, Editorial Header
      ═══════════════════════════════════════════════════════════════ */}
      <section className="relative pt-16 sm:pt-20 pb-12 px-4 sm:px-6 lg:px-8 bg-[#ede4d2] border-b border-[#e5d8c5]">
        <div className="max-w-4xl mx-auto text-center space-y-4">
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-white border border-[#e5d8c5] text-[10px] font-black uppercase tracking-widest text-[#b08953]">
            <FlaskConical className="h-3.5 w-3.5 text-[#b08953]" />
            <span>Analytical Science & Ancestral Wellness</span>
          </div>

          <h1 className="text-3xl sm:text-5xl font-brand font-black text-[#1e3b26] tracking-tight">
            Wellness & <span className="font-serif-elegant italic font-normal text-[#b08953]">Food Lab</span>
          </h1>

          <p className="text-sm sm:text-base text-[#1e3b26]/75 max-w-2xl mx-auto leading-relaxed">
            Where modern culinary science confirms what our grandparents always knew. Discover how pure, unrefined staples heal the body, and choose recommended foods tailored to your specific health needs.
          </p>

          {/* Quick Pillar Badges */}
          <div className="flex flex-wrap items-center justify-center gap-3 pt-3">
            {[
              'Wood Pressed Under 35°C',
              'Zero Hexane or Chemical Bleach',
              'Low Glycemic Ancient Millets',
              'Raw Mountain Honey'
            ].map((badge, idx) => (
              <span
                key={idx}
                className="inline-flex items-center gap-1.5 text-xs font-bold text-[#1e3b26] bg-white/70 px-3 py-1 rounded-full border border-[#e5d8c5]"
              >
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
                {badge}
              </span>
            ))}
          </div>
        </div>
      </section>

      {/* ═══════════════════════════════════════════════════════════════
          SECTION 1: RECOMMEND PRODUCTS ACCORDING TO HEALTH CONDITIONS
      ═══════════════════════════════════════════════════════════════ */}
      <section className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-8">
        <div className="text-center space-y-2">
          <p className="text-[10px] font-black uppercase tracking-[0.2em] text-[#b08953]">
            Personalized Nutritional Care
          </p>
          <h2 className="text-2xl sm:text-4xl font-brand font-black text-[#1e3b26] tracking-tight">
            Recommend by <span className="font-serif-elegant italic font-normal text-[#b08953]">Health Condition</span>
          </h2>
          <p className="text-xs sm:text-sm text-[#1e3b26]/65 max-w-xl mx-auto">
            Select your health goal below to view the science behind the condition and the exact heritage staples that support it.
          </p>
        </div>

        {/* Condition Selector Tabs */}
        <div className="flex flex-wrap items-center justify-center gap-2 sm:gap-2.5">
          {healthConditions.map((cond) => {
            const Icon = cond.icon;
            const isActive = cond.id === activeConditionId;
            return (
              <button
                key={cond.id}
                onClick={() => setActiveConditionId(cond.id)}
                className={`flex items-center gap-2 px-3.5 py-2.5 rounded-xl text-xs sm:text-sm font-bold transition-all cursor-pointer border ${
                  isActive
                    ? 'bg-[#1e3b26] text-white border-[#1e3b26] shadow-sm scale-102'
                    : 'bg-white hover:bg-[#ede4d2]/50 text-[#1e3b26]/80 border-[#e5d8c5]'
                }`}
              >
                <Icon className={`h-4 w-4 ${isActive ? 'text-amber-300' : 'text-[#b08953]'}`} />
                <span>{cond.shortName}</span>
              </button>
            );
          })}
        </div>

        {/* Active Condition Detail Card */}
        <div className="bg-white rounded-3xl p-6 sm:p-9 border border-[#e5d8c5] shadow-sm space-y-8">
          <div className="flex flex-col md:flex-row md:items-start justify-between gap-6 border-b border-[#e5d8c5] pb-6">
            <div className="space-y-2 max-w-2xl">
              <span className="inline-block px-3 py-1 rounded-full text-[10px] font-black uppercase tracking-wider bg-emerald-50 text-emerald-800 border border-emerald-200">
                {activeCondition.badge}
              </span>
              <h3 className="text-xl sm:text-2xl font-brand font-black text-[#1e3b26]">
                {activeCondition.name}
              </h3>
              <p className="text-xs sm:text-sm text-[#1e3b26]/75 leading-relaxed">
                <strong className="text-[#1e3b26]">The Root Cause:</strong> {activeCondition.problem}
              </p>
              <p className="text-xs sm:text-sm text-[#1e3b26]/85 leading-relaxed pt-1">
                <strong className="text-emerald-800">The Natural Solution:</strong> {activeCondition.solution}
              </p>
            </div>

            {/* Quick Practical Tip Box */}
            <div className="bg-[#f4ece0] p-4 sm:p-5 rounded-2xl border border-[#e5d8c5] max-w-sm flex-shrink-0 space-y-1.5">
              <div className="flex items-center gap-1.5 text-xs font-black uppercase tracking-wider text-[#b08953]">
                <Info className="h-3.5 w-3.5" />
                <span>Kitchen Tip</span>
              </div>
              <p className="text-xs text-[#1e3b26]/80 leading-relaxed italic">
                &ldquo;{activeCondition.quickTip}&rdquo;
              </p>
            </div>
          </div>

          {/* Key Nutritional Superpowers */}
          <div className="space-y-3">
            <h4 className="text-xs font-black uppercase tracking-wider text-[#b08953]">
              Key Bioactive Nutrients At Work:
            </h4>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {activeCondition.keyNutrients.map((nut, idx) => (
                <div key={idx} className="bg-[#fbf8f3] p-3.5 rounded-xl border border-[#e5d8c5] space-y-1">
                  <p className="text-xs font-black text-[#1e3b26]">{nut.name}</p>
                  <p className="text-[11px] text-[#1e3b26]/65 leading-snug">{nut.desc}</p>
                </div>
              ))}
            </div>
          </div>

          {/* Recommended Products Showcase */}
          <div className="space-y-4 pt-2">
            <div className="flex items-center justify-between">
              <div>
                <h4 className="text-base sm:text-lg font-brand font-black text-[#1e3b26]">
                  Recommended Products for {activeCondition.shortName}
                </h4>
                <p className="text-xs text-[#1e3b26]/60">
                  Direct farm-fresh traditional staples to add to your daily diet.
                </p>
              </div>

              <Link
                href="/shop"
                className="text-xs font-bold text-[#b08953] hover:text-[#1e3b26] flex items-center gap-1 transition-colors"
              >
                <span>View Full Catalog</span>
                <ChevronRight className="h-3.5 w-3.5" />
              </Link>
            </div>

            {isLoading ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
                {[1, 2, 3].map((i) => (
                  <div
                    key={i}
                    className="bg-card border border-[#e5d8c5] rounded-2xl overflow-hidden h-[380px] animate-pulse flex flex-col justify-between p-4"
                  >
                    <div className="w-full pt-[75%] bg-muted/60 rounded-xl mb-4" />
                    <div className="space-y-3 flex-1">
                      <div className="h-4 bg-muted/60 rounded w-1/3" />
                      <div className="h-5 bg-muted/70 rounded w-3/4" />
                      <div className="h-3 bg-muted/40 rounded w-1/2" />
                    </div>
                    <div className="pt-3 border-t border-border/60 flex justify-between items-center">
                      <div className="h-6 bg-muted/60 rounded w-1/4" />
                      <div className="h-8 bg-muted/70 rounded-xl w-1/4" />
                    </div>
                  </div>
                ))}
              </div>
            ) : error ? (
              <div className="py-12 px-4 text-center bg-rose-50/50 rounded-2xl border border-rose-200 space-y-3">
                <AlertCircle className="h-8 w-8 text-rose-600 mx-auto" />
                <p className="text-sm font-bold text-rose-800">Unable to load recommended products.</p>
                <p className="text-xs text-rose-700/80">{error}</p>
                <Button
                  onClick={loadProducts}
                  variant="outline"
                  size="sm"
                  className="text-xs font-bold border-rose-300 text-rose-800 hover:bg-rose-100"
                >
                  Retry
                </Button>
              </div>
            ) : recommendedProducts.length === 0 ? (
              <div className="py-12 px-4 text-center bg-[#f4ece0] rounded-2xl border border-dashed border-[#e5d8c5] space-y-2">
                <p className="text-sm font-bold text-[#1e3b26]">No matching products found at this time.</p>
                <p className="text-xs text-[#1e3b26]/60">Please browse our full heritage catalog for available options.</p>
                <Link
                  href="/shop"
                  className="inline-flex items-center gap-1 text-xs font-bold text-[#b08953] hover:underline pt-1"
                >
                  Browse Catalog <ArrowRight className="h-3 w-3" />
                </Link>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
                {recommendedProducts.map((product) => (
                  <ProductCard
                    key={product.id}
                    product={product}
                    variants={variantsByName.get(product.name) || [product]}
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* ═══════════════════════════════════════════════════════════════
          SECTION 2: THE FOOD LAB — SHORT, CRISP & SCIENTIFIC
      ═══════════════════════════════════════════════════════════════ */}
      <section className="py-16 sm:py-20 bg-[#ede4d2] border-y border-[#e5d8c5]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-12">
          <div className="text-center space-y-2 max-w-2xl mx-auto">
            <p className="text-[10px] font-black uppercase tracking-[0.2em] text-[#b08953]">
              Transparent Purity Breakdown
            </p>
            <h2 className="text-2xl sm:text-4xl font-brand font-black text-[#1e3b26] tracking-tight">
              The <span className="font-serif-elegant italic font-normal text-[#b08953]">Food Lab</span> Standards
            </h2>
            <p className="text-xs sm:text-sm text-[#1e3b26]/70 leading-relaxed">
              Why our process makes all the difference to your cells. A straightforward comparison between heritage processing and mass industrial methods.
            </p>
          </div>

          {/* 3 High-Impact Scientific Comparison Cards */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            {/* Card 1: Oils */}
            <div className="bg-white rounded-2xl p-6 border border-[#e5d8c5] shadow-sm space-y-4">
              <div className="flex items-center gap-2 pb-3 border-b border-[#ece2d5]">
                <div className="w-8 h-8 rounded-lg bg-emerald-50 text-emerald-800 flex items-center justify-center font-bold text-xs">
                  01
                </div>
                <div>
                  <h3 className="font-bold text-sm text-[#1e3b26]">Cooking Oils</h3>
                  <p className="text-[10px] text-gray-500 font-medium">Wood Pressed vs. Industrial Refined</p>
                </div>
              </div>

              <div className="space-y-3 text-xs">
                <div className="p-3 rounded-xl bg-emerald-50/70 border border-emerald-200 space-y-1">
                  <div className="flex items-center gap-1.5 font-black text-emerald-900">
                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
                    <span>Marachekku Wood Pressed:</span>
                  </div>
                  <p className="text-emerald-800/80 leading-relaxed pl-5 text-[11px]">
                    Extracted under 35°C without heating. Retains 95% of active Vitamin E, natural phytosterols, and natural nutty seed aroma.
                  </p>
                </div>

                <div className="p-3 rounded-xl bg-rose-50/70 border border-rose-200 space-y-1">
                  <div className="flex items-center gap-1.5 font-black text-rose-900">
                    <XCircle className="h-3.5 w-3.5 text-rose-600" />
                    <span>Commercial Refined:</span>
                  </div>
                  <p className="text-rose-800/80 leading-relaxed pl-5 text-[11px]">
                    Extracted at 200°C using petroleum hexane solvent, then bleached with acid clay and deodorized. 0% natural enzymes survive.
                  </p>
                </div>
              </div>
            </div>

            {/* Card 2: Grains & Millets */}
            <div className="bg-white rounded-2xl p-6 border border-[#e5d8c5] shadow-sm space-y-4">
              <div className="flex items-center gap-2 pb-3 border-b border-[#ece2d5]">
                <div className="w-8 h-8 rounded-lg bg-amber-50 text-amber-800 flex items-center justify-center font-bold text-xs">
                  02
                </div>
                <div>
                  <h3 className="font-bold text-sm text-[#1e3b26]">Grains & Staples</h3>
                  <p className="text-[10px] text-gray-500 font-medium">Native Millets vs. Polished Rice</p>
                </div>
              </div>

              <div className="space-y-3 text-xs">
                <div className="p-3 rounded-xl bg-emerald-50/70 border border-emerald-200 space-y-1">
                  <div className="flex items-center gap-1.5 font-black text-emerald-900">
                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
                    <span>Ancient Millets / Kavuni:</span>
                  </div>
                  <p className="text-emerald-800/80 leading-relaxed pl-5 text-[11px]">
                    Unpolished bran layer preserved. 8.0g fiber per 100g. Low Glycemic Index (54), releasing glucose gradually over 4 hours.
                  </p>
                </div>

                <div className="p-3 rounded-xl bg-rose-50/70 border border-rose-200 space-y-1">
                  <div className="flex items-center gap-1.5 font-black text-rose-900">
                    <XCircle className="h-3.5 w-3.5 text-rose-600" />
                    <span>Polished White Rice:</span>
                  </div>
                  <p className="text-rose-800/80 leading-relaxed pl-5 text-[11px]">
                    Bran and germ mechanically stripped off. Only 0.2g fiber. High GI (78), creating rapid blood sugar spikes and quick hunger.
                  </p>
                </div>
              </div>
            </div>

            {/* Card 3: Honey & Sweeteners */}
            <div className="bg-white rounded-2xl p-6 border border-[#e5d8c5] shadow-sm space-y-4">
              <div className="flex items-center gap-2 pb-3 border-b border-[#ece2d5]">
                <div className="w-8 h-8 rounded-lg bg-purple-50 text-purple-800 flex items-center justify-center font-bold text-xs">
                  03
                </div>
                <div>
                  <h3 className="font-bold text-sm text-[#1e3b26]">Natural Honeys</h3>
                  <p className="text-[10px] text-gray-500 font-medium">Wild Forest Raw vs. Supermarket Honey</p>
                </div>
              </div>

              <div className="space-y-3 text-xs">
                <div className="p-3 rounded-xl bg-emerald-50/70 border border-emerald-200 space-y-1">
                  <div className="flex items-center gap-1.5 font-black text-emerald-900">
                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
                    <span>Wild Forest Raw Honey:</span>
                  </div>
                  <p className="text-emerald-800/80 leading-relaxed pl-5 text-[11px]">
                    Hand-harvested from cliffs & tree hollows. Unheated, naturally crystallizing, rich in live pollen, diastase, and invertase enzymes.
                  </p>
                </div>

                <div className="p-3 rounded-xl bg-rose-50/70 border border-rose-200 space-y-1">
                  <div className="flex items-center gap-1.5 font-black text-rose-900">
                    <XCircle className="h-3.5 w-3.5 text-rose-600" />
                    <span>Commercial Shelf Honey:</span>
                  </div>
                  <p className="text-rose-800/80 leading-relaxed pl-5 text-[11px]">
                    Pasteurized above 70°C to permanently prevent crystallization, which kills all enzymes. Often cut with cheap rice or corn syrup.
                  </p>
                </div>
              </div>
            </div>
          </div>

          {/* Quality Guarantees Bar */}
          <div className="bg-white rounded-2xl p-6 sm:p-8 border border-[#e5d8c5] grid grid-cols-2 md:grid-cols-4 gap-6 text-center">
            <div className="space-y-1.5">
              <div className="w-10 h-10 rounded-full bg-emerald-100 text-emerald-800 flex items-center justify-center mx-auto">
                <ShieldCheck className="h-5 w-5" />
              </div>
              <p className="text-xs font-bold text-[#1e3b26]">Zero Hexane</p>
              <p className="text-[11px] text-[#1e3b26]/60">100% mechanical wood expeller extraction</p>
            </div>

            <div className="space-y-1.5">
              <div className="w-10 h-10 rounded-full bg-amber-100 text-amber-800 flex items-center justify-center mx-auto">
                <FlaskConical className="h-5 w-5" />
              </div>
              <p className="text-xs font-bold text-[#1e3b26]">Heavy Metal Tested</p>
              <p className="text-[11px] text-[#1e3b26]/60">Lead, arsenic & mercury free certification</p>
            </div>

            <div className="space-y-1.5">
              <div className="w-10 h-10 rounded-full bg-blue-100 text-blue-800 flex items-center justify-center mx-auto">
                <Leaf className="h-5 w-5" />
              </div>
              <p className="text-xs font-bold text-[#1e3b26]">Zero Preservatives</p>
              <p className="text-[11px] text-[#1e3b26]/60">No added BHA, TBHQ or artificial scents</p>
            </div>

            <div className="space-y-1.5">
              <div className="w-10 h-10 rounded-full bg-purple-100 text-purple-800 flex items-center justify-center mx-auto">
                <Award className="h-5 w-5" />
              </div>
              <p className="text-xs font-bold text-[#1e3b26]">Roots Sourced</p>
              <p className="text-[11px] text-[#1e3b26]/60">Direct fair-trade farmer collectives in Tamil Nadu</p>
            </div>
          </div>
        </div>
      </section>

      {/* ═══════════════════════════════════════════════════════════════
          SECTION 3: CTA TO EXPLORE PRODUCTS OR TALK TO US
      ═══════════════════════════════════════════════════════════════ */}
      <section className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 text-center space-y-6">
        <div className="bg-[#1e3b26] text-white rounded-3xl p-8 sm:p-12 space-y-6 relative overflow-hidden">
          <div className="max-w-2xl mx-auto space-y-3 relative z-10">
            <span className="text-[10px] font-black uppercase tracking-widest text-[#d4af37]">
              Start Your Wellness Transition
            </span>
            <h3 className="text-2xl sm:text-3xl font-brand font-black">
              Replace Refined with Real Heritage Food
            </h3>
            <p className="text-xs sm:text-sm text-white/75 leading-relaxed">
              Every small switch in your kitchen creates a generational compounding benefit in family health. Enjoy free delivery across India on orders of ₹500 and above.
            </p>
          </div>

          <div className="flex flex-wrap items-center justify-center gap-3 relative z-10">
            <Link
              href="/shop"
              className="bg-[#b08953] hover:bg-[#9a7540] text-white px-6 py-3 rounded-xl text-xs font-bold uppercase tracking-wider transition-colors shadow-md"
            >
              Shop All Lab-Tested Products
            </Link>
            <Link
              href="/contact"
              className="bg-white/10 hover:bg-white/20 text-white border border-white/20 px-6 py-3 rounded-xl text-xs font-bold uppercase tracking-wider transition-colors"
            >
              Consult Our In-Store Team
            </Link>
          </div>
        </div>
      </section>
    </div>
  );
}
