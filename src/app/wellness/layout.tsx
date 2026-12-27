import type { Metadata } from 'next';
import { buildPublicPageMetadata } from '@/lib/seo/site';

export const metadata: Metadata = buildPublicPageMetadata({
  title: 'Wellness & Lab Standards | Rainbow Enterprises',
  description:
    'Explore nutrition guidance, cold-pressed oil benefits, raw honey purity testing, and traditional wellness pairings from Rainbow Enterprises.',
  pathname: '/wellness',
});

export default function WellnessLayout({ children }: { children: React.ReactNode }) {
  return children;
}
