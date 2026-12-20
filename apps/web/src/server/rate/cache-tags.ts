import 'server-only';
import { unstable_cache } from 'next/cache';
import { itemSlugFromVariantSlug } from './item-model';

/**
 * Canonical Next.js Data Cache tags for Rate.vn (Audit C3 & Phase 7.3).
 * Enables surgical on-demand invalidation via `POST /api/v1/rate/revalidate`
 * whenever crawler workers or review triggers update master products, offers, or reviews.
 */
export const RATE_CACHE_TAGS = Object.freeze({
  PRODUCTS: 'rate:products',
  CATEGORIES: 'rate:categories',
  OFFERS: 'rate:offers',
  REVIEWS: 'rate:reviews',
  PRICE_HISTORY: 'rate:price-history',
  MERCHANTS: 'rate:merchants',
  BUSINESSES: 'rate:businesses',
  STATS: 'rate:stats',
  DEALS: 'rate:deals',
} as const);

export type RateCanonicalCacheTag =
  (typeof RATE_CACHE_TAGS)[keyof typeof RATE_CACHE_TAGS];

const SAFE_CACHE_TAG_REGEX = /^rate:[a-z0-9:._-]{1,150}$/i;
const SAFE_ENTITY_TOKEN_REGEX = /^[a-z0-9._-]+$/i;
const SAFE_MERCHANT_IDENTIFIER_REGEX = /^[a-z0-9:._-]+$/i;
const UNSAFE_CACHE_PARAM_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
]);
const DEFAULT_RATE_DATA_CACHE_REVALIDATE_SEC = 300;
const MAX_REVALIDATE_SEC = 31_536_000;
const MAX_CACHE_KEY_PARTS = 100;
const MAX_CACHE_KEY_PART_LENGTH = 256;
const MAX_CACHE_TAGS = 100;
const MAX_CACHE_TAG_LENGTH = 200;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeIsInstanceOf<T>(
  value: unknown,
  ctor: abstract new (...args: never[]) => T
): value is T {
  try {
    return value instanceof ctor;
  } catch {
    return false;
  }
}

function safeObjectKeys(target: object): string[] {
  try {
    return Object.keys(target);
  } catch {
    return [];
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function tryReadOwnProp(
  record: Record<string, unknown>,
  key: string
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  if (isUnsafePrototypeKey(key)) return { ok: false };
  try {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      return { ok: false };
    }
    return { ok: true, value: record[key] };
  } catch {
    return { ok: false };
  }
}

function ownProp(record: Record<string, unknown>, key: string): unknown {
  const read = tryReadOwnProp(record, key);
  return read.ok ? read.value : undefined;
}

function hasLoneSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function sanitizeLoneSurrogates(str: string): string {
  if (!hasLoneSurrogate(str)) return str;
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += str.slice(i, i + 2);
        i += 1;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // Drop lone low surrogate.
    } else {
      out += str[i];
    }
  }
  return out;
}

function truncateUtf16Safe(str: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (str.length <= maxUnits) return str;
  let end = maxUnits;
  const lastCode = str.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return str.slice(0, end);
}

function denseArrayElements(value: unknown, maxItems: number): unknown[] {
  if (!safeIsArray(value) || maxItems <= 0) return [];
  const keys = safeObjectKeys(value);
  const out: unknown[] = [];
  for (let i = 0; i < keys.length && out.length < maxItems; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx > 0xffff_fffe) continue;
    try {
      out.push(value[idx]);
    } catch {
      // Skip throwing element getters or revoked proxies.
    }
  }
  return out;
}

function isUnsafePrototypeKey(value: string): boolean {
  return UNSAFE_CACHE_PARAM_KEYS.has(value.toLowerCase());
}

function normalizeCacheTagToken(raw: string, maxLength: number): string {
  if (typeof raw !== 'string') return '';
  const clean = truncateUtf16Safe(
    sanitizeLoneSurrogates(raw.replace(/\p{Cc}+/gu, ''))
      .trim()
      .toLowerCase(),
    maxLength
  );
  if (!clean) return '';
  const segments = clean.split(':');
  if (segments.some((seg) => isUnsafePrototypeKey(seg))) {
    return '';
  }
  return clean;
}

function safeErrorMessage(err: unknown): string {
  if (safeIsInstanceOf(err, Error)) {
    try {
      return typeof err.message === 'string' ? err.message : '';
    } catch {
      return '';
    }
  }
  if (typeof err === 'string') return err;
  if (
    typeof err === 'number' ||
    typeof err === 'boolean' ||
    typeof err === 'bigint'
  ) {
    return String(err);
  }
  return '';
}

export function productCacheTag(slug: string): string {
  return `rate:product:${normalizeCacheTagToken(slug, 120)}`;
}

/**
 * One product's (variant master's) reviews and review summary, so a vote can
 * refresh them without flushing every product's reviews (DOS/Rate#1306).
 */
export function masterReviewsCacheTag(masterId: string): string {
  return `rate:reviews:${normalizeCacheTagToken(masterId, 120)}`;
}

export function categoryCacheTag(categorySlug: string): string {
  return `rate:category:${normalizeCacheTagToken(categorySlug, 60)}`;
}

export function merchantCacheTag(merchantId: string): string {
  return `rate:merchant:${normalizeCacheTagToken(merchantId, 120)}`;
}

export function businessCacheTag(slug: string): string {
  return `rate:business:${normalizeCacheTagToken(slug, 120)}`;
}

export interface RevalidationTargetsInput {
  tags?: readonly string[];
  slugs?: readonly string[];
  categories?: readonly string[];
  merchants?: readonly string[];
  paths?: readonly string[];
}

export function canonicalizeCacheParams(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>()
): string {
  const safeDepth =
    typeof depth === 'number' && Number.isFinite(depth) && depth >= 0
      ? Math.trunc(depth)
      : 0;
  const safeSeen = safeIsInstanceOf(seen, WeakSet)
    ? seen
    : new WeakSet<object>();

  if (value === null || value === undefined) {
    return safeDepth === 0 ? '{}' : 'null';
  }
  if (typeof value === 'string') {
    return JSON.stringify(
      truncateUtf16Safe(
        sanitizeLoneSurrogates(value.replace(/\p{Cc}+/gu, '')),
        500
      )
    );
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'null';
    return JSON.stringify(value === 0 ? 0 : value);
  }
  if (typeof value === 'bigint') {
    return JSON.stringify(value.toString());
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value !== 'object') {
    return 'null';
  }
  try {
    if (safeSeen.has(value)) {
      return '"[Circular]"';
    }
  } catch {
    return safeDepth === 0 ? '{}' : 'null';
  }
  if (safeDepth > 6) {
    return '"[MaxDepth]"';
  }
  try {
    safeSeen.add(value);
  } catch {
    return safeDepth === 0 ? '{}' : 'null';
  }
  try {
    if (safeIsArray(value)) {
      let rawLen = 0;
      try {
        rawLen = value.length;
      } catch {
        rawLen = 0;
      }
      const limit =
        typeof rawLen === 'number' && Number.isFinite(rawLen) && rawLen > 0
          ? Math.min(Math.trunc(rawLen), 100)
          : 0;
      const present = new Map<number, unknown>();
      for (const key of safeObjectKeys(value)) {
        if (!ARRAY_INDEX_RE.test(key)) continue;
        const idx = Number(key);
        if (!Number.isSafeInteger(idx) || idx < 0 || idx >= limit) continue;
        try {
          present.set(idx, value[idx]);
        } catch {
          // Skip throwing element getters or revoked proxies.
        }
      }
      const serializedItems: string[] = [];
      for (let i = 0; i < limit; i += 1) {
        const item = present.has(i) ? present.get(i) : undefined;
        serializedItems.push(
          canonicalizeCacheParams(item, safeDepth + 1, safeSeen)
        );
      }
      return `[${serializedItems.join(',')}]`;
    }
    if (!isPlainRecord(value)) {
      return safeDepth === 0 ? '{}' : 'null';
    }
    const entries: Array<[string, unknown]> = [];
    for (const key of safeObjectKeys(value)) {
      if (key.length > 128 || isUnsafePrototypeKey(key)) {
        continue;
      }
      const read = tryReadOwnProp(value, key);
      if (read.ok && read.value !== undefined) {
        entries.push([sanitizeLoneSurrogates(key), read.value]);
      }
    }
    entries.sort(([keyA], [keyB]) => keyA.localeCompare(keyB));
    const bounded = entries.slice(0, 60);
    return `{${bounded
      .map(
        ([key, val]) =>
          `${JSON.stringify(key)}:${canonicalizeCacheParams(val, safeDepth + 1, safeSeen)}`
      )
      .join(',')}}`;
  } finally {
    try {
      safeSeen.delete(value);
    } catch {
      // Ignore revoked proxy cleanup errors.
    }
  }
}

export function isSafeRevalidationPath(rawPath: string): boolean {
  if (typeof rawPath !== 'string') return false;
  const clean = rawPath.trim();
  if (!clean || clean.length > 200 || hasLoneSurrogate(clean)) return false;
  if (!clean.startsWith('/') || clean.startsWith('//')) return false;
  if (clean.includes('\\') || /\p{Cc}/u.test(clean) || /[\s?#]/.test(clean)) {
    return false;
  }
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(clean)) return false;
  if (/%(?:2e|2f|5c|00)/i.test(clean)) return false;
  const segments = clean.split('/').filter(Boolean);
  if (segments.some((seg) => isUnsafePrototypeKey(seg))) return false;
  return true;
}

export function resolveRevalidationTargets(input: RevalidationTargetsInput): {
  tags: string[];
  paths: string[];
} {
  const safeInput = isPlainRecord(input) ? input : null;
  if (!safeInput) {
    return { tags: [], paths: [] };
  }
  const tagSet = new Set<string>();
  const pathSet = new Set<string>();

  const isSafeColonSegment = (seg: string): boolean =>
    Boolean(seg) &&
    /[a-z0-9]/i.test(seg) &&
    !isUnsafePrototypeKey(seg) &&
    !/^(?:0+|null|undefined|nan|true|false|-+|_+|:+|\.+)$/i.test(seg);

  const rawTags = denseArrayElements(ownProp(safeInput, 'tags'), 50);
  for (const tag of rawTags) {
    if (typeof tag !== 'string') continue;
    const clean = tag.trim().toLowerCase();
    const suffix = clean.startsWith('rate:') ? clean.slice(5) : '';
    const segments = suffix ? suffix.split(':') : [];
    if (
      clean &&
      SAFE_CACHE_TAG_REGEX.test(clean) &&
      segments.length > 0 &&
      segments.every(isSafeColonSegment) &&
      !/(?:^|:)\.\.?$|(?:^|:)[.:]+$/.test(clean)
    ) {
      tagSet.add(clean);
    }
  }
  const rawSlugs = denseArrayElements(ownProp(safeInput, 'slugs'), 50);
  for (const slug of rawSlugs) {
    if (typeof slug !== 'string') continue;
    const clean = slug.trim();
    if (
      !clean ||
      clean.length > 120 ||
      !SAFE_ENTITY_TOKEN_REGEX.test(clean) ||
      !isSafeColonSegment(clean) ||
      clean.startsWith('.') ||
      clean.endsWith('.') ||
      clean.includes('..')
    ) {
      continue;
    }
    const productTag = productCacheTag(clean);
    if (productTag !== 'rate:product:') tagSet.add(productTag);
    // A variant's change also refreshes its Item page
    // (design doc 5.1 "Cache", DOS/Rate#1153).
    const itemSlug = itemSlugFromVariantSlug(clean);
    if (itemSlug !== clean && isSafeColonSegment(itemSlug)) {
      const itemTag = productCacheTag(itemSlug);
      if (itemTag !== 'rate:product:') tagSet.add(itemTag);
    }
    tagSet.add(RATE_CACHE_TAGS.PRODUCTS);
    tagSet.add(RATE_CACHE_TAGS.OFFERS);
    tagSet.add(RATE_CACHE_TAGS.PRICE_HISTORY);
    tagSet.add(RATE_CACHE_TAGS.REVIEWS);
    tagSet.add(RATE_CACHE_TAGS.DEALS);
    tagSet.add(RATE_CACHE_TAGS.STATS);
  }
  const rawCategories = denseArrayElements(
    ownProp(safeInput, 'categories'),
    20
  );
  for (const cat of rawCategories) {
    if (typeof cat !== 'string') continue;
    const clean = cat.trim();
    if (
      !clean ||
      clean.length > 60 ||
      !SAFE_ENTITY_TOKEN_REGEX.test(clean) ||
      !isSafeColonSegment(clean) ||
      clean.startsWith('.') ||
      clean.endsWith('.') ||
      clean.includes('..')
    ) {
      continue;
    }
    const catTag = categoryCacheTag(clean);
    if (catTag !== 'rate:category:') tagSet.add(catTag);
    tagSet.add(RATE_CACHE_TAGS.CATEGORIES);
    tagSet.add(RATE_CACHE_TAGS.PRODUCTS);
    tagSet.add(RATE_CACHE_TAGS.DEALS);
    tagSet.add(RATE_CACHE_TAGS.STATS);
  }
  const rawMerchants = denseArrayElements(ownProp(safeInput, 'merchants'), 50);
  for (const merchantId of rawMerchants) {
    if (typeof merchantId !== 'string') continue;
    const clean = merchantId.trim();
    const segments = clean ? clean.split(':') : [];
    if (
      !clean ||
      clean.length > 120 ||
      !SAFE_MERCHANT_IDENTIFIER_REGEX.test(clean) ||
      segments.length === 0 ||
      !segments.every(isSafeColonSegment) ||
      clean.startsWith('.') ||
      clean.endsWith('.') ||
      clean.startsWith(':') ||
      clean.endsWith(':') ||
      clean.includes('..')
    ) {
      continue;
    }
    const merchTag = merchantCacheTag(clean);
    if (merchTag !== 'rate:merchant:') tagSet.add(merchTag);
    tagSet.add(RATE_CACHE_TAGS.MERCHANTS);
    tagSet.add(RATE_CACHE_TAGS.OFFERS);
    tagSet.add(RATE_CACHE_TAGS.PRICE_HISTORY);
    tagSet.add(RATE_CACHE_TAGS.DEALS);
    tagSet.add(RATE_CACHE_TAGS.STATS);
  }
  const rawPaths = denseArrayElements(ownProp(safeInput, 'paths'), 50);
  for (const p of rawPaths) {
    if (typeof p !== 'string') continue;
    const clean = p.trim();
    if (isSafeRevalidationPath(clean)) {
      pathSet.add(clean);
    }
  }

  return {
    tags: [...tagSet],
    paths: [...pathSet],
  };
}

export interface RateDataCacheOptions {
  readonly revalidate: number;
  readonly tags: readonly string[];
}

/**
 * Cross-request Next.js Data Cache wrapper (`unstable_cache`) with graceful fallback
 * when invoked outside the Next.js incrementalCache runtime (e.g., standalone `tsx` tests).
 */
export function withRateDataCache<TArgs extends unknown[], TResult>(
  fn: (...args: TArgs) => Promise<TResult>,
  keyParts: readonly string[],
  options: RateDataCacheOptions
): (...args: TArgs) => Promise<TResult> {
  if (typeof fn !== 'function') {
    throw new TypeError('withRateDataCache requires a function');
  }

  const safeKeyParts: string[] = [];
  for (const part of denseArrayElements(keyParts, MAX_CACHE_KEY_PARTS)) {
    if (typeof part !== 'string') continue;
    const clean = truncateUtf16Safe(
      sanitizeLoneSurrogates(part.replace(/\p{Cc}+/gu, '')),
      MAX_CACHE_KEY_PART_LENGTH
    );
    if (isUnsafePrototypeKey(clean.trim())) continue;
    safeKeyParts.push(clean);
  }

  const safeOptions = isPlainRecord(options) ? options : null;
  const rawRevalidate = safeOptions
    ? ownProp(safeOptions, 'revalidate')
    : undefined;
  const revalidate =
    typeof rawRevalidate === 'number' &&
    Number.isFinite(rawRevalidate) &&
    rawRevalidate > 0 &&
    rawRevalidate <= MAX_REVALIDATE_SEC
      ? rawRevalidate
      : DEFAULT_RATE_DATA_CACHE_REVALIDATE_SEC;

  const rawTags = safeOptions ? ownProp(safeOptions, 'tags') : undefined;
  const safeTags: string[] = [];
  for (const tag of denseArrayElements(rawTags, MAX_CACHE_TAGS)) {
    if (typeof tag !== 'string' || hasLoneSurrogate(tag)) continue;
    const clean = truncateUtf16Safe(
      tag.replace(/\p{Cc}+/gu, '').trim(),
      MAX_CACHE_TAG_LENGTH
    );
    if (!clean || clean.split(':').some((seg) => isUnsafePrototypeKey(seg))) {
      continue;
    }
    safeTags.push(clean);
  }

  const cachedFn = unstable_cache(fn, safeKeyParts, {
    revalidate,
    tags: safeTags,
  });

  return async (...args: TArgs): Promise<TResult> => {
    try {
      return await cachedFn(...args);
    } catch (err) {
      const msg = safeErrorMessage(err);
      if (
        msg.includes('incrementalCache') ||
        msg.includes('Invariant: incrementalCache missing') ||
        msg.includes('static generation store')
      ) {
        return fn(...args);
      }
      throw err;
    }
  };
}
