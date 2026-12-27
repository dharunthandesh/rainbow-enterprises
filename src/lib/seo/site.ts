import type { Metadata } from 'next';

export const NOINDEX_ROBOTS = {
  index: false,
  follow: false,
} as const;

export function isPreviewDeployment(
  env: Record<string, string | undefined> = process.env
): boolean {
  return (
    env.VERCEL_ENV === 'preview' ||
    env.NEXT_PUBLIC_VERCEL_ENV === 'preview'
  );
}

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);

function isNonProductionHost(hostname: string, env: Record<string, string | undefined>): boolean {
  const lower = hostname.toLowerCase();
  if (LOCAL_HOSTNAMES.has(lower) || lower.endsWith('.local')) {
    return true;
  }
  if (env.VERCEL_ENV === 'preview' && lower.endsWith('.vercel.app')) {
    return true;
  }
  return false;
}

/**
 * Returns the explicitly configured production HTTPS site URL when and only when
 * the deployment is a confirmed non-preview production origin.
 * Never guesses rainbowenterprises.in or emits localhost/preview canonicals.
 */
export function getConfirmedProductionSiteUrl(
  env: Record<string, string | undefined> = process.env
): URL | null {
  if (env.VERCEL_ENV === 'preview') {
    return null;
  }

  const raw = env.NEXT_PUBLIC_SITE_URL?.trim();
  if (!raw) {
    return null;
  }

  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') {
      return null;
    }
    if (isNonProductionHost(parsed.hostname, env)) {
      return null;
    }
    return new URL(parsed.origin);
  } catch {
    return null;
  }
}

/**
 * Base URL used exclusively for sitemap.xml & robots.txt routes when Next.js builds URL entries.
 * Uses the confirmed production origin if set, or the explicit configured origin, without ever inventing
 * an unconfirmed domain like rainbowenterprises.in.
 */
export function getSitemapBaseUrl(
  env: Record<string, string | undefined> = process.env
): string {
  const confirmed = getConfirmedProductionSiteUrl(env);
  if (confirmed) {
    return confirmed.origin;
  }

  const raw = env.NEXT_PUBLIC_SITE_URL?.trim();
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.origin;
      }
    } catch {
      // ignore invalid URL
    }
  }

  const vercelUrl = env.VERCEL_URL?.trim().replace(/^https?:\/\//i, '');
  if (vercelUrl) {
    return `https://${vercelUrl}`;
  }

  return 'http://localhost:3000';
}

export function getMetadataAlternates(
  pathname: string,
  env: Record<string, string | undefined> = process.env
): Metadata['alternates'] | undefined {
  const siteUrl = getConfirmedProductionSiteUrl(env);
  if (!siteUrl) {
    return undefined;
  }
  const normalizedPath = pathname.startsWith('/') ? pathname : `/${pathname}`;
  return {
    canonical: new URL(normalizedPath, siteUrl).toString(),
  };
}

export function buildPublicPageMetadata(params: {
  title: string;
  description: string;
  pathname: string;
  imageUrl?: string | null;
  env?: Record<string, string | undefined>;
}): Metadata {
  const env = params.env ?? process.env;
  const siteUrl = getConfirmedProductionSiteUrl(env);
  const alternates = getMetadataAlternates(params.pathname, env);
  const resolvedOgUrl = siteUrl
    ? new URL(params.pathname.startsWith('/') ? params.pathname : `/${params.pathname}`, siteUrl).toString()
    : undefined;

  const images =
    params.imageUrl && params.imageUrl.trim()
      ? [
          {
            url:
              siteUrl && params.imageUrl.startsWith('/')
                ? new URL(params.imageUrl, siteUrl).toString()
                : params.imageUrl,
          },
        ]
      : undefined;

  return {
    title: params.title,
    description: params.description,
    ...(alternates ? { alternates } : {}),
    openGraph: {
      title: params.title,
      description: params.description,
      siteName: 'Rainbow Enterprises',
      locale: 'en_IN',
      type: 'website',
      ...(resolvedOgUrl ? { url: resolvedOgUrl } : {}),
      ...(images ? { images } : {}),
    },
  };
}
