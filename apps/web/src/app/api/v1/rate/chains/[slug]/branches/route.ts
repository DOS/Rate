import { NextRequest, NextResponse } from 'next/server';
import {
  PUBLIC_API_CORS_HEADERS,
  jsonApiError,
} from '@/server/rate/api-handler';
import { handleChainBranchesGet } from '@/server/rate/chain-branches-api';

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const UNSAFE_CHAIN_SLUGS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'null',
  'undefined',
  'nan',
  'none',
]);
const SAFE_CHAIN_PATH_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const NEGATIVE_ZERO_TEXT_RE = /^-0(?:\.0+)?$/;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

const ALLOWED_QUERY_KEYS: readonly string[] = [
  'locale',
  'province',
  'district',
  'sort',
  'limit',
  'offset',
];

const PUBLIC_API_ERROR_HEADERS: Record<string, string> = {
  ...PUBLIC_API_CORS_HEADERS,
  'Cache-Control': 'no-store',
};

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeIsError(value: unknown): value is Error {
  try {
    return value instanceof Error;
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function safeGetOwn(obj: unknown, key: string): unknown {
  if (UNSAFE_KEYS.has(key) || obj === null || typeof obj !== 'object') {
    return undefined;
  }
  try {
    return Object.hasOwn(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function safeReadRequestUrl(request: unknown): string | null {
  if (request === null || typeof request !== 'object') return null;
  try {
    if (request instanceof Request) {
      return typeof request.url === 'string' && request.url.length > 0
        ? request.url
        : null;
    }
  } catch {
    return null;
  }
  try {
    const nextUrl = (request as { nextUrl?: unknown }).nextUrl;
    if (nextUrl !== null && typeof nextUrl === 'object') {
      const href = (nextUrl as { href?: unknown }).href;
      if (typeof href === 'string' && href.length > 0) return href;
    }
  } catch {
    // Fall through to own url check.
  }
  if (isPlainRecord(request)) {
    const rawUrl = safeGetOwn(request, 'url');
    return typeof rawUrl === 'string' && rawUrl.length > 0 ? rawUrl : null;
  }
  return null;
}

async function safeResolveChainSlug(context: unknown): Promise<string | null> {
  if (!isPlainRecord(context)) return null;
  const rawParams = safeGetOwn(context, 'params');
  if (rawParams === null || rawParams === undefined) return null;
  let resolvedParams: unknown;
  try {
    resolvedParams = await Promise.resolve(rawParams);
  } catch {
    return null;
  }
  if (!isPlainRecord(resolvedParams)) return null;
  const rawSlug = safeGetOwn(resolvedParams, 'slug');
  if (typeof rawSlug !== 'string') return null;
  const cleaned = sanitizeLoneSurrogates(rawSlug)
    .replace(CONTROL_CHAR_RE, '')
    .trim()
    .toLowerCase();
  if (
    !cleaned ||
    cleaned.length > 120 ||
    !SAFE_CHAIN_PATH_SLUG_RE.test(cleaned) ||
    cleaned.includes('..') ||
    cleaned.endsWith('.') ||
    UNSAFE_CHAIN_SLUGS.has(cleaned)
  ) {
    return null;
  }
  return cleaned;
}

function sanitizeChainBranchesUrl(rawUrl: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(sanitizeLoneSurrogates(rawUrl));
  } catch {
    return null;
  }
  const cleanUrl = new URL(`${parsed.origin}${parsed.pathname}`);
  for (let i = 0; i < ALLOWED_QUERY_KEYS.length; i += 1) {
    const key = ALLOWED_QUERY_KEYS[i];
    if (!key) continue;
    const rawVal = parsed.searchParams.get(key);
    if (rawVal === null) continue;
    let sanitized = sanitizeLoneSurrogates(rawVal);
    if (key === 'limit' || key === 'offset') {
      const trimmed = sanitized.replace(CONTROL_CHAR_RE, '').trim();
      if (NEGATIVE_ZERO_TEXT_RE.test(trimmed)) {
        sanitized = '0';
      } else if (RADIX_PREFIX_RE.test(trimmed)) {
        // Keep non-decimal radix intact so downstream validator returns 400.
        sanitized = trimmed;
      }
    }
    cleanUrl.searchParams.set(key, sanitized);
  }
  return cleanUrl;
}

type RouteContext = {
  params: Promise<{ slug: string }>;
};

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: PUBLIC_API_CORS_HEADERS,
  });
}

/**
 * GET /api/v1/rate/chains/[slug]/branches?province=&district=&sort=&limit=&offset=
 * Returns paginated, province/district-filterable published Place branches for a Chain Brand Item.
 */
export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const cleanSlug = await safeResolveChainSlug(context);
    if (!cleanSlug) {
      return jsonApiError(
        400,
        'Invalid chain slug',
        undefined,
        PUBLIC_API_ERROR_HEADERS
      );
    }

    const rawUrl = safeReadRequestUrl(request);
    if (!rawUrl) {
      return jsonApiError(
        400,
        'Invalid request URL',
        undefined,
        PUBLIC_API_ERROR_HEADERS
      );
    }
    const cleanUrl = sanitizeChainBranchesUrl(rawUrl);
    if (!cleanUrl) {
      return jsonApiError(
        400,
        'Invalid request URL',
        undefined,
        PUBLIC_API_ERROR_HEADERS
      );
    }

    const sanitizedParams: { slug: string } = {} as { slug: string };
    setOwnProperty(sanitizedParams, 'slug', cleanSlug);
    const sanitizedContext: RouteContext = {} as RouteContext;
    setOwnProperty(
      sanitizedContext,
      'params',
      Promise.resolve(sanitizedParams)
    );

    const sanitizedRequest = new Request(cleanUrl.toString(), {
      method: 'GET',
    });

    return await handleChainBranchesGet(sanitizedRequest, sanitizedContext);
  } catch (error) {
    return jsonApiError(
      500,
      'Failed to load chain branches',
      safeIsError(error) ? error : undefined,
      PUBLIC_API_ERROR_HEADERS
    );
  }
}
