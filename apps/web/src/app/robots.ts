import { env } from '@/env.mjs';

import type { MetadataRoute } from 'next';

import { isProduction } from '@/lib/general-helpers';

const baseUrl = env.APP_PUBLIC_URL;

const PUBLIC_ALLOW_PATHS = [
  '/',
  '/llms.txt',
  '/llms-full.txt',
  '/.well-known/mcp.json',
  '/.well-known/api-catalog',
  '/api/mcp',
  '/api/v1/rate/openapi.json',
];

const PRIVATE_DISALLOW_PATHS = [
  '/login',
  '/watchlist',
  '/api/csp-report',
  '/api/v1/rate/revalidate',
  '/api/v1/rate/watchlist/unsubscribe',
];

const AI_RETRIEVAL_CRAWLERS = [
  'OAI-SearchBot',
  'ChatGPT-User',
  'PerplexityBot',
  'Claude-SearchBot',
  'Claude-User',
] as const;

export default function robots(): MetadataRoute.Robots {
  return isProduction()
    ? {
        rules: [
          {
            userAgent: '*',
            allow: PUBLIC_ALLOW_PATHS,
            disallow: PRIVATE_DISALLOW_PATHS,
          },
          ...AI_RETRIEVAL_CRAWLERS.map((userAgent) => ({
            userAgent,
            allow: PUBLIC_ALLOW_PATHS,
            disallow: PRIVATE_DISALLOW_PATHS,
          })),
        ],
        sitemap: new URL('sitemap.xml', baseUrl).toString(),
      }
    : {
        rules: {
          userAgent: '*',
          disallow: '/',
        },
      };
}
