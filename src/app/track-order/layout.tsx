import type { Metadata } from 'next';
import { NOINDEX_ROBOTS } from '@/lib/seo/site';

export const metadata: Metadata = {
  title: 'Track Order | Rainbow Enterprises',
  description: 'View current fulfillment status for your Rainbow Enterprises order.',
  robots: NOINDEX_ROBOTS,
};

export default function TrackOrderLayout({ children }: { children: React.ReactNode }) {
  return children;
}
