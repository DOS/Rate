import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import { isCanonicalCategorySlug } from '@/lib/rate-domain-core';

export const INDEXNOW_ENDPOINT = 'https://api.indexnow.org/indexnow';
export const INDEXNOW_HOST = 'rate.vn';
export const INDEXNOW_KEY_LOCATION = 'https://rate.vn/indexnow-key.txt';
export const INDEXNOW_MAX_URLS_PER_BATCH = 100;
export const INDEXNOW_TIMEOUT_MS = 3_000;
export const INDEXNOW_REVALIDATE_COOLDOWN_MS = 15 * 60_000;

const MAX_RECENT_URL_ENTRIES = 2_000;
const recentSubmittedUrlTimestamps = new Map<string, number>();

const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 10_000;
const MAX_URL_LENGTH = 2_048;
const INDEXNOW_KEY_RE = /^[a-zA-Z0-9-]{8,128}$/;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const WHITESPACE_RE = /\s/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c|00)/i;
const LOCALE_PREFIX_RE = /^\/(?:vi|en|cs)(?:\/|$)/i;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;

const UNSAFE_SEGMENTS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const PRIVATE_PATH_PREFIXES: readonly string[] = [
  '/admin',
  '/api',
  '/email',
  '/auth',
  '/account',
  '/profile',
  '/business',
  '/watchlist',
  '/monitoring',
  '/_next',
  '/_vercel',
  '/.well-known',
  '/indexnow-key.txt',
  '/embed',
  '/login',
  '/signup',
  '/reset-password',
];

export type IndexNowSubmissionResult =
  | {
      readonly ok: true;
      readonly skipped: false;
      readonly status: number;
      readonly submittedCount: number;
    }
  | {
      readonly ok: true;
      readonly skipped: true;
      readonly reason: 'missing_key' | 'invalid_key' | 'no_valid_urls';
      readonly submittedCount: 0;
    }
  | {
      readonly ok: false;
      readonly skipped: false;
      readonly reason: 'http_error' | 'network_error';
      readonly status?: number;
      readonly submittedCount: 0;
    };

export interface SubmitIndexNowOptions {
  readonly apiKey?: string;
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
  readonly maxUrls?: number;
  readonly keyLocation?: string;
}

export interface RevalidationIndexNowInput {
  readonly paths?: readonly string[];
  readonly categories?: readonly string[];
  readonly tags?: readonly string[];
}

export function isValidIndexNowKey(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  if (
    CONTROL_CHAR_RE.test(raw) ||
    WHITESPACE_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  return INDEXNOW_KEY_RE.test(raw);
}

export function getConfiguredIndexNowKey(
  env?: Readonly<Record<string, string | undefined>>
): string | null {
  let raw: unknown;
  if (env !== undefined) {
    if (
      typeof env !== 'object' ||
      env === null ||
      !Object.prototype.hasOwnProperty.call(env, 'INDEXNOW_KEY')
    ) {
      return null;
    }
    raw = env.INDEXNOW_KEY;
  } else {
    raw = process.env.INDEXNOW_KEY;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return isValidIndexNowKey(trimmed) ? trimmed : null;
}

function isPrivateOrNonIndexablePath(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  if (LOCALE_PREFIX_RE.test(lower)) {
    return true;
  }
  for (let i = 0; i < PRIVATE_PATH_PREFIXES.length; i += 1) {
    const prefix = PRIVATE_PATH_PREFIXES[i]!;
    if (lower === prefix || lower.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * Validates and normalizes a single candidate URL or relative path into a
 * canonical public `https://rate.vn/...` URL eligible for IndexNow submission.
 */
export function sanitizeIndexNowUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (
    raw.length === 0 ||
    raw.length > MAX_URL_LENGTH ||
    CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return null;
  }
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_URL_LENGTH ||
    WHITESPACE_RE.test(trimmed) ||
    trimmed.includes('\\') ||
    ENCODED_TRAVERSAL_RE.test(trimmed)
  ) {
    return null;
  }

  let parsed: URL;
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) return null;
    if (trimmed.includes('?') || trimmed.includes('#')) return null;
    if (/(?:^|\/)\.\.?(?:\/|$)/.test(trimmed)) return null;
    try {
      parsed = new URL(trimmed, `https://${INDEXNOW_HOST}`);
    } catch {
      return null;
    }
  } else {
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'https:') return null;
    if (parsed.hostname.toLowerCase() !== INDEXNOW_HOST) return null;
    if (parsed.username !== '' || parsed.password !== '') return null;
    if (parsed.port !== '') return null;
    if (parsed.search !== '' || parsed.hash !== '') return null;
    if (/(?:^|\/)\.\.?(?:\/|$)/.test(trimmed)) return null;
  }

  const rawPathname = parsed.pathname;
  if (!rawPathname.startsWith('/') || rawPathname.includes('//')) {
    return null;
  }

  const normalizedPathname =
    rawPathname.length > 1 && rawPathname.endsWith('/')
      ? rawPathname.slice(0, -1)
      : rawPathname;

  const segments = normalizedPathname.split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg === '.' || seg === '..' || UNSAFE_SEGMENTS.has(seg.toLowerCase())) {
      return null;
    }
  }

  if (isPrivateOrNonIndexablePath(normalizedPathname)) {
    return null;
  }

  return `https://${INDEXNOW_HOST}${normalizedPathname}`;
}

function readDenseItems(input: unknown, maxScan: number): unknown[] {
  if (!Array.isArray(input) || maxScan <= 0) return [];
  const len = input.length;
  if (!Number.isSafeInteger(len) || len <= 0) return [];
  let keys: string[];
  try {
    keys = Object.getOwnPropertyNames(input);
  } catch {
    return [];
  }
  const indices: number[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (typeof key === 'string' && ARRAY_INDEX_RE.test(key)) {
      const idx = Number.parseInt(key, 10);
      if (Number.isSafeInteger(idx) && idx >= 0 && idx < len) {
        indices.push(idx);
      }
    }
  }
  indices.sort((a, b) => a - b);
  const out: unknown[] = [];
  const limit = Math.min(indices.length, maxScan);
  for (let i = 0; i < limit; i += 1) {
    const idx = indices[i]!;
    try {
      out.push(input[idx]);
    } catch {
      // Skip throwing getters.
    }
  }
  return out;
}

export function sanitizeIndexNowUrls(
  rawUrls: readonly unknown[],
  options?: { readonly maxUrls?: number }
): string[] {
  const requestedMax = options?.maxUrls;
  const maxUrls =
    typeof requestedMax === 'number' &&
    Number.isFinite(requestedMax) &&
    requestedMax >= 1
      ? Math.min(Math.trunc(requestedMax), INDEXNOW_MAX_URLS_PER_BATCH)
      : INDEXNOW_MAX_URLS_PER_BATCH;

  const items = readDenseItems(rawUrls, maxUrls * 4);
  const seen = new Set<string>();
  const out: string[] = [];

  for (let i = 0; i < items.length && out.length < maxUrls; i += 1) {
    const clean = sanitizeIndexNowUrl(items[i]);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }

  return out;
}

/**
 * Derives canonical public URLs to push to IndexNow from a successful
 * `POST /api/v1/rate/revalidate` payload.
 */
export function buildIndexNowUrlsFromRevalidation(
  input: RevalidationIndexNowInput
): string[] {
  if (!input || typeof input !== 'object') return [];
  const candidates: string[] = [];

  for (const pathItem of readDenseItems(input.paths, 100)) {
    if (typeof pathItem === 'string') {
      candidates.push(pathItem);
    }
  }

  for (const rawCat of readDenseItems(input.categories, 50)) {
    if (typeof rawCat !== 'string') continue;
    const cleanCat = rawCat.trim().toLowerCase();
    if (cleanCat && isCanonicalCategorySlug(cleanCat)) {
      candidates.push(`/${cleanCat}`);
    }
  }

  for (const rawTag of readDenseItems(input.tags, 100)) {
    if (typeof rawTag !== 'string') continue;
    const cleanTag = rawTag.trim().toLowerCase();
    if (cleanTag === 'rate:deals') {
      candidates.push('/deals');
    } else if (cleanTag === 'rate:businesses') {
      candidates.push('/businesses');
    }
  }

  return sanitizeIndexNowUrls(candidates);
}

function resolveKeyLocation(rawKeyLocation: unknown): string {
  if (typeof rawKeyLocation !== 'string' || !rawKeyLocation.trim()) {
    return INDEXNOW_KEY_LOCATION;
  }
  const trimmed = rawKeyLocation.trim();
  if (
    trimmed.length > MAX_URL_LENGTH ||
    CONTROL_CHAR_RE.test(trimmed) ||
    WHITESPACE_RE.test(trimmed) ||
    HAS_LONE_SURROGATE_RE.test(trimmed)
  ) {
    return INDEXNOW_KEY_LOCATION;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === 'https:' &&
      parsed.hostname.toLowerCase() === INDEXNOW_HOST &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.port === '' &&
      parsed.search === '' &&
      parsed.hash === ''
    ) {
      return parsed.toString();
    }
  } catch {
    // Fall back to canonical keyLocation.
  }
  return INDEXNOW_KEY_LOCATION;
}

/**
 * Submits canonical public Rate.vn URLs to the IndexNow API.
 * Strictly gated by `INDEXNOW_KEY`, bounded by a 3s timeout, and completely
 * fail-open so revalidation never fails when IndexNow is unset or unreachable.
 */
export async function submitIndexNowUrls(
  urls: readonly string[],
  options?: SubmitIndexNowOptions
): Promise<IndexNowSubmissionResult> {
  const hasExplicitKey =
    options !== undefined &&
    typeof options === 'object' &&
    options !== null &&
    Object.prototype.hasOwnProperty.call(options, 'apiKey');
  const rawKey = hasExplicitKey ? options.apiKey : process.env.INDEXNOW_KEY;

  if (typeof rawKey !== 'string' || !rawKey.trim()) {
    return {
      ok: true,
      skipped: true,
      reason: 'missing_key',
      submittedCount: 0,
    };
  }

  const key = rawKey.trim();
  if (!isValidIndexNowKey(key)) {
    return {
      ok: true,
      skipped: true,
      reason: 'invalid_key',
      submittedCount: 0,
    };
  }

  const urlList = sanitizeIndexNowUrls(urls, { maxUrls: options?.maxUrls });
  if (urlList.length === 0) {
    return {
      ok: true,
      skipped: true,
      reason: 'no_valid_urls',
      submittedCount: 0,
    };
  }

  const rawTimeout = options?.timeoutMs;
  const timeoutMs =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)
      ? Math.max(
          MIN_TIMEOUT_MS,
          Math.min(Math.trunc(rawTimeout), MAX_TIMEOUT_MS)
        )
      : INDEXNOW_TIMEOUT_MS;
  const keyLocation = resolveKeyLocation(options?.keyLocation);
  const fetchImpl = options?.fetchFn ?? fetch;

  try {
    const response = await fetchImpl(INDEXNOW_ENDPOINT, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        host: INDEXNOW_HOST,
        key,
        keyLocation,
        urlList,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    await cancelUnreadResponseBody(response);

    if (response.status === 200 || response.status === 202) {
      return {
        ok: true,
        skipped: false,
        status: response.status,
        submittedCount: urlList.length,
      };
    }

    return {
      ok: false,
      skipped: false,
      reason: 'http_error',
      status: response.status,
      submittedCount: 0,
    };
  } catch {
    return {
      ok: false,
      skipped: false,
      reason: 'network_error',
      submittedCount: 0,
    };
  }
}

export function resetIndexNowCooldownForTests(): void {
  recentSubmittedUrlTimestamps.clear();
}

/**
 * Releases reserved cooldown timestamps for URLs whose IndexNow submission
 * failed or was skipped so the next revalidation can retry without waiting
 * out the 15-minute cooldown window (DOS/Rate#4514).
 *
 * When `expectedTimestampMs` is provided, only entries still matching that
 * exact reservation timestamp are removed so a slow failing push cannot
 * clear a newer in-flight or successful submission's cooldown.
 */
export function releaseIndexNowCooldownUrls(
  urls: readonly string[],
  expectedTimestampMs?: number
): void {
  const cleanUrls = sanitizeIndexNowUrls(urls);
  const hasExpected =
    typeof expectedTimestampMs === 'number' &&
    Number.isFinite(expectedTimestampMs);
  for (let i = 0; i < cleanUrls.length; i += 1) {
    const url = cleanUrls[i]!;
    if (!hasExpected) {
      recentSubmittedUrlTimestamps.delete(url);
      continue;
    }
    if (recentSubmittedUrlTimestamps.get(url) === expectedTimestampMs) {
      recentSubmittedUrlTimestamps.delete(url);
    }
  }
}

/**
 * Filters out URLs already pushed within `cooldownMs` (default 15m) using a
 * bounded in-memory LRU map, preventing high-frequency crawler revalidations
 * from spamming IndexNow and triggering HTTP 429 throttling.
 */
export function selectIndexNowUrlsWithCooldown(
  urls: readonly string[],
  options?: {
    readonly cooldownMs?: number;
    readonly nowMs?: number;
  }
): string[] {
  const cleanUrls = sanitizeIndexNowUrls(urls);
  if (cleanUrls.length === 0) return [];
  const rawCooldown = options?.cooldownMs;
  const cooldownMs =
    typeof rawCooldown === 'number' &&
    Number.isFinite(rawCooldown) &&
    rawCooldown >= 0
      ? rawCooldown
      : INDEXNOW_REVALIDATE_COOLDOWN_MS;
  const nowMs =
    typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();

  const due: string[] = [];
  for (let i = 0; i < cleanUrls.length; i += 1) {
    const url = cleanUrls[i]!;
    const lastSentAt = recentSubmittedUrlTimestamps.get(url);
    if (lastSentAt !== undefined && nowMs - lastSentAt < cooldownMs) {
      continue;
    }
    due.push(url);
  }

  for (let i = 0; i < due.length; i += 1) {
    const url = due[i]!;
    if (recentSubmittedUrlTimestamps.has(url)) {
      recentSubmittedUrlTimestamps.delete(url);
    }
    recentSubmittedUrlTimestamps.set(url, nowMs);
  }

  while (recentSubmittedUrlTimestamps.size > MAX_RECENT_URL_ENTRIES) {
    const oldestKey = recentSubmittedUrlTimestamps.keys().next().value;
    if (oldestKey === undefined) break;
    recentSubmittedUrlTimestamps.delete(oldestKey);
  }

  return due;
}

export const notifyIndexNow = submitIndexNowUrls;
