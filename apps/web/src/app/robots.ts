import { env } from '@/env.mjs';

import type { MetadataRoute } from 'next';

import { isProduction } from '@/lib/general-helpers';

const DEFAULT_PUBLIC_BASE_URL = 'https://rate.vn';
const MAX_PUBLIC_URL_LENGTH = 2048;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_OR_FORMAT_RE = /[\p{Cc}\p{Cf}\uFFFD]/u;

const PUBLIC_ALLOW_PATHS = [
  '/',
  '/businesses',
  '/businesses/',
  '/llms.txt',
  '/llms-full.txt',
  '/.well-known/mcp.json',
  '/.well-known/agent-card.json',
  '/.well-known/ai-plugin.json',
  '/.well-known/api-catalog',
  '/.well-known/security.txt',
  '/mcp',
  '/api/mcp',
  '/api/v1/rate/openapi.json',
  '/manifest.webmanifest',
  '/opensearch.xml',
];

const PRIVATE_DISALLOW_PATHS = [
  '/login',
  '/register',
  '/forgot-password',
  '/two-factor-auth',
  '/account',
  '/admin',
  // Scope private /business portal rules so they never prefix-match /businesses.
  '/business$',
  '/business/',
  '/business?',
  '/watchlist',
  '/api/watchlist',
  '/api/alerts',
  '/api/v1/auth',
  '/api/csp-report',
  '/api/v1/rate/admin',
  // Scope private owner workspace API rules so they never prefix-match /api/v1/rate/businesses.
  '/api/v1/rate/business$',
  '/api/v1/rate/business/',
  '/api/v1/rate/business?',
  '/api/v1/rate/revalidate',
  '/api/v1/rate/watchlist/unsubscribe',
];

const AI_SEARCH_AND_CITATION_CRAWLERS = [
  'GPTBot',
  'OAI-SearchBot',
  'ChatGPT-User',
  'ClaudeBot',
  'Claude-SearchBot',
  'Claude-User',
  'PerplexityBot',
  'Perplexity-User',
  'MistralAI-User',
  'Google-Extended',
  'Applebot',
  'Applebot-Extended',
  'Amazonbot',
  'Meta-ExternalAgent',
  'DeepSeekBot',
  'DuckAssistBot',
  'cohere-ai',
  'Diffbot',
] as const;

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function resolveSafeRobotsBaseUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') return DEFAULT_PUBLIC_BASE_URL;
  if (
    rawUrl.length > MAX_PUBLIC_URL_LENGTH ||
    LONE_SURROGATE_RE.test(rawUrl) ||
    CONTROL_OR_FORMAT_RE.test(rawUrl)
  ) {
    return DEFAULT_PUBLIC_BASE_URL;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || /\s/u.test(trimmed)) {
    return DEFAULT_PUBLIC_BASE_URL;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return DEFAULT_PUBLIC_BASE_URL;
    }
    if (
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return DEFAULT_PUBLIC_BASE_URL;
    }
    const normalized = stripTrailingSlashes(
      `${parsed.origin}${parsed.pathname}`
    );
    if (
      !normalized ||
      normalized.length > MAX_PUBLIC_URL_LENGTH ||
      LONE_SURROGATE_RE.test(normalized)
    ) {
      return DEFAULT_PUBLIC_BASE_URL;
    }
    return normalized;
  } catch {
    return DEFAULT_PUBLIC_BASE_URL;
  }
}

function buildSitemapUrl(rawUrl: unknown): string {
  const safeBaseUrl = resolveSafeRobotsBaseUrl(rawUrl);
  try {
    return new URL('sitemap.xml', `${safeBaseUrl}/`).toString();
  } catch {
    return `${DEFAULT_PUBLIC_BASE_URL}/sitemap.xml`;
  }
}

export default function robots(): MetadataRoute.Robots {
  let prod = false;
  try {
    prod = isProduction();
  } catch {
    prod = false;
  }
  let rawPublicUrl: unknown;
  try {
    rawPublicUrl = env.APP_PUBLIC_URL;
  } catch {
    rawPublicUrl = DEFAULT_PUBLIC_BASE_URL;
  }
  return prod
    ? {
        rules: [
          {
            userAgent: '*',
            allow: [...PUBLIC_ALLOW_PATHS],
            disallow: [...PRIVATE_DISALLOW_PATHS],
          },
          ...AI_SEARCH_AND_CITATION_CRAWLERS.map((userAgent) => ({
            userAgent,
            allow: [...PUBLIC_ALLOW_PATHS],
            disallow: [...PRIVATE_DISALLOW_PATHS],
          })),
        ],
        sitemap: buildSitemapUrl(rawPublicUrl),
      }
    : {
        rules: {
          userAgent: '*',
          disallow: '/',
        },
      };
}
