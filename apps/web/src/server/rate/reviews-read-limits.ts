import 'server-only';
import { createHash } from 'node:crypto';
import {
  BoundedSlidingWindowRateLimiter,
  extractClientRateLimitKey,
} from './api-handler';
import { safeIsArray } from '@/lib/client-guards';

/**
 * Limits for `GET /api/v1/rate/reviews` (DOS/Rate#1961).
 *
 * First pages are served from the Next.js Data Cache and the CDN, so the
 * general 60/min per client only guards the cheap path. A request with
 * `?cursor=` skips the Data Cache (its key space would be unbounded), so it
 * reaches the database every time and gets its own, stricter limits.
 *
 * All three limiters are per server instance: Rate has no shared store yet
 * (a durable one needs JOY's choice of DB function or KV, see #1247). Until
 * then the global cursor ceiling bounds what one instance can be driven to
 * do, whatever keys a caller rotates through.
 */
export const REVIEWS_GET_LIMIT_PER_MINUTE = 60;
export const REVIEWS_CURSOR_LIMIT_PER_MINUTE = 20;
export const REVIEWS_CURSOR_GLOBAL_LIMIT_PER_MINUTE = 300;
const MAX_HEADER_FINGERPRINT_LEN = 1024;
const MAX_CLIENT_KEY_LEN = 256;
const MAX_PROTO_DEPTH = 32;
const MAX_CONFIGURED_LIMIT = 100_000;
const UNSIGNED_INT_RE = /^\d{1,9}$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function stripLoneSurrogates(value: string): string {
  return HAS_LONE_SURROGATE_RE.test(value)
    ? value.replace(LONE_SURROGATE_GLOBAL_RE, '')
    : value;
}

/**
 * Normalizes a positive integer rate limit bound, rejecting NaN, Infinity,
 * -Infinity, -0, negative/zero values, non-numeric strings, revoked Proxies,
 * and throwing values.
 */
export function normalizePositiveLimit(
  value: unknown,
  fallback: number,
  max = MAX_CONFIGURED_LIMIT
): number {
  const safeMax =
    typeof max === 'number' && Number.isFinite(max) && max >= 1
      ? Math.floor(max)
      : MAX_CONFIGURED_LIMIT;
  const safeFallback =
    typeof fallback === 'number' && Number.isFinite(fallback) && fallback >= 1
      ? Math.min(Math.floor(fallback), safeMax)
      : 1;

  let parsed: number | null = null;
  if (typeof value === 'number') {
    if (Number.isFinite(value) && value >= 1) {
      parsed = Math.floor(value);
    }
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (UNSIGNED_INT_RE.test(trimmed)) {
      const n = Number.parseInt(trimmed, 10);
      if (Number.isFinite(n) && n >= 1) {
        parsed = n;
      }
    }
  }
  if (parsed === null || !Number.isFinite(parsed) || parsed < 1) {
    return safeFallback;
  }
  const bounded = Math.min(parsed, safeMax);
  return bounded === 0 ? safeFallback : bounded;
}

const reviewsGetRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: normalizePositiveLimit(REVIEWS_GET_LIMIT_PER_MINUTE, 60),
  maxBuckets: 5_000,
});

const reviewsCursorRateLimiter = new BoundedSlidingWindowRateLimiter({
  windowMs: 60_000,
  maxRequests: normalizePositiveLimit(REVIEWS_CURSOR_LIMIT_PER_MINUTE, 20),
  maxBuckets: 5_000,
});

export const reviewsCursorGlobalRateLimiter =
  new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: normalizePositiveLimit(
      REVIEWS_CURSOR_GLOBAL_LIMIT_PER_MINUTE,
      300
    ),
    maxBuckets: 1,
  });

type HeaderGetter = (name: string) => unknown;

/**
 * Resolves a safe bound `get` method from a `Headers` instance, subclass,
 * `Proxy(Headers)`, or plain `{ get }` object while blocking
 * `Object.prototype.get` pollution, cyclic prototypes, revoked Proxies, and
 * throwing accessor descriptors.
 */
function resolveHeadersGet(headers: unknown): HeaderGetter | null {
  if (!headers || typeof headers !== 'object' || safeIsArray(headers)) {
    return null;
  }
  try {
    let cur: object | null = headers;
    for (
      let depth = 0;
      cur && cur !== Object.prototype && depth < MAX_PROTO_DEPTH;
      depth += 1
    ) {
      if (Object.prototype.hasOwnProperty.call(cur, 'get')) {
        const desc = Object.getOwnPropertyDescriptor(cur, 'get');
        if (
          desc &&
          Object.prototype.hasOwnProperty.call(desc, 'value') &&
          typeof desc.value === 'function'
        ) {
          // DOS/Rate#2986: Next.js 16 wraps `Headers` in `new Proxy(headers, ...)`
          // whose `get` trap binds native methods to the underlying target;
          // calling `desc.value.bind(headers)` bypasses the trap and throws
          // `TypeError [ERR_INVALID_THIS]`. Reading through the receiver keeps
          // Proxy bindings intact while still binding unproxied/plain `{ get }`.
          const fn = (headers as Record<string, unknown>).get;
          return typeof fn === 'function'
            ? (fn as HeaderGetter).bind(headers)
            : null;
        }
        return null;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
  } catch {
    return null;
  }
  return null;
}

function readHeaderString(getHeader: HeaderGetter, name: string): string {
  let raw: unknown;
  try {
    raw = getHeader(name);
  } catch {
    return '';
  }
  if (typeof raw !== 'string') {
    return '';
  }
  return stripLoneSurrogates(
    raw.slice(0, MAX_HEADER_FINGERPRINT_LEN).replace(/\p{Cc}+/gu, '')
  );
}

/**
 * The rate-limit key of a review read. When no client IP header exists
 * (`anon`), callers are told apart by a hash of their `User-Agent` and
 * `Accept-Language` instead of all sharing one `anon` bucket, so one caller
 * cannot lock out the others. The hash is best-effort (a client sets its own
 * headers); the global cursor ceiling is the hard bound.
 */
export function reviewsRateLimitKey(
  headers: Pick<Headers, 'get'> | null | undefined
): string {
  const getHeader = resolveHeadersGet(headers);
  if (!getHeader) {
    return 'anon';
  }
  const safeHeaders = Object.create(null) as Pick<Headers, 'get'>;
  const getDesc = Object.create(null) as PropertyDescriptor;
  getDesc.value = (name: string): string | null => {
    try {
      const value = getHeader(name);
      return typeof value === 'string'
        ? stripLoneSurrogates(value.slice(0, MAX_HEADER_FINGERPRINT_LEN))
        : null;
    } catch {
      return null;
    }
  };
  getDesc.writable = true;
  getDesc.enumerable = true;
  getDesc.configurable = true;
  Object.defineProperty(safeHeaders, 'get', getDesc);

  const key = extractClientRateLimitKey(safeHeaders);
  if (key !== 'anon') {
    return key;
  }
  const userAgent = readHeaderString(getHeader, 'user-agent');
  const acceptLanguage = readHeaderString(getHeader, 'accept-language');
  const fingerprint = `${userAgent}|${acceptLanguage}`;
  return `anon:${createHash('sha256').update(fingerprint).digest('hex').slice(0, 16)}`;
}

export type ReviewsReadLimitVerdict =
  { allowed: true } | { allowed: false; message: string; limit: number };

/**
 * Checks the limits for one review read. `cursor` is true for the uncached
 * keyset pages, which also count against the stricter per-client limit and
 * the instance-wide ceiling.
 */
export function checkReviewsReadLimit(
  clientKey: string,
  cursor: boolean
): ReviewsReadLimitVerdict {
  const safeClientKey =
    typeof clientKey === 'string'
      ? stripLoneSurrogates(
          clientKey.slice(0, MAX_CLIENT_KEY_LEN).replace(/\p{Cc}+/gu, '')
        )
      : '';
  const isCursor = Boolean(cursor);
  if (!reviewsGetRateLimiter.allow(safeClientKey)) {
    return {
      allowed: false,
      message: `Rate limit exceeded. Maximum ${REVIEWS_GET_LIMIT_PER_MINUTE} review reads per minute.`,
      limit: REVIEWS_GET_LIMIT_PER_MINUTE,
    };
  }
  if (!isCursor) return { allowed: true };
  if (!reviewsCursorRateLimiter.allow(safeClientKey)) {
    return {
      allowed: false,
      message: `Rate limit exceeded. Maximum ${REVIEWS_CURSOR_LIMIT_PER_MINUTE} paginated review reads per minute.`,
      limit: REVIEWS_CURSOR_LIMIT_PER_MINUTE,
    };
  }
  if (!reviewsCursorGlobalRateLimiter.allow('global')) {
    return {
      allowed: false,
      message: 'Paginated review reads are busy. Retry in a minute.',
      limit: REVIEWS_CURSOR_GLOBAL_LIMIT_PER_MINUTE,
    };
  }
  return { allowed: true };
}
