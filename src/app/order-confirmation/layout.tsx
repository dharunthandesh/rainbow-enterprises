import type { Metadata } from 'next';
import { NOINDEX_ROBOTS } from '@/lib/seo/site';

export const metadata: Metadata = {
  title: 'Order Confirmation | Rainbow Enterprises',
  description: 'Order receipt and summary from Rainbow Enterprises.',
  robots: NOINDEX_ROBOTS,
};

export default function OrderConfirmationLayout({ children }: { children: React.ReactNode }) {
  return children;
}
