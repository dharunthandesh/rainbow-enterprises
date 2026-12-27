'use client';

import React from 'react';
import Image from 'next/image';

const reasons = [
  {
    title: 'Pure & Natural Wellness',
    description:
      'Discover ghee, cold-pressed oils, and raw honey crafted to support everyday balance and vitality.',
  },
  {
    title: 'Cold-Pressed Goodness',
    description:
      'Our slow, traditional methods preserve natural nutrients, flavor, and aroma for true nourishment.',
  },
  {
    title: 'Ethical & Sustainable',
    description:
      'Grown with care at our Raaki Eco Farm, every ingredient reflects respect for nature and purity.',
  },
  {
    title: 'Certified Quality',
    description:
      'Each batch is FSSAI-certified and tested to ensure safety, authenticity, and trust.',
  },
  {
    title: '40+ Years of Expertise',
    description:
      'Rooted in the legacy of R.K. Nature Cure, blending ancient wisdom with modern wellness.',
  },
  {
    title: 'Trusted Across India',
    description:
      'Families nationwide choose Veyr for honest, natural products and mindful living.',
  },
];

export function WhyChooseRootsVeyr() {
  return (
    <section className="py-16 sm:py-20 px-4 sm:px-6 lg:px-8 bg-white border-t border-[#e5d8c5]/60">
      <div className="max-w-6xl mx-auto space-y-12">
        {/* Section Header matching exact reference */}
        <div className="text-center">
          <h2 className="text-3xl sm:text-4xl font-brand font-black text-[#1e3b26] tracking-tight">
            Why Choose Roots Veyr
          </h2>
        </div>

        {/* 6 Core Cards in 3x2 Grid (matching user reference image) */}
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {reasons.map((item, idx) => (
            <div
              key={idx}
              className="bg-white rounded-2xl p-7 sm:p-8 border-2 border-[#1e3b26]/50 shadow-sm flex flex-col justify-center text-center space-y-3 hover:border-[#1e3b26] transition-colors"
            >
              <h3 className="font-brand font-black text-lg text-[#1e3b26]">
                {item.title}
              </h3>
              <p className="text-xs sm:text-sm text-[#1e3b26]/80 leading-relaxed">
                {item.description}
              </p>
            </div>
          ))}
        </div>

        {/* Official Certifications: APEDA & Tamil Nadu Organic Certification Department logos at bottom-left */}
        <div className="flex items-center gap-8 pt-2">
          <div className="relative h-14 w-28">
            <Image
              src="/certifications/apeda.png"
              alt="APEDA Certified Organic"
              fill
              className="object-contain object-left"
            />
          </div>

          <div className="relative h-16 w-16">
            <Image
              src="/certifications/tnocd.png"
              alt="Tamil Nadu Organic Certification Department"
              fill
              className="object-contain object-left"
            />
          </div>
        </div>
      </div>
    </section>
  );
}
