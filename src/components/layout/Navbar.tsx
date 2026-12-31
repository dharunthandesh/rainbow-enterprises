'use client';

import React, { useState, useEffect, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { ShoppingBag, User, Menu, X, Search, LogOut, Truck } from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { useCart } from '@/store/useCart';
import { useAuth } from '@/store/useAuth';
import { Button } from '@/components/ui/button';
import { CartDrawer } from '../shop/CartDrawer';
import { AuthModal } from '../auth/AuthModal';

const emptySubscribe = () => () => {};

export function Navbar() {
  const pathname = usePathname();
  const [isScrolled, setIsScrolled] = useState(false);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [isCartOpen, setIsCartOpen] = useState(false);
  const [isAuthOpen, setIsAuthOpen] = useState(false);
  const [isProfileOpen, setIsProfileOpen] = useState(false);
  const isHydrated = useSyncExternalStore(emptySubscribe, () => true, () => false);
  const rawCartCount = useCart((state) => state.getCartCount());
  const rawUser = useAuth((state) => state.user);
  const cartCount = isHydrated ? rawCartCount : 0;
  const user = isHydrated ? rawUser : null;

  // Handle scroll effect
  useEffect(() => {
    const handleScroll = () => {
      setIsScrolled(window.scrollY > 20);
    };
    window.addEventListener('scroll', handleScroll);
    return () => window.removeEventListener('scroll', handleScroll);
  }, []);

  // Ensure permanent crisp light theme
  useEffect(() => {
    if (typeof window !== 'undefined') {
      document.documentElement.classList.remove('dark');
      try {
        localStorage.removeItem('theme');
      } catch {}
    }
  }, []);

  const navLinks = [
    { name: 'Home', href: '/' },
    { name: 'Products', href: '/shop' },
    { name: 'Wellness & Lab', href: '/wellness' },
    { name: 'Corporate Gifting', href: '/corporate-gifting' },
    { name: 'Our Story', href: '/about' },
    { name: 'Contact', href: '/contact' },
  ];

  const getInitials = (name: string) => {
    if (!name) return 'U';
    const parts = name.trim().split(/\s+/);
    if (parts.length >= 2) {
      return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
    }
    return parts[0][0].toUpperCase();
  };

  return (
    <>
      <div className="fixed top-0 left-0 right-0 z-50 flex flex-col pointer-events-none">
        {/* Top Announcement Bar - FREE Delivery Across India */}
        <div className="pointer-events-auto w-full bg-[#132c1c] text-[#f6d7b0] py-1.5 px-3 sm:px-4 text-[10.5px] sm:text-xs font-bold tracking-wide text-center flex items-center justify-center gap-2 border-b border-[#254d31] shadow-xs select-none">
          <div className="flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5">
            <Truck className="h-3.5 w-3.5 text-amber-400 shrink-0" />
            <span className="font-black text-white">FREE Delivery Across India</span>
            <span className="text-[#f6d7b0] font-medium inline">on orders of ₹500 and above</span>
          </div>
          <span className="hidden lg:inline text-white/30">•</span>
          <span className="hidden lg:inline text-white/80 font-medium">Pan-India Express Dispatch in 24 Hours</span>
        </div>

        <header className="w-full pt-2 px-3 sm:px-6 lg:px-8 transition-all duration-300 pointer-events-none">
          <div className={`pointer-events-auto mx-auto max-w-7xl bg-white/95 backdrop-blur-md rounded-2xl lg:rounded-full border border-gray-200/60 shadow-md flex items-center justify-between gap-2 py-2.5 sm:py-3 px-3 sm:px-5 lg:px-8 transition-all duration-300 ${isScrolled ? 'py-2 sm:py-2.5 shadow-lg' : ''}`}>
          
            {/* Left: Brand Name / Logo */}
            <Link
              href="/"
              className="group select-none flex items-center gap-2 sm:gap-3 text-left focus:outline-none min-w-0 shrink-0"
              style={{ textDecoration: 'none' }}
            >
            {/* Leaf Icon & Text Stack inside a flex row */}
            <div className="flex flex-col items-center justify-center flex-shrink-0">
              {/* Leaf Icon */}
              <div className="w-5 h-5 mb-0.5 transition-transform duration-300 ease-in-out group-hover:scale-110">
                <svg
                  viewBox="0 0 24 24"
                  className="w-auto h-full fill-[#1e3b26]"
                  style={{ color: '#1e3b26' }}
                >
                  <path d="M17,8C8,10 5.9,16.17 3.82,21.34L5.71,22L7,18.06C8.8,19.16 11.23,19.34 13.88,18.58C18.95,17.13 22,12.3 22,8C22,3.7 20,2 20,2C20,2 18,3 17,8M12.44,14.63C11.89,15.18 10.74,15.72 9.47,15.13L15.35,9.25C15.65,9.7 15.65,10.33 15.18,10.8L12.44,14.63Z" />
                </svg>
              </div>

              {/* Text Stack */}
              <div className="flex flex-col items-center justify-center leading-none">
                {/* RAINBOW */}
                <span className="font-brand font-black text-base tracking-[0.05em] uppercase text-[#1e3b26]">
                  Rainbow
                </span>

                {/* ENTERPRISES */}
                <span className="font-display text-[7px] font-black tracking-[0.38em] uppercase text-[#b08953] mt-0.5 pl-[0.38em]">
                  Enterprises
                </span>
              </div>
            </div>

            {/* Tagline (Desktop xl+) */}
            <div className="hidden xl:flex flex-col justify-center border-l border-gray-200 pl-3 h-8">
              <span className="font-sans text-[9px] font-bold text-[#1e3b26]/75 uppercase tracking-wide leading-tight">
                Bringing Authentic
              </span>
              <span className="font-sans text-[9px] font-bold text-[#1e3b26]/75 uppercase tracking-wide leading-tight">
                RootsVeyr Products to You
              </span>
            </div>
          </Link>

          {/* Center: Nav Links */}
          <nav className="hidden lg:flex items-center gap-4 xl:gap-7">
            {navLinks.map((link) => {
              const isActive = pathname === link.href;
              return (
                <Link
                  key={link.href}
                  href={link.href}
                  className={`text-[13px] font-extrabold tracking-wide transition-colors duration-200 relative py-1.5 whitespace-nowrap ${
                    isActive
                      ? 'text-[#1e3b26]'
                      : 'text-gray-500 hover:text-[#1e3b26]'
                  }`}
                >
                  {link.name}
                  {isActive && (
                    <span className="absolute bottom-0 left-1/2 -translate-x-1/2 w-6 h-0.5 bg-[#1e3b26] rounded-full" />
                  )}
                </Link>
              );
            })}
          </nav>

          {/* Right: Action Buttons */}
          <div className="flex items-center gap-1 sm:gap-2 shrink-0 pr-0.5">
            {/* Search */}
            <Link
              href="/shop"
              aria-label="Search organic products"
              className="inline-flex items-center justify-center hover:bg-[#1e3b26]/5 rounded-full text-gray-700 hover:text-[#1e3b26] h-8.5 w-8.5 cursor-pointer transition-colors"
            >
              <Search className="h-4.5 w-4.5" />
            </Link>

            {/* Account / Login */}
            {user ? (
              <div className="relative">
                <Button
                  variant="ghost"
                  onClick={() => setIsProfileOpen(!isProfileOpen)}
                  aria-label="Account menu"
                  aria-expanded={isProfileOpen}
                  className="hover:bg-[#1e3b26]/10 rounded-full text-[#1e3b26] h-8.5 w-8.5 font-bold text-xs bg-[#1e3b26]/5 border border-[#1e3b26]/10 flex items-center justify-center cursor-pointer select-none p-0"
                >
                  {getInitials(user.name)}
                </Button>
                
                <AnimatePresence>
                  {isProfileOpen && (
                    <>
                      {/* Invisible backdrop to close dropdown */}
                      <div 
                        className="fixed inset-0 z-40" 
                        onClick={() => setIsProfileOpen(false)}
                      />
                      <motion.div
                        initial={{ opacity: 0, y: 10, scale: 0.95 }}
                        animate={{ opacity: 1, y: 0, scale: 1 }}
                        exit={{ opacity: 0, y: 10, scale: 0.95 }}
                        transition={{ duration: 0.15 }}
                        className="absolute right-0 mt-3 w-64 bg-white dark:bg-card border border-gray-200/60 dark:border-border rounded-2xl shadow-xl z-50 p-4 space-y-3"
                      >
                        <div className="flex items-center gap-3 pb-3 border-b border-gray-100 dark:border-border">
                          <div className="w-10 h-10 rounded-full bg-[#1e3b26]/10 text-[#1e3b26] font-black text-sm flex items-center justify-center">
                            {getInitials(user.name)}
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-bold truncate leading-tight text-gray-900">{user.name}</p>
                            <p className="text-xs text-muted-foreground truncate leading-tight mt-1">{user.email}</p>
                          </div>
                        </div>
                        
                        <div className="space-y-1">
                          {user.isAdmin ? (
                            <Link 
                              href="/admin/dashboard"
                              onClick={() => setIsProfileOpen(false)}
                              className="flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-bold text-amber-700 hover:bg-amber-50 hover:text-amber-800 transition-colors"
                              style={{ textDecoration: 'none' }}
                            >
                              <svg viewBox="0 0 24 24" className="h-4 w-4 fill-current"><path d="M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z"/></svg>
                              Admin Dashboard
                            </Link>
                          ) : (
                            <Link 
                              href="/dashboard"
                              onClick={() => setIsProfileOpen(false)}
                              className="flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-bold text-gray-700 hover:bg-[#1e3b26]/5 hover:text-[#1e3b26] transition-colors"
                              style={{ textDecoration: 'none' }}
                            >
                              <User className="h-4 w-4 text-[#1e3b26]" />
                              My Dashboard
                            </Link>
                          )}
                        </div>
                        
                        <div className="pt-2 border-t border-gray-100 dark:border-border">
                          <button
                            onClick={async () => {
                              setIsProfileOpen(false);
                              await useAuth.getState().logout();
                            }}
                            className="w-full flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-bold text-destructive hover:bg-destructive/5 transition-colors text-left border-none bg-transparent cursor-pointer"
                          >
                            <LogOut className="h-4 w-4" />
                            Sign Out
                          </button>
                        </div>
                      </motion.div>
                    </>
                  )}
                </AnimatePresence>
              </div>
            ) : (
              <Button
                variant="ghost"
                size="icon"
                onClick={() => setIsAuthOpen(true)}
                aria-label="Sign in or create account"
                className="hover:bg-[#1e3b26]/5 rounded-full text-gray-700 hover:text-[#1e3b26] h-8.5 w-8.5 cursor-pointer"
              >
                <User className="h-4.5 w-4.5" />
              </Button>
            )}

            {/* Cart */}
            <Button
              variant="ghost"
              size="icon"
              onClick={() => setIsCartOpen(true)}
              aria-label={`Shopping cart, ${cartCount} ${cartCount === 1 ? 'item' : 'items'}`}
              className="hover:bg-[#1e3b26]/5 rounded-full text-gray-700 hover:text-[#1e3b26] relative h-8.5 w-8.5 cursor-pointer"
            >
              <ShoppingBag className="h-4.5 w-4.5" />
              <span className="absolute -top-1 -right-1 bg-black text-white text-[9px] font-black w-4.5 h-4.5 rounded-full flex items-center justify-center shadow-md">
                {cartCount}
              </span>
            </Button>

            {/* Mobile/tablet menu toggle */}
            <Button
              variant="ghost"
              size="icon"
              onClick={() => setIsMobileMenuOpen(!isMobileMenuOpen)}
              aria-label={isMobileMenuOpen ? 'Close navigation menu' : 'Open navigation menu'}
              aria-expanded={isMobileMenuOpen}
              className="lg:hidden hover:bg-[#1e3b26]/5 rounded-full text-gray-700 hover:text-[#1e3b26] h-8.5 w-8.5 cursor-pointer animate-none"
            >
              {isMobileMenuOpen ? (
                <X className="h-5 w-5" />
              ) : (
                <Menu className="h-5 w-5" />
              )}
            </Button>
          </div>
          </div>
        </header>
      </div>

      {/* Mobile Navigation Drawer */}
      <AnimatePresence>
        {isMobileMenuOpen && (
          <>
            {/* Backdrop Blur Overlay */}
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 0.5 }}
              exit={{ opacity: 0 }}
              onClick={() => setIsMobileMenuOpen(false)}
              className="fixed inset-0 bg-black/60 z-[55] lg:hidden backdrop-blur-xs"
            />
            {/* Animated Menu Drawer */}
            <motion.div
              initial={{ opacity: 0, y: -15, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -15, scale: 0.96 }}
              transition={{ duration: 0.2, ease: 'easeOut' }}
              className="fixed top-[6.75rem] sm:top-[6.25rem] left-3 right-3 sm:left-6 sm:right-6 z-[55] lg:hidden rounded-2xl border border-gray-200/60 bg-white shadow-xl px-4 py-4 max-h-[calc(100vh-8rem)] overflow-y-auto"
            >
              <div className="space-y-1">
                {navLinks.map((link) => {
                  const isActive = pathname === link.href;
                  return (
                    <Link
                      key={link.href}
                      href={link.href}
                      onClick={() => setIsMobileMenuOpen(false)}
                      className={`block px-4 py-3 rounded-xl text-sm font-extrabold transition-colors ${
                        isActive
                          ? 'bg-[#1e3b26]/10 text-[#1e3b26]'
                          : 'text-gray-700 hover:bg-[#1e3b26]/5 hover:text-[#1e3b26]'
                      }`}
                    >
                      {link.name}
                    </Link>
                  );
                })}
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>

      {/* Cart Drawer */}
      <CartDrawer isOpen={isCartOpen} onClose={() => setIsCartOpen(false)} />

      {/* Auth Modal */}
      <AuthModal isOpen={isAuthOpen} onClose={() => setIsAuthOpen(false)} />
    </>
  );
}

