import type { MetadataRoute } from 'next';
import {
  getConfirmedProductionSiteUrl,
  getSitemapBaseUrl,
  isPreviewDeployment,
} from '@/lib/seo/site';

export function buildRobotsRules(
  env: Record<string, string | undefined> = process.env
): MetadataRoute.Robots {
  if (isPreviewDeployment(env)) {
    return {
      rules: [
        {
          userAgent: '*',
          disallow: '/',
        },
      ],
    };
  }

  const productionUrl = getConfirmedProductionSiteUrl(env);
  const baseUrl = getSitemapBaseUrl(env);

  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        // Keep API and OAuth callback endpoints out of crawls while allowing crawlers to inspect HTML noindex directives on transactional/private pages.
        disallow: ['/api/', '/auth/'],
      },
    ],
    ...(productionUrl ? { sitemap: `${baseUrl}/sitemap.xml` } : {}),
  };
}

export default function robots(): MetadataRoute.Robots {
  return buildRobotsRules();
}
