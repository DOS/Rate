import { createHash, timingSafeEqual } from 'node:crypto';
import { revalidatePath, revalidateTag } from 'next/cache';
import { after, type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import {
  isSafeRevalidationPath,
  resolveRevalidationTargets,
} from '@/server/rate';
import {
  buildIndexNowUrlsFromRevalidation,
  getConfiguredIndexNowKey,
  releaseIndexNowCooldownUrls,
  selectIndexNowUrlsWithCooldown,
  submitIndexNowUrls,
} from '@/lib/indexnow';
import { createLogger } from '@/lib/logger';
import { routing } from '@/lib/navigation';
import {
  jsonApiError,
  payloadTooLargeResponse,
  readBoundedJsonBody,
} from '@/server/rate/api-handler';

const log = createLogger('api.revalidate');

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const WHITESPACE_RE = /\s/;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const BEARER_PREFIX_RE = /^Bearer\s+/i;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const MAX_BODY_DEPTH = 4;
const MAX_BODY_KEYS = 32;
const MAX_BODY_ARRAY_ITEMS = 64;

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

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

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number.parseInt(key, 10);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function denseArrayItems<T>(
  input: unknown,
  maxItems: number = MAX_BODY_ARRAY_ITEMS
): T[] {
  const out: T[] = [];
  if (!safeIsArray(input)) return out;
  const len = safeArrayLength(input);
  if (len === 0) return out;
  let ownKeys: string[];
  try {
    ownKeys = Object.getOwnPropertyNames(input);
  } catch {
    return out;
  }
  const indices: number[] = [];
  for (let i = 0; i < ownKeys.length; i += 1) {
    const k = ownKeys[i];
    if (typeof k === 'string' && isArrayIndexKey(k, len)) {
      appendItem(indices, Number.parseInt(k, 10));
    }
  }
  indices.sort((a, b) => a - b);
  const limit = Math.min(indices.length, maxItems);
  for (let i = 0; i < limit; i += 1) {
    const idx = indices[i];
    if (idx === undefined) continue;
    let entry: unknown;
    try {
      entry = input[idx];
    } catch {
      continue;
    }
    if (entry !== undefined) {
      appendItem(out, entry as T);
    }
  }
  return out;
}

function safeOwnRecordKeys(obj: Record<string, unknown>): string[] {
  let rawKeys: string[];
  try {
    rawKeys = Object.keys(obj);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (let i = 0; i < rawKeys.length; i += 1) {
    const key = rawKeys[i];
    if (typeof key === 'string' && !UNSAFE_KEYS.has(key)) {
      appendItem(out, key);
    }
  }
  return out;
}

function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_BODY_DEPTH) return undefined;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeLoneSurrogates(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : value;
  }
  if (typeof value === 'boolean') return value;

  if (safeIsArray(value)) {
    const dense = denseArrayItems<unknown>(value, MAX_BODY_ARRAY_ITEMS);
    const out: unknown[] = [];
    for (let i = 0; i < dense.length; i += 1) {
      appendItem(out, sanitizeJsonValue(dense[i], depth + 1));
    }
    return out;
  }

  if (isPlainRecord(value)) {
    const keys = safeOwnRecordKeys(value);
    const out: Record<string, unknown> = {};
    const limit = Math.min(keys.length, MAX_BODY_KEYS);
    for (let i = 0; i < limit; i += 1) {
      const key = keys[i];
      if (key === undefined) continue;
      const cleanKey = sanitizeLoneSurrogates(key);
      if (!cleanKey || UNSAFE_KEYS.has(cleanKey)) continue;
      let prop: unknown;
      try {
        if (!Object.hasOwn(value, key)) continue;
        prop = value[key];
      } catch {
        continue;
      }
      if (prop === undefined) continue;
      setOwnProperty(out, cleanKey, sanitizeJsonValue(prop, depth + 1));
    }
    return out;
  }

  return undefined;
}

function safeRequestHeaders(request: NextRequest): Headers {
  try {
    const headers = request.headers;
    if (headers && typeof headers.get === 'function') {
      return headers;
    }
  } catch {
    // Fall back to empty headers for malformed/revoked request objects.
  }
  return new Headers();
}

function isValidTokenFormat(trimmed: string): boolean {
  return (
    trimmed.length > 0 &&
    trimmed.length <= MAX_REVALIDATE_TOKEN_LENGTH &&
    !WHITESPACE_RE.test(trimmed) &&
    !CONTROL_CHAR_RE.test(trimmed) &&
    !HAS_LONE_SURROGATE_RE.test(trimmed)
  );
}

const REVALIDATE_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, X-Rate-Revalidate-Token',
  'Cache-Control': 'private, no-store',
};

const RevalidateRequestSchema = z
  .object({
    tags: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
    slugs: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
    categories: z.array(z.string().trim().min(1).max(60)).max(10).optional(),
    merchants: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
    paths: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(200)
          .refine((p) => isSafeRevalidationPath(p), {
            message:
              'Path must start with a single / and contain no backslashes or control characters',
          })
      )
      .max(20)
      .optional(),
  })
  .strict();

const MAX_REVALIDATE_TOKEN_LENGTH = 512;

export function verifyRevalidateSecret(
  providedToken: string | null,
  expectedSecret: string | undefined
): boolean {
  if (
    typeof providedToken !== 'string' ||
    typeof expectedSecret !== 'string' ||
    !expectedSecret.trim()
  ) {
    return false;
  }
  const cleanProvided = providedToken.trim();
  const cleanExpected = expectedSecret.trim();
  if (
    !isValidTokenFormat(cleanProvided) ||
    !isValidTokenFormat(cleanExpected)
  ) {
    return false;
  }
  const digestA = createHash('sha256').update(cleanProvided).digest();
  const digestB = createHash('sha256').update(cleanExpected).digest();
  return timingSafeEqual(digestA, digestB);
}

export function extractProvidedToken(request: NextRequest): string | null {
  const headers = safeRequestHeaders(request);
  let headerToken: string | null = null;
  try {
    headerToken = headers.get('x-rate-revalidate-token');
  } catch {
    headerToken = null;
  }
  if (typeof headerToken === 'string' && headerToken.trim()) {
    const trimmed = headerToken.trim();
    return isValidTokenFormat(trimmed) ? trimmed : null;
  }
  let authHeader: string | null = null;
  try {
    authHeader = headers.get('authorization');
  } catch {
    authHeader = null;
  }
  if (typeof authHeader === 'string' && BEARER_PREFIX_RE.test(authHeader)) {
    const trimmed = authHeader.replace(BEARER_PREFIX_RE, '').trim();
    return isValidTokenFormat(trimmed) ? trimmed : null;
  }
  return null;
}

/**
 * The largest revalidation body read (DOS/Rate#1404). A batch filled to every
 * schema limit is about 16 KB of ASCII, and about 34 KB when a client escapes
 * non-ASCII paths as \u escapes, so the shared 32 KB write cap is too small.
 */
const REVALIDATE_MAX_BODY_BYTES = 65_536;

function scheduleIndexNowPush(urls: readonly string[]): {
  readonly scheduled: boolean;
  readonly count: number;
} {
  if (urls.length === 0 || !getConfiguredIndexNowKey()) {
    return { scheduled: false, count: 0 };
  }

  const stampedAtMs = Date.now();
  const dueUrls = selectIndexNowUrlsWithCooldown(urls, { nowMs: stampedAtMs });
  if (dueUrls.length === 0) {
    return { scheduled: false, count: 0 };
  }

  const runPush = () =>
    submitIndexNowUrls(dueUrls)
      .then((res) => {
        if (!res.ok) {
          releaseIndexNowCooldownUrls(dueUrls, stampedAtMs);
          log.warn('IndexNow push failed (non-blocking)', {
            reason: res.reason,
            status: res.status,
          });
        } else if (res.skipped) {
          releaseIndexNowCooldownUrls(dueUrls, stampedAtMs);
        }
      })
      .catch(() => {
        releaseIndexNowCooldownUrls(dueUrls, stampedAtMs);
        // Fail-open: never surface IndexNow errors to revalidation callers.
      });

  try {
    after(runPush);
  } catch {
    // Outside Next.js requestAsyncStorage (e.g., standalone unit tests):
    // fire-and-forget without blocking the revalidation response.
    void runPush();
  }

  return { scheduled: true, count: dueUrls.length };
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: REVALIDATE_CORS_HEADERS,
  });
}

export async function POST(request: NextRequest) {
  try {
    // Its own secret only: falling back to another job's secret (e.g.
    // CRON_SECRET) would let whoever holds that one purge the cache.
    const expectedSecret = process.env.RATE_REVALIDATE_SECRET;
    if (!expectedSecret?.trim()) {
      // Fail closed, but say so: a 401 here reads as "caller has the wrong
      // token" and hides that the deployment has no secret at all.
      log.error('RATE_REVALIDATE_SECRET is not set; revalidation is disabled');
      return jsonApiError(
        503,
        'Revalidation is not configured',
        undefined,
        REVALIDATE_CORS_HEADERS
      );
    }
    const providedToken = extractProvidedToken(request);

    if (!verifyRevalidateSecret(providedToken, expectedSecret)) {
      return jsonApiError(
        401,
        'Unauthorized revalidation token',
        undefined,
        REVALIDATE_CORS_HEADERS
      );
    }

    // Capped like every other JSON write, even behind the secret
    // (DOS/Rate#1404), with room for the largest batch the schema allows.
    const bodyRead = await readBoundedJsonBody(
      request,
      REVALIDATE_MAX_BODY_BYTES
    );
    if (bodyRead.tooLarge) {
      return payloadTooLargeResponse(REVALIDATE_CORS_HEADERS);
    }
    const rawBody: unknown = bodyRead.value;
    if (rawBody === null) {
      return jsonApiError(
        400,
        'Invalid JSON request body',
        undefined,
        REVALIDATE_CORS_HEADERS
      );
    }

    const sanitizedBody = sanitizeJsonValue(rawBody);
    const parsed = RevalidateRequestSchema.safeParse(sanitizedBody);
    if (!parsed.success) {
      return jsonApiError(
        400,
        'Invalid revalidation payload: check tags, slugs, categories, merchants, or paths',
        undefined,
        REVALIDATE_CORS_HEADERS
      );
    }

    const targets = resolveRevalidationTargets(parsed.data);
    const revalidatedTags = denseArrayItems<string>(targets.tags, 200);
    const revalidatedPaths = denseArrayItems<string>(targets.paths, 200);

    if (revalidatedTags.length === 0 && revalidatedPaths.length === 0) {
      return jsonApiError(
        400,
        'At least one tag, slug, category, merchant, or path is required',
        undefined,
        REVALIDATE_CORS_HEADERS
      );
    }

    for (let i = 0; i < revalidatedTags.length; i += 1) {
      const tag = revalidatedTags[i];
      if (typeof tag !== 'string' || !tag) continue;
      try {
        revalidateTag(tag, 'max');
      } catch {
        // Outside Next.js static generation runtime (e.g., standalone unit test runner)
      }
    }

    // Public URLs carry no locale prefix, but pages are cached under the
    // rewritten /<locale>/... path, so each locale's entry is revalidated too
    // (DOS/Rate#491).
    const locales = denseArrayItems<string>(routing.locales, 16);
    for (let i = 0; i < revalidatedPaths.length; i += 1) {
      const p = revalidatedPaths[i];
      if (typeof p !== 'string' || !p) continue;
      const targetsForPath: string[] = [];
      appendItem(targetsForPath, p);
      for (let j = 0; j < locales.length; j += 1) {
        const locale = locales[j];
        if (typeof locale === 'string' && locale) {
          appendItem(targetsForPath, `/${locale}${p === '/' ? '' : p}`);
        }
      }
      for (let j = 0; j < targetsForPath.length; j += 1) {
        const target = targetsForPath[j];
        if (!target) continue;
        try {
          revalidatePath(target);
        } catch {
          // Outside Next.js static generation runtime (e.g., standalone unit test runner)
        }
      }
    }

    const indexNowUrls = buildIndexNowUrlsFromRevalidation({
      paths: revalidatedPaths,
      categories: parsed.data.categories,
      tags: revalidatedTags,
    });
    const indexNow = scheduleIndexNowPush(indexNowUrls);

    return NextResponse.json(
      {
        ok: true,
        data: {
          revalidated: true,
          tags: revalidatedTags,
          paths: revalidatedPaths,
          indexNow,
          revalidatedAt: new Date().toISOString(),
        },
      },
      {
        status: 200,
        headers: REVALIDATE_CORS_HEADERS,
      }
    );
  } catch (err) {
    return jsonApiError(
      500,
      'Failed to revalidate cache',
      safeIsError(err) ? err : undefined,
      REVALIDATE_CORS_HEADERS
    );
  }
}
