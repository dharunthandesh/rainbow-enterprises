'use client';

import React, { useState } from 'react';
import Image from 'next/image';
import { Star, CheckCircle, ExternalLink, ShieldCheck, MapPin } from 'lucide-react';
import { verifiedGoogleReviews, googleStoreStats, GoogleReview } from '@/data/googleReviews';

function GoogleIcon({ className = 'h-5 w-5' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor">
      <path
        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
        fill="#4285F4"
      />
      <path
        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
        fill="#34A853"
      />
      <path
        d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
        fill="#FBBC05"
      />
      <path
        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
        fill="#EA4335"
      />
    </svg>
  );
}

function ReviewCard({ review }: { review: GoogleReview }) {
  const [imgError, setImgError] = useState(false);
  const initials = review.name
    .split(' ')
    .map((n) => n[0])
    .filter(Boolean)
    .slice(0, 2)
    .join('')
    .toUpperCase();

  return (
    <div className="bg-white dark:bg-[#1a2d1f] rounded-2xl p-6 sm:p-7 shadow-sm border border-[#e5d8c5] dark:border-[#2f4835] flex flex-col justify-between hover:shadow-md transition-shadow space-y-4">
      {/* Top Bar: Stars + Google Badge */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1 text-amber-500">
          {[...Array(review.stars)].map((_, i) => (
            <Star key={i} className="h-4 w-4 fill-amber-400 text-amber-400" />
          ))}
          <span className="ml-1 text-xs font-bold text-gray-700 dark:text-gray-300">5.0</span>
        </div>

        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
          <CheckCircle className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
          Google Verified
        </span>
      </div>

      {/* Highlight tag if any */}
      {review.highlight && (
        <p className="text-xs font-black uppercase tracking-wider text-[#b08953] dark:text-[#d4af37]">
          &ldquo;{review.highlight}&rdquo;
        </p>
      )}

      {/* Review text */}
      <p className="text-[#1e3b26]/80 dark:text-gray-200 text-sm leading-relaxed italic flex-1">
        &ldquo;{review.text}&rdquo;
      </p>

      {/* Reviewer Details */}
      <div className="flex items-center justify-between pt-4 border-t border-[#f0e7d8] dark:border-[#2f4835]">
        <div className="flex items-center gap-3">
          <div className="relative w-10 h-10 rounded-full overflow-hidden flex-shrink-0 bg-amber-100 dark:bg-emerald-900 flex items-center justify-center font-bold text-xs text-[#1e3b26] dark:text-emerald-200 border border-[#e5d8c5]">
            {review.reviewerPhotoUrl && !imgError ? (
              <Image
                src={review.reviewerPhotoUrl}
                alt={review.name}
                fill
                sizes="40px"
                className="object-cover"
                onError={() => setImgError(true)}
              />
            ) : (
              <span>{initials}</span>
            )}
          </div>
          <div>
            <div className="flex items-center gap-1.5">
              <span className="font-bold text-sm text-[#1e3b26] dark:text-white leading-tight">
                {review.name}
              </span>
              {review.isLocalGuide && (
                <span className="px-1.5 py-0.2 text-[9px] font-black uppercase tracking-tight bg-orange-100 text-orange-800 rounded">
                  Local Guide
                </span>
              )}
            </div>
            <div className="text-[11px] text-gray-400 font-medium flex items-center gap-1">
              <span>{review.publishAt}</span>
              {review.location && <span>· {review.location}</span>}
            </div>
          </div>
        </div>

        {review.reviewUrl && (
          <a
            href={review.reviewUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`View ${review.name}'s review on Google Maps`}
            className="text-gray-400 hover:text-primary transition-colors p-1"
            title="View original review on Google Maps"
          >
            <ExternalLink className="h-4 w-4" />
          </a>
        )}
      </div>
    </div>
  );
}

export default function GoogleReviewsSection() {
  return (
    <section className="py-16 sm:py-20 px-4 sm:px-6 lg:px-8 bg-[#f5ede2] dark:bg-[#142318] border-y border-[#e5d8c5]/70 dark:border-[#243c29]">
      <div className="max-w-7xl mx-auto space-y-12">
        {/* Section Header */}
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-6 border-b border-[#e5d8c5] dark:border-[#243c29] pb-8">
          <div className="space-y-3 max-w-2xl">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-white dark:bg-[#1e3b26] border border-[#e5d8c5] dark:border-[#2f4835] text-xs font-black uppercase tracking-widest text-[#b08953]">
              <GoogleIcon className="h-3.5 w-3.5" />
              <span>Real Customer Stories</span>
            </div>
            <h2 className="text-3xl sm:text-4xl font-brand font-black text-[#1e3b26] dark:text-emerald-100 tracking-tight">
              Verified <span className="font-serif-elegant italic font-normal text-[#b08953] tracking-normal">Google Reviews</span>
            </h2>
            <p className="text-[#1e3b26]/70 dark:text-gray-300 text-sm sm:text-base leading-relaxed">
              Every single review below is 100% authentic, written by real customers on our official Google Maps profile for our farm-fresh oils, bilona ghee, raw wild honey, and traditional heritage staples.
            </p>
          </div>

          {/* Google Score Summary Card */}
          <div className="bg-white dark:bg-[#1e3b26] rounded-2xl p-4 sm:p-5 border border-[#e5d8c5] dark:border-[#2f4835] shadow-sm flex items-center gap-4 flex-shrink-0">
            <div className="w-12 h-12 rounded-xl bg-gray-50 dark:bg-emerald-950 flex items-center justify-center flex-shrink-0 shadow-inner">
              <GoogleIcon className="h-7 w-7" />
            </div>
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <span className="text-2xl font-black text-[#1e3b26] dark:text-white leading-none">
                  {googleStoreStats.rating}
                </span>
                <div className="flex text-amber-400">
                  {[...Array(5)].map((_, i) => (
                    <Star key={i} className="h-4 w-4 fill-amber-400 text-amber-400" />
                  ))}
                </div>
              </div>
              <p className="text-xs font-bold text-gray-500 dark:text-gray-400">
                Based on <span className="text-[#1e3b26] dark:text-emerald-200 font-extrabold">{googleStoreStats.reviewsCount}+ verified ratings</span>
              </p>
            </div>
          </div>
        </div>

        {/* Reviews Grid */}
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {verifiedGoogleReviews.map((review) => (
            <ReviewCard key={review.id} review={review} />
          ))}
        </div>

        {/* Footer Trust & Direct Google Maps CTA */}
        <div className="bg-white/80 dark:bg-[#1a2d1f]/80 backdrop-blur-sm rounded-2xl p-6 sm:p-8 border border-[#e5d8c5] dark:border-[#2f4835] flex flex-col sm:flex-row items-center justify-between gap-4 text-center sm:text-left">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 flex items-center justify-center flex-shrink-0">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div>
              <p className="font-bold text-sm text-[#1e3b26] dark:text-white">
                100% Unfiltered Transparency
              </p>
              <p className="text-xs text-gray-500 dark:text-gray-400">
                Sourced directly from our official Google Business listing in Coimbatore & Tamil Nadu.
              </p>
            </div>
          </div>

          <a
            href={googleStoreStats.googleMapsUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-2 bg-[#1e3b26] hover:bg-[#162d1c] text-white px-5 py-2.5 rounded-xl text-xs font-bold uppercase tracking-wider transition-all shadow-sm hover:shadow"
          >
            <span>Read All {googleStoreStats.reviewsCount}+ Google Reviews</span>
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        </div>
      </div>
    </section>
  );
}
