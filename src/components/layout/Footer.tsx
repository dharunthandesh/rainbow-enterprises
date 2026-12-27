'use client';

import React from 'react';
import Link from 'next/link';
import { Mail, Phone, MapPin, Truck, ShieldCheck, Heart } from 'lucide-react';

export function Footer() {
  return (
    <footer className="bg-muted/30 border-t border-border mt-20">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-16">
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-10">
          {/* Brand & Description (Col 1 & 2 on lg) */}
          <div className="lg:col-span-2 space-y-4">
            <Link href="/" className="flex items-center gap-2 group">
              <span className="text-2xl font-black tracking-wider bg-gradient-to-r from-primary via-[#b08953] to-primary bg-clip-text text-transparent group-hover:scale-105 transition-transform duration-300">
                RAINBOW
              </span>
              <span className="text-xs font-bold text-muted-foreground tracking-widest uppercase border-l border-border pl-2">
                Enterprises
              </span>
            </Link>
            <p className="text-sm text-muted-foreground leading-relaxed max-w-sm">
              Bringing you nature&apos;s finest selection of organic products. Sourced directly from local farmers using traditional cold-pressed (vagai mara chekku) and chemical-free methods.
            </p>

            {/* Trust badges */}
            <div className="flex flex-col gap-2 pt-1">
              <div className="flex items-center gap-2 text-xs font-bold text-emerald-800 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 px-3.5 py-2 rounded-xl w-fit border border-emerald-200 dark:border-emerald-800/40 shadow-xs">
                <Truck className="h-4 w-4 text-emerald-600" />
                <span>FREE Delivery Across India (Orders ₹500 &amp; Above)</span>
              </div>
              <div className="flex items-center gap-2 text-xs font-bold text-primary bg-primary/10 px-3.5 py-2 rounded-xl w-fit">
                <ShieldCheck className="h-4 w-4" />
                <span>100% Authentic Organic RootsVeyr Products</span>
              </div>
            </div>
          </div>

          {/* Quick Links */}
          <div>
            <h3 className="font-bold text-sm uppercase tracking-wider mb-5">Explore</h3>
            <ul className="space-y-3 text-sm">
              <li>
                <Link href="/" className="text-muted-foreground hover:text-primary transition-colors">
                  Home
                </Link>
              </li>
              <li>
                <Link href="/shop" className="text-muted-foreground hover:text-primary transition-colors">
                  Shop All Products
                </Link>
              </li>
              <li>
                <Link href="/cart" className="text-muted-foreground hover:text-primary transition-colors">
                  My Cart
                </Link>
              </li>
              <li>
                <Link href="/track-order" className="text-muted-foreground hover:text-primary transition-colors">
                  Track Order
                </Link>
              </li>
              <li>
                <Link href="/wellness" className="text-muted-foreground hover:text-primary transition-colors">
                  Wellness & Lab
                </Link>
              </li>
              <li>
                <Link href="/corporate-gifting" className="text-muted-foreground hover:text-primary transition-colors">
                  Corporate Gifting
                </Link>
              </li>
              <li>
                <Link href="/about" className="text-muted-foreground hover:text-primary transition-colors">
                  Our Story
                </Link>
              </li>
            </ul>
          </div>

          {/* Customer Care & Policies */}
          <div>
            <h3 className="font-bold text-sm uppercase tracking-wider mb-5">Customer Care</h3>
            <ul className="space-y-3 text-sm">
              <li>
                <Link href="/faq" className="text-muted-foreground hover:text-primary transition-colors">
                  Help & FAQs
                </Link>
              </li>
              <li>
                <Link href="/shipping-policy" className="text-muted-foreground hover:text-primary transition-colors">
                  Shipping & Delivery
                </Link>
              </li>
              <li>
                <Link href="/returns-policy" className="text-muted-foreground hover:text-primary transition-colors">
                  Returns & Refunds
                </Link>
              </li>
              <li>
                <Link href="/privacy-policy" className="text-muted-foreground hover:text-primary transition-colors">
                  Privacy Policy
                </Link>
              </li>
              <li>
                <Link href="/terms" className="text-muted-foreground hover:text-primary transition-colors">
                  Terms & Conditions
                </Link>
              </li>
              <li>
                <Link href="/contact" className="text-muted-foreground hover:text-primary transition-colors">
                  Contact Support
                </Link>
              </li>
            </ul>
          </div>

          {/* Contact Details */}
          <div>
            <h3 className="font-bold text-sm uppercase tracking-wider mb-5">Visit & Contact</h3>
            <ul className="space-y-4 text-sm">
              <li className="flex gap-3">
                <MapPin className="h-5 w-5 text-primary flex-shrink-0 mt-0.5" />
                <span className="text-muted-foreground leading-relaxed">
                  No:1, Vandikaran St, opp. Srinivasa Theatre,<br />
                  Panneerselvam Nagar, West Mambalam,<br />
                  Chennai, Tamil Nadu 600033
                </span>
              </li>
              <li className="flex gap-3 items-center">
                <Phone className="h-5 w-5 text-primary flex-shrink-0" />
                <span className="text-muted-foreground hover:text-primary transition-colors">
                  +91 91760 88989
                </span>
              </li>
              <li className="flex gap-3 items-center">
                <Mail className="h-5 w-5 text-primary flex-shrink-0" />
                <span className="text-muted-foreground hover:text-primary transition-colors">
                  raiinbow27@gmail.com
                </span>
              </li>
            </ul>
          </div>
        </div>

        {/* Bottom Bar */}
        <div className="border-t border-border mt-14 pt-8 flex flex-col sm:flex-row justify-between items-center gap-3 text-xs text-muted-foreground">
          <p>© {new Date().getFullYear()} Rainbow Enterprises. All rights reserved.</p>
          <div className="flex items-center gap-4 text-xs">
            <Link href="/privacy-policy" className="hover:text-primary transition-colors">Privacy</Link>
            <span>•</span>
            <Link href="/terms" className="hover:text-primary transition-colors">Terms</Link>
            <span>•</span>
            <Link href="/shipping-policy" className="hover:text-primary transition-colors">Shipping</Link>
            <span>•</span>
            <Link href="/faq" className="hover:text-primary transition-colors">FAQs</Link>
          </div>
          <p className="text-xs font-medium">Developed by <span className="font-black text-[#b08953] tracking-wide">TRIYO</span></p>
        </div>
      </div>
    </footer>
  );
}
