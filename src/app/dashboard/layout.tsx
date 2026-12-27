import type { Metadata } from 'next';
import { NOINDEX_ROBOTS } from '@/lib/seo/site';

export const metadata: Metadata = {
  title: 'My Account Dashboard | Rainbow Enterprises',
  description: 'Manage your account settings, delivery addresses, and order history.',
  robots: NOINDEX_ROBOTS,
};

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  return children;
}
