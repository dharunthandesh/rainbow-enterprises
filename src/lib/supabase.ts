import { createBrowserClient } from '@supabase/ssr';
import { createClient, SupabaseClient } from '@supabase/supabase-js';

const supabaseUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
const supabasePublishableKey = (
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
  ''
).trim();

// Fallback to client-side mocks if keys are not configured or are placeholder keys
export const isSupabaseConfigured =
  !!supabaseUrl &&
  /^https?:\/\/[^/]+/i.test(supabaseUrl) &&
  !!supabasePublishableKey &&
  !supabaseUrl.includes('placeholder-project-id') &&
  !supabaseUrl.includes('your-project-id') &&
  (supabasePublishableKey.startsWith('sb_publishable_') || supabasePublishableKey.startsWith('eyJ'));

let browserClient: SupabaseClient | null = null;

export function getBrowserSupabaseClient(): SupabaseClient {
  if (typeof window === 'undefined') {
    return createClient(
      isSupabaseConfigured ? supabaseUrl : 'https://placeholder-project-id.supabase.co',
      isSupabaseConfigured ? supabasePublishableKey : 'placeholder-anon-key'
    );
  }

  if (!browserClient) {
    browserClient = createBrowserClient(
      isSupabaseConfigured ? supabaseUrl : 'https://placeholder-project-id.supabase.co',
      isSupabaseConfigured ? supabasePublishableKey : 'placeholder-anon-key',
      {
        isSingleton: true,
      }
    ) as unknown as SupabaseClient;
  }

  return browserClient;
}

export const supabase: SupabaseClient = getBrowserSupabaseClient();

export interface Product {
  id: string;
  category_id: string;
  name: string;
  slug: string;
  description: string;
  price: number;
  original_price?: number | null;
  weight: string;
  stock: number;
  stock_version?: number;
  is_featured: boolean;
  is_active?: boolean;
  image_url: string;
  images?: string[];
  created_at: string;
  updated_at?: string;
}

export interface Category {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  image_url: string | null;
  created_at: string;
  updated_at?: string;
}
