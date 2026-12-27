import type { Metadata } from 'next';
import { NOINDEX_ROBOTS } from '@/lib/seo/site';

export const metadata: Metadata = {
  title: 'Reset Password | Rainbow Enterprises',
  description: 'Set a new password for your Rainbow Enterprises customer account.',
  robots: NOINDEX_ROBOTS,
};

export default function ResetPasswordLayout({ children }: { children: React.ReactNode }) {
  return children;
}
