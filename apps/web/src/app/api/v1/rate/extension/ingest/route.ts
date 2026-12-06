import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import {
  ingestExtensionCrowdSignal,
  type SupportedEcommercePlatform,
} from '@/server/rate';
import {
  BoundedSlidingWindowRateLimiter,
  extractClientRateLimitKey,
  isSafeCrowdIngestHttpUrl,
  jsonApiError,
  payloadTooLargeResponse,
  readBoundedJsonBody,
  rateLimitExceededResponse,
} from '@/server/rate/api-handler';
import { parseEcommerceUrlOrQuery } from '@/lib/rate-api';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, X-Rate-Extension-Version',
  'Cache-Control': 'no-store',
};

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const MAX_BODY_DEPTH = 8;
const MAX_BODY_KEYS = 200;
const MAX_BODY_ARRAY_ITEMS = 500;

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function normalizeOptionalNumber(
  value: number | null | undefined
): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return normalizeZero(value);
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

function safeGetOwn(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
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

function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_BODY_DEPTH) return undefined;
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeLoneSurrogates(value);
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : value;
  }
  if (typeof value === 'boolean') return value;

  if (safeIsArray(value)) {
    const len = safeArrayLength(value);
    const out: unknown[] = [];
    if (len === 0) return out;
    let ownKeys: string[];
    try {
      ownKeys = Object.getOwnPropertyNames(value);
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
    const limit = Math.min(indices.length, MAX_BODY_ARRAY_ITEMS);
    for (let i = 0; i < limit; i += 1) {
      const idx = indices[i];
      if (idx === undefined) continue;
      let entry: unknown;
      try {
        entry = value[idx];
      } catch {
        continue;
      }
      appendItem(out, sanitizeJsonValue(entry, depth + 1));
    }
    return out;
  }

  if (isPlainRecord(value)) {
    const keys = safeOwnRecordKeys(value);
    const out = Object.create(null) as Record<string, unknown>;
    const limit = Math.min(keys.length, MAX_BODY_KEYS);
    for (let i = 0; i < limit; i += 1) {
      const key = keys[i];
      if (key === undefined) continue;
      const cleanKey = sanitizeLoneSurrogates(key);
      if (UNSAFE_KEYS.has(cleanKey)) continue;
      let prop: unknown;
      try {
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

function safeExtractClientIp(request: NextRequest): string {
  let headers: Headers;
  try {
    headers = request.headers;
  } catch {
    throw new Error('Invalid request headers');
  }
  const rawKey = extractClientRateLimitKey(headers);
  return typeof rawKey === 'string'
    ? sanitizeLoneSurrogates(rawKey)
    : 'unknown';
}

function toSafeError(error: unknown): unknown {
  if (safeIsError(error)) return error;
  if (typeof error === 'string') return sanitizeLoneSurrogates(error);
  return new Error('Unexpected extension ingest error');
}

// platform and externalItemId are optional for callers that only have the
// product URL (the contact-page form, DOS/Rate#615); they are derived from it.
const CrowdIngestSchema = z.object({
  platform: z
    .enum([
      'shopee',
      'lazada',
      'tiki',
      'tiktok',
      'cellphones',
      'tgdd',
      'fptshop',
      'hoangha',
      'didongviet',
      'phongvu',
      'dienmayxanh',
      'topzone',
      'gearvn',
      'nguyenkim',
      'shopdunk',
      'hacom',
      'clickbuy',
      'viettelstore',
      'pico',
      'mediamart',
      'memoryzone',
      'anphatpc',
    ])
    .optional(),
  externalItemId: z.string().trim().min(1).max(128).optional(),
  externalShopId: z.string().trim().max(120).nullish(),
  url: z
    .string()
    .trim()
    .url()
    .max(1024)
    .refine(
      (u) => isSafeCrowdIngestHttpUrl(u),
      'Product URL must use http:// or https:// without embedded credentials'
    ),
  title: z.string().trim().min(3).max(320),
  selectedVariant: z.string().trim().max(160).nullish(),
  price: z.number().int().positive().max(500_000_000),
  originalPrice: z.number().int().positive().max(500_000_000).nullish(),
  ratingStar: z.number().min(0).max(5).nullish(),
  ratingCount: z.number().int().min(0).max(10_000_000).nullish(),
  userConsentOptIn: z.boolean(),
});

// Per-IP sliding window, kept in this serverless instance's memory: each
// warm instance has its own buckets, so it is a best-effort brake, not a
// global per-IP limit. The global bound is the enqueue_crowd_verify_signal
// RPC cap of 120 crowd jobs per minute in total (DOS/Rate#1234).
const ingestRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: 15,
  maxBuckets: 2_000,
});

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: CORS_HEADERS,
  });
}

/**
 * POST /api/v1/rate/extension/ingest
 * Zero-Trust Crowdsourced Signal Quarantine Endpoint (Two-Speed Hybrid Architecture v2).
 * Enforces:
 * - Explicit Opt-In Consent check (`userConsentOptIn === true`)
 * - Zod schema validation, a best-effort per-instance IP rate limit and the
 *   DB-side global cap (120 crowd jobs per minute in total)
 * - Accessory / Junk Gatekeeper
 * - Platform Capability Matrix check (only queues platforms with active verification workers)
 * - 100% Quarantine: Enqueues into `rate.crawl_jobs` via narrow `enqueue_crowd_verify_signal` RPC without `service_role`; NEVER mutates canonical prices directly.
 */
export async function POST(request: NextRequest) {
  try {
    const clientIp = safeExtractClientIp(request);

    if (!ingestRateLimiter.allow(clientIp)) {
      // The same 429 as /lookup and /inspect (DOS/Rate#1377).
      return rateLimitExceededResponse(
        'Rate limit exceeded. Too many crowd signals from this address; try again in a minute.',
        CORS_HEADERS
      );
    }

    const bodyRead = await readBoundedJsonBody(request);
    if (isPlainRecord(bodyRead) && safeGetOwn(bodyRead, 'tooLarge') === true) {
      return payloadTooLargeResponse(CORS_HEADERS);
    }
    const rawBody = isPlainRecord(bodyRead)
      ? safeGetOwn(bodyRead, 'value')
      : undefined;
    const body: unknown = sanitizeJsonValue(rawBody);
    const parsed = CrowdIngestSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Invalid crowd signal payload.',
          details: parsed.error.flatten(),
        },
        { status: 400, headers: CORS_HEADERS }
      );
    }

    const payload = parsed.data;
    let platform = payload.platform;
    let externalItemId = payload.externalItemId
      ? sanitizeLoneSurrogates(payload.externalItemId)
      : undefined;
    let externalShopId =
      typeof payload.externalShopId === 'string'
        ? sanitizeLoneSurrogates(payload.externalShopId)
        : null;
    const cleanUrl = sanitizeLoneSurrogates(payload.url);
    const cleanTitle = sanitizeLoneSurrogates(payload.title);
    const cleanVariant =
      typeof payload.selectedVariant === 'string'
        ? sanitizeLoneSurrogates(payload.selectedVariant)
        : null;

    if (!platform || !externalItemId) {
      const fromUrl = parseEcommerceUrlOrQuery(cleanUrl);
      const fromUrlRecord = isPlainRecord(fromUrl) ? fromUrl : null;
      const derivedPlatform = fromUrlRecord
        ? safeGetOwn(fromUrlRecord, 'platform')
        : undefined;
      const derivedItemId = fromUrlRecord
        ? safeGetOwn(fromUrlRecord, 'platformItemId')
        : undefined;
      const derivedShopId = fromUrlRecord
        ? safeGetOwn(fromUrlRecord, 'platformShopId')
        : undefined;
      if (
        typeof derivedPlatform !== 'string' ||
        !derivedPlatform ||
        derivedPlatform === 'rate' ||
        typeof derivedItemId !== 'string' ||
        !derivedItemId ||
        (platform && platform !== derivedPlatform)
      ) {
        return NextResponse.json(
          {
            ok: true,
            data: {
              accepted: false,
              quarantinedForWorker: false,
              jobState: 'rejected_invalid_url',
              jobId: null,
              reason: 'URL sản phẩm không hợp lệ.',
            },
          },
          { status: 200, headers: CORS_HEADERS }
        );
      }
      platform = derivedPlatform as SupportedEcommercePlatform;
      externalItemId = externalItemId ?? sanitizeLoneSurrogates(derivedItemId);
      externalShopId =
        externalShopId ??
        (typeof derivedShopId === 'string'
          ? sanitizeLoneSurrogates(derivedShopId)
          : null);
    }

    const result = await ingestExtensionCrowdSignal({
      platform: platform as SupportedEcommercePlatform,
      externalItemId,
      externalShopId,
      url: cleanUrl,
      title: cleanTitle,
      selectedVariant: cleanVariant,
      price: normalizeZero(payload.price),
      originalPrice: normalizeOptionalNumber(payload.originalPrice),
      ratingStar: normalizeOptionalNumber(payload.ratingStar),
      ratingCount: normalizeOptionalNumber(payload.ratingCount),
      userConsentOptIn: payload.userConsentOptIn,
    });

    return NextResponse.json(
      {
        ok: true,
        data: result,
      },
      { status: 200, headers: CORS_HEADERS }
    );
  } catch (error) {
    return jsonApiError(
      500,
      'Failed to process extension crowd signal.',
      toSafeError(error),
      CORS_HEADERS
    );
  }
}
