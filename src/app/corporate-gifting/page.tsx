'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import {
  Gift,
  Building2,
  Users,
  Award,
  Sparkles,
  CheckCircle2,
  PhoneCall,
  Mail,
  Send,
  Calendar,
  Layers,
  Truck,
  HeartHandshake,
  ShieldCheck,
  Check,
  ArrowRight,
  ExternalLink,
  MapPin,
  Clock,
  Coffee,
  Leaf,
  MessageSquare,
  MessageCircle
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useToast } from '@/hooks/use-toast';

const giftingOccasions = [
  { name: 'Diwali & Festive Seasons', icon: '🪔', desc: 'Auspicious pure ghee, cold-pressed oils, and traditional sweets for festive joy.' },
  { name: 'New Hires & Welcome Kits', icon: '🚀', desc: 'Make day-one memorable with daily vitality teas and wellness snacks.' },
  { name: 'Year-End & Milestones', icon: '🎉', desc: 'Celebrate annual team wins and corporate milestones with premium wellness.' },
  { name: "Women's Day Celebrations", icon: '🌸', desc: 'Curated self-care hampers featuring soothing teas, gulkand, and natural honey.' },
  { name: 'Client Care & VIP Partners', icon: '🤝', desc: 'Leave an indelible executive impression of health, elegance, and sustainability.' },
  { name: 'Employee Recognition', icon: '🏆', desc: 'Reward high achievers and long-service milestones with meaningful wellness gifts.' },
  { name: 'Conferences & Summits', icon: '🎪', desc: 'Memorable, eco-conscious tokens for keynote speakers, delegates, and guests.' },
  { name: 'Wellness & Health Weeks', icon: '🌿', desc: 'Promote active physical vitality and mindful living across the workforce.' },
];

const hamperCollections = [
  {
    title: 'The Royal Wooden Sliding Box Hamper',
    badge: 'Ultra-Luxury Wooden Keepsake',
    image: '/gifting/wooden-luxury-sliding-box.jpg',
    desc: 'Exquisite handcrafted natural wood box with traditional sliding lid and engraved Veyr seal, featuring raw honeys, bilona ghee, and wellness spice infusions.',
    items: [
      'Pure Bilona Desi Cow Ghee (500ml)',
      'Raw Mountain Forest Honey Jars',
      'Organic Spices & Botanical Infusions',
      'Handcrafted Wooden Keepsake Sliding Box'
    ],
    idealFor: 'CXOs, Board of Directors & VIP Clients',
    packaging: 'Handcrafted Wooden Keepsake Box'
  },
  {
    title: 'Festive Mandala Heritage Box',
    badge: 'Diwali & Festive Bestseller',
    image: '/gifting/festive-mandala-kraft-box.jpg',
    desc: 'Eco-luxe kraft box adorned with vibrant festive mandala artwork, fitted with cushioned compartments holding artisan honey jars and cold-pressed oil bottles.',
    items: [
      'Wood-Pressed Gingelly & Coconut Oils',
      'Raw Mountain Forest Honey',
      'Festive Sweetener / Rose Gulkand',
      'Eco-Cushioned Mandala Gift Box'
    ],
    idealFor: 'Diwali, Pongal & Corporate Year-End Gifts',
    packaging: 'Eco-Cushioned Artisan Kraft Box'
  },
  {
    title: 'Lotus Bloom Wellness & Honey Hamper',
    badge: 'Holistic Self-Care',
    image: '/gifting/lotus-wellness-tea-hamper.jpg',
    desc: 'Pastel pink botanical lotus presentation box featuring organic peppermint, lemongrass, and fruit teas paired with dual raw honey jars.',
    items: [
      'Organic Peppermint Digestive Tea',
      'Freshness Lemongrass Tea',
      'Rare Mountain Honey Jars (2 Nos)',
      'Artisan Lotus Keepsake Gift Box'
    ],
    idealFor: 'Women’s Day, Onboarding & Wellness Days',
    packaging: 'Pastel Botanical Lotus Presentation Box'
  },
  {
    title: 'Royal Botanical Tea Master Box',
    badge: 'Artisanal Tea Selection',
    image: '/gifting/royal-lotus-tea-box.jpg',
    desc: 'Golden-yellow and forest green double-layer box enclosing 4 whole-leaf organic tea boxes: Blue Pea, Peppermint, Lemongrass, and Exotic Fruit Tea.',
    items: [
      'Organic Blue Pea Infusion Tea',
      'Peppermint Digestive Aid Tea',
      'Refreshing Lemongrass Herbal Tea',
      'Exotic Vitamin-C Fruit Tea Box'
    ],
    idealFor: 'Leadership Retreats & Speaker Tokens',
    packaging: 'Dual-Layer Botanical Tea Master Box'
  },
  {
    title: 'Peacock Feather Heritage Hamper',
    badge: 'Royal Heritage',
    image: '/gifting/peacock-feather-heritage-hamper.jpg',
    desc: 'Striking royal peacock feather illustrated kraft hamper filled with hexagonal glass jars of Cocoa D’lite, Rose Petals in Honey, and pure organic sweetener.',
    items: [
      'Artisan Cocoa D’lite Jar',
      'Pure Rose Petals in Wild Honey',
      'Natural Palm Jaggery Crystals',
      'Assorted Wellness Tea Sachets Box'
    ],
    idealFor: 'Annual Day Celebrations & Client Appreciation',
    packaging: 'Royal Peacock Illustrated Hamper Box'
  },
  {
    title: 'Golden Lotus Executive Slide Hamper',
    badge: 'Executive VIP Special',
    image: '/gifting/golden-lotus-executive-hamper.jpg',
    desc: 'A magnificent warm gold slide-out drawer box with satin ribbon pull, loaded with premium forest honey jars and herbal wellness tea packs.',
    items: [
      'Forest Mountain Honey Jars (2 Nos)',
      'Herbal Tea Blends Collection',
      'Organic Health Drink Mix',
      'Gold Embossed Pull-Out Drawer Box'
    ],
    idealFor: 'Key Accounts, VIP Clients & Investor Gifts',
    packaging: 'Warm Gold Slide-Out Drawer Box'
  }
];

export default function CorporateGiftingPage() {
  const { toast } = useToast();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isSubmitted, setIsSubmitted] = useState(false);
  const [waLink, setWaLink] = useState('');
  const [formData, setFormData] = useState({
    companyName: '',
    contactPerson: '',
    workEmail: '',
    phone: '',
    recipientCount: '50-200',
    customizationPreference: 'Curated Luxury Keepsake Hampers',
    occasion: 'Diwali / Festive',
    customNotes: ''
  });

  const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    setFormData({ ...formData, [e.target.name]: e.target.value });
  };

  const buildWhatsAppMessage = (data: typeof formData) => {
    return (
      `*New Corporate Gifting Inquiry*\n` +
      `*Rainbow Enterprises (Chennai Store of Veyr Organics)*\n\n` +
      `🏢 *Company / Org:* ${data.companyName}\n` +
      `👤 *Contact Person:* ${data.contactPerson}\n` +
      `📧 *Email:* ${data.workEmail}\n` +
      `📱 *Phone / WhatsApp:* ${data.phone}\n` +
      `📦 *Estimated Quantity:* ${data.recipientCount}\n` +
      `🎁 *Packaging Preference:* ${data.customizationPreference}\n` +
      `📝 *Occasion & Custom Notes:* ${data.customNotes.trim() ? data.customNotes.trim() : 'N/A'}\n\n` +
      `Please share your corporate gifting catalogue and custom quotation. Thank you!`
    );
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setIsSubmitting(true);

    const message = buildWhatsAppMessage(formData);
    const url = `https://wa.me/919176088989?text=${encodeURIComponent(message)}`;
    setWaLink(url);

    // Open WhatsApp in a new tab immediately without claiming it has already sent
    if (typeof window !== 'undefined') {
      window.open(url, '_blank', 'noopener,noreferrer');
    }

    setIsSubmitting(false);
    setIsSubmitted(true);
    toast({
      title: 'Opening WhatsApp...',
      description: 'Your corporate enquiry is pre-filled. Please tap Send in WhatsApp.',
    });
  };

  return (
    <div className="bg-[#fbf8f3] min-h-screen text-[#1e3b26] pb-24 space-y-16 sm:space-y-24">
      {/* ═══════════════════════════════════════════════════════════════
          HERO — Warm Editorial Header + Showcase Banner
      ═══════════════════════════════════════════════════════════════ */}
      <section className="relative pt-16 sm:pt-24 pb-14 px-4 sm:px-6 lg:px-8 bg-[#ede4d2] border-b border-[#e5d8c5]">
        <div className="max-w-5xl mx-auto text-center space-y-6">
          <div className="inline-flex items-center gap-2 px-3.5 py-1 rounded-full bg-white border border-[#e5d8c5] text-[10px] font-black uppercase tracking-widest text-[#b08953]">
            <Building2 className="h-3.5 w-3.5 text-[#b08953]" />
            <span>Rainbow Enterprises · Chennai Store of Veyr Organics</span>
          </div>

          <h1 className="text-3xl sm:text-5xl lg:text-6xl font-brand font-black text-[#1e3b26] tracking-tight leading-[1.15]">
            Premium & Healthy <br />
            <span className="font-serif-elegant italic font-normal text-[#b08953]">Corporate Gifting</span>
          </h1>

          <p className="text-sm sm:text-base text-[#1e3b26]/75 max-w-2xl mx-auto leading-relaxed">
            At Rainbow Enterprises and Veyr Organics, we grasp the essence of purposeful corporate gifting. It&apos;s not merely about the act of giving; it&apos;s about crafting a profound message of True Wellness, sustainability, and genuine appreciation.
          </p>

          {/* Action CTAs */}
          <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
            <a
              href="#quote-form"
              className="bg-[#1e3b26] hover:bg-[#162d1c] text-white px-6 py-3 rounded-xl text-xs font-bold uppercase tracking-wider transition-all shadow-md"
            >
              Request Custom Quote
            </a>
            <a
              href="https://wa.me/919176088989?text=Hi%2C%20I%20would%20like%20to%20inquire%20about%20Corporate%20Gifting%20hampers%20from%20Rainbow%20Enterprises%20(Veyr%20Organics)"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-2 bg-[#25D366] hover:bg-[#20ba59] text-white px-5 py-3 rounded-xl text-xs font-bold uppercase tracking-wider transition-all shadow-md"
            >
              <span>WhatsApp Inquiry</span>
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </div>

          {/* Real Corporate Gifting Banner Photo */}
          <div className="relative w-full h-[220px] sm:h-[340px] md:h-[400px] rounded-3xl overflow-hidden shadow-xl border border-[#e5d8c5] mt-6">
            <Image
              src="/gifting/corporate-gifting-banner.jpg"
              alt="Customised Corporate Gifting Solutions - Gifts that make a difference"
              fill
              priority
              sizes="(max-width: 1200px) 100vw, 1100px"
              className="object-cover"
            />
          </div>

          {/* Quick Metrics */}
          <div className="flex flex-wrap items-center justify-center gap-4 sm:gap-8 pt-6 border-t border-[#e5d8c5]/70 text-xs font-bold text-[#1e3b26]/80">
            <span className="flex items-center gap-1.5">
              <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              Low Minimum Quantities (From 15 units)
            </span>
            <span className="flex items-center gap-1.5">
              <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              Pan-India Doorstep Dispatch
            </span>
            <span className="flex items-center gap-1.5">
              <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              Custom Company Branding & Sleeves
            </span>
          </div>
        </div>
      </section>

      {/* ═══════════════════════════════════════════════════════════════
          SECTION 1: THE PHILOSOPHY — GIFTS THAT ENRICH LIVES
      ═══════════════════════════════════════════════════════════════ */}
      <section className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div className="bg-white rounded-3xl p-8 sm:p-12 border border-[#e5d8c5] shadow-sm grid grid-cols-1 lg:grid-cols-2 gap-10 items-center">
          <div className="space-y-5">
            <span className="text-[10px] font-black uppercase tracking-widest text-[#b08953] bg-[#f4ece0] px-3 py-1 rounded-full border border-[#e5d8c5]">
              Purposeful Giving
            </span>
            <h2 className="text-2xl sm:text-4xl font-brand font-black text-[#1e3b26] tracking-tight">
              Gifts Not Destined to Linger in the <span className="font-serif-elegant italic font-normal text-[#b08953]">Back of a Closet</span>
            </h2>
            <p className="text-sm text-[#1e3b26]/75 leading-relaxed">
              Our diverse range of products — whether it&apos;s our soothing range of freshness teas, pure raw mountain honeys, wood-pressed cooking oils, or whole-herb supplements — are crafted with elegance, simplicity, and an uncompromising commitment to True Wellness.
            </p>
            <p className="text-sm text-[#1e3b26]/75 leading-relaxed">
              Unlike generic corporate gadgets or ultra-processed commercial confections, these are gifts intended to enrich lives — genuinely cherished and embraced by the entire family around the dining table.
            </p>

            <div className="grid grid-cols-2 gap-4 pt-2">
              <div className="p-4 rounded-2xl bg-[#fbf8f3] border border-[#e5d8c5]">
                <p className="text-2xl font-black text-[#1e3b26]">100%</p>
                <p className="text-xs text-[#1e3b26]/70 mt-0.5">Pure, unadulterated & chemical-free food staples</p>
              </div>
              <div className="p-4 rounded-2xl bg-[#fbf8f3] border border-[#e5d8c5]">
                <p className="text-2xl font-black text-[#1e3b26]">154+</p>
                <p className="text-xs text-[#1e3b26]/70 mt-0.5">Verified Google Reviews with 4.7★ satisfaction</p>
              </div>
            </div>
          </div>

          {/* Visual Showcase Card */}
          <div className="relative rounded-3xl overflow-hidden border border-[#e5d8c5] bg-[#f4ece0] p-8 space-y-6">
            <div className="space-y-3">
              <p className="text-xs font-black uppercase tracking-wider text-[#b08953]">
                Why Veyr Organics for Corporate Gifting?
              </p>
              <h3 className="text-xl sm:text-2xl font-brand font-black text-[#1e3b26]">
                Conscientious Ethos & Ethical Business
              </h3>
              <p className="text-xs sm:text-sm text-[#1e3b26]/75 leading-relaxed">
                Choosing natural products from our catalog reflects your organization’s genuine commitment to sustainability, well-being, and social responsibility. It demonstrates a community-oriented ethos aligned with ethical stewardship towards both people and the planet.
              </p>
            </div>

            <div className="space-y-2.5">
              {[
                'Direct-from-farmer fair-trade collective sourcing in Tamil Nadu',
                'Plastic-free, eco-friendly artisan kraft & wooden packaging',
                'Promotes daily employee self-care, longevity & mindful nourishment',
                'Transparent lab purity with zero chemical extraction solvents'
              ].map((point, idx) => (
                <div key={idx} className="flex items-start gap-2.5 text-xs text-[#1e3b26]">
                  <Check className="h-4 w-4 text-emerald-600 flex-shrink-0 mt-0.5" />
                  <span>{point}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* ═══════════════════════════════════════════════════════════════
          SECTION 2: CURATED CORPORATE HAMPERS (WITH REAL PHOTOS)
      ═══════════════════════════════════════════════════════════════ */}
      <section className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-8">
        <div className="text-center space-y-2">
          <p className="text-[10px] font-black uppercase tracking-[0.2em] text-[#b08953]">
            Curated Gift Hampers
          </p>
          <h2 className="text-2xl sm:text-4xl font-brand font-black text-[#1e3b26] tracking-tight">
            Handcrafted <span className="font-serif-elegant italic font-normal text-[#b08953]">Wellness Collections</span>
          </h2>
          <p className="text-xs sm:text-sm text-[#1e3b26]/65 max-w-xl mx-auto">
            Actual photographs of our premium corporate gifting collections. Choose from our pre-curated signature boxes, or customize your own.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-7">
          {hamperCollections.map((hamper, idx) => (
            <div
              key={idx}
              className="bg-white rounded-3xl overflow-hidden border border-[#e5d8c5] shadow-sm flex flex-col justify-between hover:shadow-xl transition-all duration-300 group"
            >
              {/* Product Photography Display */}
              <div className="relative w-full h-60 bg-[#ede4d2] overflow-hidden">
                <Image
                  src={hamper.image}
                  alt={hamper.title}
                  fill
                  sizes="(max-width: 768px) 100vw, (max-width: 1200px) 50vw, 33vw"
                  className="object-cover group-hover:scale-105 transition-transform duration-500"
                />
                <span className="absolute top-3 left-3 px-3 py-1 rounded-full text-[10px] font-black uppercase tracking-wider bg-black/75 text-white backdrop-blur-md border border-white/20">
                  {hamper.badge}
                </span>
              </div>

              {/* Card Details */}
              <div className="p-6 space-y-4 flex-1 flex flex-col justify-between">
                <div className="space-y-2">
                  <h3 className="font-brand font-black text-xl text-[#1e3b26] leading-snug group-hover:text-[#b08953] transition-colors">
                    {hamper.title}
                  </h3>

                  <p className="text-xs text-[#1e3b26]/75 leading-relaxed">
                    {hamper.desc}
                  </p>

                  <div className="pt-3 border-t border-[#f0e7d8] space-y-1.5">
                    <p className="text-[10px] font-black uppercase tracking-wider text-[#b08953]">Hamper Contents:</p>
                    <ul className="space-y-1 text-xs text-[#1e3b26]/80">
                      {hamper.items.map((item, i) => (
                        <li key={i} className="flex items-center gap-2">
                          <span className="w-1.5 h-1.5 rounded-full bg-[#b08953] flex-shrink-0" />
                          <span>{item}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>

                <div className="pt-4 border-t border-[#f0e7d8] space-y-2.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-gray-500 font-medium">Ideal for:</span>
                    <span className="text-[#1e3b26] font-bold truncate max-w-[190px]">{hamper.idealFor}</span>
                  </div>

                  <div className="flex items-center justify-between pt-1">
                    <span className="text-xs font-bold text-[#b08953] uppercase tracking-wider flex items-center gap-1.5">
                      <Sparkles className="h-3.5 w-3.5" />
                      Custom Quote on Request
                    </span>
                    <a
                      href="#quote-form"
                      className="inline-flex items-center gap-1.5 py-2 px-4 rounded-xl bg-[#1e3b26] hover:bg-[#162d1c] text-white text-xs font-bold uppercase tracking-wider transition-colors shadow-sm"
                    >
                      <span>Request Quote</span>
                      <ArrowRight className="h-3 w-3" />
                    </a>
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* ═══════════════════════════════════════════════════════════════
          SECTION 3: PERFECT FOR ALL OCCASIONS
      ═══════════════════════════════════════════════════════════════ */}
      <section className="py-16 sm:py-20 bg-[#ede4d2] border-y border-[#e5d8c5]">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-12">
          <div className="text-center space-y-2 max-w-2xl mx-auto">
            <p className="text-[10px] font-black uppercase tracking-[0.2em] text-[#b08953]">
              Versatile Celebrations
            </p>
            <h2 className="text-2xl sm:text-4xl font-brand font-black text-[#1e3b26] tracking-tight">
              Perfect for <span className="font-serif-elegant italic font-normal text-[#b08953]">All Occasions</span>
            </h2>
            <p className="text-xs sm:text-sm text-[#1e3b26]/70 leading-relaxed">
              Discover ideal corporate gifts tailored to your specific milestone, holiday, or employee recognition program.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
            {giftingOccasions.map((occ, idx) => (
              <div
                key={idx}
                className="bg-white rounded-2xl p-5 border border-[#e5d8c5] shadow-sm space-y-2 hover:-translate-y-0.5 transition-transform"
              >
                <div className="text-2xl">{occ.icon}</div>
                <h3 className="font-bold text-sm text-[#1e3b26]">{occ.name}</h3>
                <p className="text-xs text-[#1e3b26]/65 leading-relaxed">{occ.desc}</p>
              </div>
            ))}
          </div>

          {/* Minimal Requirements & Logistics Banner */}
          <div className="bg-white rounded-3xl p-8 sm:p-10 border border-[#e5d8c5] grid grid-cols-1 md:grid-cols-3 gap-8">
            <div className="space-y-2">
              <div className="w-10 h-10 rounded-xl bg-emerald-50 text-emerald-800 flex items-center justify-center">
                <Layers className="h-5 w-5" />
              </div>
              <h3 className="font-bold text-base text-[#1e3b26]">Minimal Requirements</h3>
              <p className="text-xs text-[#1e3b26]/70 leading-relaxed">
                Irrespective of your team’s scale or recipient count, our minimal order quantities for essential products guarantee you can cater to everyone efficiently.
              </p>
            </div>

            <div className="space-y-2">
              <div className="w-10 h-10 rounded-xl bg-amber-50 text-amber-800 flex items-center justify-center">
                <Truck className="h-5 w-5" />
              </div>
              <h3 className="font-bold text-base text-[#1e3b26]">Pan-India Doorstep Delivery</h3>
              <p className="text-xs text-[#1e3b26]/70 leading-relaxed">
                We handle comprehensive multi-city individual residential dispatches for remote teams as well as palletized bulk delivery to office headquarters.
              </p>
            </div>

            <div className="space-y-2">
              <div className="w-10 h-10 rounded-xl bg-purple-50 text-purple-800 flex items-center justify-center">
                <Sparkles className="h-5 w-5" />
              </div>
              <h3 className="font-bold text-base text-[#1e3b26]">Leave a Memorable Mark</h3>
              <p className="text-xs text-[#1e3b26]/70 leading-relaxed">
                Enhance wellness through daily self-care with our freshness teas and rare honeys. Offer influential, eco-conscious experiences that resonate.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* ═══════════════════════════════════════════════════════════════
          SECTION 4: INTERACTIVE CORPORATE INQUIRY FORM
      ═══════════════════════════════════════════════════════════════ */}
      <section id="quote-form" className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 space-y-8">
        <div className="text-center space-y-2">
          <p className="text-[10px] font-black uppercase tracking-[0.2em] text-[#b08953]">
            Let&apos;s Create Something Special
          </p>
          <h2 className="text-2xl sm:text-4xl font-brand font-black text-[#1e3b26] tracking-tight">
            Request a Custom <span className="font-serif-elegant italic font-normal text-[#b08953]">Corporate Quote</span>
          </h2>
          <p className="text-xs sm:text-sm text-[#1e3b26]/65 max-w-lg mx-auto">
            Share your requirements below and our dedicated gifting manager will provide sample mockups, product recommendations, and a tailored corporate proposal within 2 hours.
          </p>
        </div>

        <div className="bg-white rounded-3xl p-6 sm:p-10 border border-[#e5d8c5] shadow-sm">
          {isSubmitted ? (
            <div className="text-center py-8 space-y-5 max-w-lg mx-auto">
              <div className="w-16 h-16 rounded-full bg-emerald-100 text-emerald-800 flex items-center justify-center mx-auto">
                <CheckCircle2 className="h-8 w-8 text-emerald-600" />
              </div>

              <div className="space-y-1.5">
                <h3 className="text-2xl font-brand font-black text-[#1e3b26]">
                  WhatsApp Inquiry Prepared!
                </h3>
                <p className="text-xs sm:text-sm text-[#1e3b26]/75 leading-relaxed">
                  We have prepared your corporate inquiry template for <strong>{formData.companyName}</strong>. If WhatsApp did not open automatically, click the button below to send your pre-filled inquiry to our Chennai gifting desk.
                </p>
              </div>

              {/* Formatted WhatsApp Message Preview */}
              <div className="bg-[#fbf8f3] rounded-2xl p-4 sm:p-5 border border-[#e5d8c5] text-left text-xs font-mono text-[#1e3b26]/90 whitespace-pre-line leading-relaxed shadow-inner">
                {buildWhatsAppMessage(formData)}
              </div>

              <div className="flex flex-col sm:flex-row items-center justify-center gap-3 pt-2">
                <a
                  href={waLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-full sm:w-auto inline-flex items-center justify-center gap-2 bg-[#25D366] hover:bg-[#20ba59] text-white px-6 py-3.5 rounded-xl text-xs font-bold uppercase tracking-wider transition-all shadow-md"
                >
                  <MessageSquare className="h-4 w-4" />
                  <span>Send via WhatsApp (+91 91760 88989)</span>
                  <ExternalLink className="h-3.5 w-3.5 opacity-80" />
                </a>

                <Button
                  onClick={() => setIsSubmitted(false)}
                  variant="outline"
                  className="w-full sm:w-auto border-[#e5d8c5] text-[#1e3b26] hover:bg-white text-xs font-bold uppercase tracking-wider py-3.5 rounded-xl"
                >
                  Edit Inquiry
                </Button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-6">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
                <div className="space-y-1.5">
                  <label htmlFor="corp-company" className="text-xs font-bold uppercase tracking-wider text-[#1e3b26]">
                    Company / Organization Name *
                  </label>
                  <input
                    id="corp-company"
                    type="text"
                    name="companyName"
                    required
                    placeholder="e.g. Zoho Corporation, TCS, Infosys"
                    value={formData.companyName}
                    onChange={handleChange}
                    className="w-full px-4 py-3 rounded-xl border border-[#e5d8c5] bg-[#fbf8f3] focus:outline-none focus:ring-2 focus:ring-[#1e3b26]/40 text-sm"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="corp-contact" className="text-xs font-bold uppercase tracking-wider text-[#1e3b26]">
                    Contact Person Name *
                  </label>
                  <input
                    id="corp-contact"
                    type="text"
                    name="contactPerson"
                    required
                    placeholder="e.g. Priya Sundaram"
                    value={formData.contactPerson}
                    onChange={handleChange}
                    className="w-full px-4 py-3 rounded-xl border border-[#e5d8c5] bg-[#fbf8f3] focus:outline-none focus:ring-2 focus:ring-[#1e3b26]/40 text-sm"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="corp-email" className="text-xs font-bold uppercase tracking-wider text-[#1e3b26]">
                    Corporate Email *
                  </label>
                  <input
                    id="corp-email"
                    type="email"
                    name="workEmail"
                    required
                    placeholder="priya@company.com"
                    value={formData.workEmail}
                    onChange={handleChange}
                    className="w-full px-4 py-3 rounded-xl border border-[#e5d8c5] bg-[#fbf8f3] focus:outline-none focus:ring-2 focus:ring-[#1e3b26]/40 text-sm"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="corp-phone" className="text-xs font-bold uppercase tracking-wider text-[#1e3b26]">
                    Phone / WhatsApp Number *
                  </label>
                  <input
                    id="corp-phone"
                    type="tel"
                    name="phone"
                    required
                    placeholder="+91 98765 43210"
                    value={formData.phone}
                    onChange={handleChange}
                    className="w-full px-4 py-3 rounded-xl border border-[#e5d8c5] bg-[#fbf8f3] focus:outline-none focus:ring-2 focus:ring-[#1e3b26]/40 text-sm"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="corp-count" className="text-xs font-bold uppercase tracking-wider text-[#1e3b26]">
                    Estimated Number of Hampers
                  </label>
                  <select
                    id="corp-count"
                    name="recipientCount"
                    value={formData.recipientCount}
                    onChange={handleChange}
                    className="w-full px-4 py-3 rounded-xl border border-[#e5d8c5] bg-[#fbf8f3] focus:outline-none focus:ring-2 focus:ring-[#1e3b26]/40 text-sm"
                  >
                    <option value="15-50">15 – 50 Hampers (Small Team / Boutique)</option>
                    <option value="50-200">50 – 200 Hampers (Departmental / Mid-scale)</option>
                    <option value="200-500">200 – 500 Hampers (Large Scale)</option>
                    <option value="500+">500+ Hampers (Pan-India Enterprise Bulk)</option>
                  </select>
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="corp-packaging" className="text-xs font-bold uppercase tracking-wider text-[#1e3b26]">
                    Packaging &amp; Presentation Style
                  </label>
                  <select
                    id="corp-packaging"
                    name="customizationPreference"
                    value={formData.customizationPreference}
                    onChange={handleChange}
                    className="w-full px-4 py-3 rounded-xl border border-[#e5d8c5] bg-[#fbf8f3] focus:outline-none focus:ring-2 focus:ring-[#1e3b26]/40 text-sm"
                  >
                    <option value="Curated Luxury Keepsake Hampers">Curated Luxury Keepsake Hampers</option>
                    <option value="Customized Organic Product Selection">Customized Organic Product Selection</option>
                    <option value="Co-Branded Sleeves & Custom Greeting Cards">Co-Branded Sleeves & Custom Greeting Cards</option>
                    <option value="Bespoke Engraved Wooden Boxes">Bespoke Engraved Wooden / Luxury Keepsake Boxes</option>
                  </select>
                </div>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="corp-notes" className="text-xs font-bold uppercase tracking-wider text-[#1e3b26]">
                  Occasion / Event / Custom Preferences
                </label>
                <textarea
                  id="corp-notes"
                  name="customNotes"
                  rows={3}
                  placeholder="Tell us about the occasion (Diwali, New Hires, Annual Day), custom branding preferences, or delivery target date..."
                  value={formData.customNotes}
                  onChange={handleChange}
                  className="w-full px-4 py-3 rounded-xl border border-[#e5d8c5] bg-[#fbf8f3] focus:outline-none focus:ring-2 focus:ring-[#1e3b26]/40 text-sm"
                />
              </div>

              <div className="flex flex-col sm:flex-row items-center justify-between gap-4 pt-4 border-t border-[#f0e7d8]">
                <div className="text-xs text-[#1e3b26] font-medium flex items-center gap-2">
                  <Clock className="h-4 w-4 text-emerald-600" />
                  <span>Prompt response within 2 business hours</span>
                </div>

                <Button
                  type="submit"
                  disabled={isSubmitting}
                  className="w-full sm:w-auto bg-[#1a3826] hover:bg-[#142d1e] text-white px-7 py-3 rounded-full text-xs font-bold uppercase tracking-wider transition-all shadow-md flex items-center justify-center gap-2 cursor-pointer"
                >
                  <span>{isSubmitting ? 'Opening WhatsApp...' : 'SUBMIT GIFTING REQUEST'}</span>
                </Button>
              </div>
            </form>
          )}
        </div>
      </section>

      {/* ═══════════════════════════════════════════════════════════════
          SECTION 5: IN-PERSON EXPERIENCE LOUNGE IN CHENNAI
      ═══════════════════════════════════════════════════════════════ */}
      <section className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8">
        <div className="bg-[#ede4d2] rounded-3xl p-6 sm:p-8 border border-[#e5d8c5] flex flex-col md:flex-row items-center justify-between gap-6">
          <div className="space-y-2">
            <span className="text-[10px] font-black uppercase tracking-wider text-[#b08953]">
              Visit Our Chennai Experience Store
            </span>
            <h3 className="text-xl font-brand font-black text-[#1e3b26]">
              Taste Samples & Inspect Packaging in Person
            </h3>
            <p className="text-xs text-[#1e3b26]/75 leading-relaxed max-w-xl">
              Meet our team at <strong>No:1, Vandikaran St, opp. Srinivasa Theatre, Panneerselvam Nagar, West Mambalam, Chennai – 600033</strong>. Sample our bilona ghee, pure mountain honeys, and organic wellness teas before finalizing your corporate order.
            </p>
          </div>

          <div className="flex flex-col sm:flex-row gap-3 flex-shrink-0">
            <a
              href="tel:+919176088989"
              className="inline-flex items-center gap-2 bg-[#1e3b26] hover:bg-[#162d1c] text-white px-4 py-2.5 rounded-xl text-xs font-bold uppercase tracking-wider transition-colors shadow-sm"
            >
              <PhoneCall className="h-3.5 w-3.5" />
              <span>+91 91760 88989</span>
            </a>
            <a
              href="https://maps.app.goo.gl/1U8Heb6paBpXJhgt6"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 bg-white hover:bg-gray-50 text-[#1e3b26] border border-[#e5d8c5] px-4 py-2.5 rounded-xl text-xs font-bold uppercase tracking-wider transition-colors"
            >
              <MapPin className="h-3.5 w-3.5 text-[#b08953]" />
              <span>Store Location</span>
            </a>
          </div>
        </div>
      </section>
    </div>
  );
}
