import type { Metadata } from 'next';
import { NOINDEX_ROBOTS } from '@/lib/seo/site';

export const metadata: Metadata = {
  title: 'Shopping Cart | Rainbow Enterprises',
  description: 'Review your selected organic products before checkout.',
  robots: NOINDEX_ROBOTS,
};

export default function CartLayout({ children }: { children: React.ReactNode }) {
  return children;
}
