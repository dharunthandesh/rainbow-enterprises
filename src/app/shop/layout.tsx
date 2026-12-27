import type { Metadata } from 'next';
import { buildPublicPageMetadata } from '@/lib/seo/site';

export const metadata: Metadata = buildPublicPageMetadata({
  title: 'Shop Pure Organic Foods & Cold-Pressed Oils | Rainbow Enterprises',
  description:
    'Browse traditional wood cold-pressed oils, bilona desi cow ghee, raw mountain honey, ancient millets, herbal teas, and organic pantry staples.',
  pathname: '/shop',
});

export default function ShopLayout({ children }: { children: React.ReactNode }) {
  return children;
}
