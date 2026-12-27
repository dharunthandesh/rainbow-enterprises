import type { Metadata } from 'next';
import { NOINDEX_ROBOTS } from '@/lib/seo/site';

export const metadata: Metadata = {
  title: 'Secure Checkout | Rainbow Enterprises',
  description: 'Review your delivery details and order summary at Rainbow Enterprises.',
  robots: NOINDEX_ROBOTS,
};

export default function CheckoutLayout({ children }: { children: React.ReactNode }) {
  return children;
}
