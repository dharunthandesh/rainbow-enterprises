import type { Metadata } from 'next';
import { NOINDEX_ROBOTS } from '@/lib/seo/site';

export const metadata: Metadata = {
  title: 'Admin Panel | Rainbow Enterprises',
  description: 'Secure administrative portal for Rainbow Enterprises.',
  robots: NOINDEX_ROBOTS,
};

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="admin-layout">
      {children}
    </div>
  );
}
