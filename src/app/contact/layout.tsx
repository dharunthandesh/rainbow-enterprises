import type { Metadata } from 'next';
import { buildPublicPageMetadata } from '@/lib/seo/site';

export const metadata: Metadata = buildPublicPageMetadata({
  title: 'Contact Us | Rainbow Enterprises',
  description:
    'Reach Rainbow Enterprises in West Mambalam, Chennai via WhatsApp, phone, or email for product enquiries and wholesale assistance.',
  pathname: '/contact',
});

export default function ContactLayout({ children }: { children: React.ReactNode }) {
  return children;
}
