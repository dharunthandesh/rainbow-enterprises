import type { Metadata } from 'next';
import { buildPublicPageMetadata } from '@/lib/seo/site';

export const metadata: Metadata = buildPublicPageMetadata({
  title: 'Corporate Gifting & Custom Organic Hampers | Rainbow Enterprises',
  description:
    'Curated wooden and eco-kraft organic gift hampers featuring cold-pressed oils, bilona cow ghee, raw forest honey, and wellness teas from Chennai.',
  pathname: '/corporate-gifting',
});

export default function CorporateGiftingLayout({ children }: { children: React.ReactNode }) {
  return children;
}
