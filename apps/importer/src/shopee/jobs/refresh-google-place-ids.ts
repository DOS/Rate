/**
 * Refresh the stored Google place ids (DOS/Rate#3606, follow-up of DOS/Rate#3575).
 *
 * Google asks that a saved place id be refreshed at least every 12 months: an id can go stale (the place
 * moved or was merged and Google answers with a new id) or be gone (404 NOT_FOUND), and the photo bridge
 * treats a 404 as "no photo" without saying so. `rate.place_details.google_place_id` has no timestamp, so
 * this job does not try to age an id: a Place Details call with the field mask `id` only is the free
 * IDs-only tier, so every stored id is simply checked on each run. Run it about every 11 months.
 *
 * For each stored id (one Place Details call, field mask `id`):
 *   - Google answers the same id: nothing to do.
 *   - Google answers a different id: the place moved or was merged; the stored id is replaced.
 *   - Google answers 404 NOT_FOUND: the name and address Text Search of `resolve-google-place-ids` runs
 *     again (accepted only within 250 m and with a matching name). A match replaces the id; no match
 *     clears it, so the resolver picks the place up again later; an ambiguous result is listed and left
 *     alone. A place Google no longer knows is never guessed.
 * Only the id is written: no name, address, location, photo or rating from Google. Only published places
 * with coordinates are checked, the same set the resolver fills. The re-search is the billed Text Search
 * (Pro) tier, for the few places that answer 404; a run over about 2,000 gone places needs a higher
 * `--max-calls` before an apply is allowed. After an apply the old ids are printed, one line per change,
 * and are written nowhere else.
 *
 * Usage (from apps/importer, with the target database's env and GOOGLE_PLACES_SERVER_KEY loaded):
 *   pnpm exec tsx src/shopee/jobs/refresh-google-place-ids.ts                       (dry run: counts, the lists)
 *   pnpm exec tsx src/shopee/jobs/refresh-google-place-ids.ts --only <model_key,...>  (pin the places)
 *   pnpm exec tsx src/shopee/jobs/refresh-google-place-ids.ts --apply --expect <n>    (n = ids to change)
 *       [--max-calls <n>]
 *
 * Every run asks Google again, so an apply can differ from the dry run: `--expect` must match the plan it
 * just made (replaced plus cleared) and the job stops before the first write when it does not. A write only
 * touches a row whose `google_place_id` is still the id the plan read. `--max-calls` (default 4000, counting
 * logical Details and Text Search operations; each operation is paced <= 500 QPM with up to 2 bounded HTTP
 * 429 backoff retries) stops the run before it starts more operations than that; a Google key/permission
 * refusal (401, 403) or persistent 429 stops it at once and nothing is written. Unknown, repeated or
 * `--flag=value` arguments fail.
 */
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { createImporterLogger } from '../logger.js';
import {
  BoundedBodyLimitError,
  isAbortError,
  readBoundedJsonValue,
  releaseBoundedResponseBody,
} from '../http-bounded-body.js';
import type { RateSupabaseClient } from '../types.js';
import { createRateSupabaseClientFromEnv } from './rekey-previous-slugs.js';
import {
  DEFAULT_MIN_REQUEST_INTERVAL_MS,
  DEFAULT_RETRY_429_DELAYS_MS,
  GoogleStopError,
  PLACE_ID_RE,
  createGoogleSearch,
  pickCandidate,
  type GoogleSearchOptions,
  type PlaceRow,
  type SearchFn,
} from './resolve-google-place-ids.js';

const logger = createImporterLogger('RefreshGooglePlaceIdsJob');

const PAGE_SIZE = 1000;
/** Hard upper bound on offset pages per query chunk to prevent runaway overlapping pagination. */
export const MAX_REFRESH_PAGES = 100;
const DB_IN_CHUNK_SIZE = 100;
const MAX_CLI_ARG_LENGTH = 65_536;
export const MAX_CLI_ARGS = 256;
export const MAX_ONLY_KEYS = 500;
const MAX_PATH_ARG_LENGTH = 1024;
const MAX_MODULE_URL_LENGTH = 4096;
const MAX_ENV_CREDENTIAL_LENGTH = 4096;
export const MAX_REDACT_INPUT_LENGTH = 16_384;
export const MAX_REDACT_SCAN_LENGTH = 256 * 1024;
const MAX_AUDIT_LINE_LENGTH = 1024;
const MAX_AUDIT_ENTRIES = MAX_REFRESH_PAGES * PAGE_SIZE + 1;
const MAX_ID_LENGTH = 128;
const MAX_MODEL_KEY_LENGTH = 256;
const MAX_NAME_LENGTH = 1000;
const MAX_ADDRESS_LENGTH = 4096;
const MAX_GOOGLE_PLACE_ID_LENGTH = 512;
const MAX_SAMPLES = 10;
const DEFAULT_MAX_CALLS = 4000;
export const ONLY_MODEL_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]*(?::[a-z0-9][a-z0-9._-]*){0,2}$/;
const DETAILS_URL = 'https://places.googleapis.com/v1/places/';
const DETAILS_TIMEOUT_MS = 10_000;
export const MAX_GOOGLE_PLACE_DETAILS_BYTES = 256 * 1024;
const CONCURRENCY = 4;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const OWN_PROP_WRITE_ONLY = Symbol('OWN_PROP_WRITE_ONLY');
const MALFORMED_ENVELOPE = Symbol('MALFORMED_ENVELOPE');
const UNSAFE_OWN_KEYS = ['__proto__', 'constructor', 'prototype'] as const;
const REFRESH_ENV_SNAPSHOTS = new WeakSet<object>();
const PROCESS_ENV_SNAPSHOTS = new WeakSet<object>();
const EMPTY_ENV_SNAPSHOT: Readonly<Record<string, string | undefined>> = Object.freeze(
  Object.create(null) as Record<string, string | undefined>
);
const objectHasOwn = Object.hasOwn;

const REFRESH_ENV_SECRET_KEYS = [
  'GOOGLE_PLACES_SERVER_KEY',
  'GOOGLE_PLACES_API_KEY',
  'SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_URL',
  'SUPABASE_SECRET_KEY',
  'SUPABASE_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_PUBLISHABLE_KEY',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
] as const;

const REFRESH_ENV_SNAPSHOT_KEYS = [...REFRESH_ENV_SECRET_KEYS] as const;

function appendArrayElement<T>(arr: T[], value: T): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.configurable = true;
  desc.enumerable = true;
  desc.writable = true;
  Object.defineProperty(arr, arr.length, desc);
}

/* ------------------------------------------------------------------------------------------ */
/* Envelope & Row Validation Guards                                                           */
/* ------------------------------------------------------------------------------------------ */

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  ...Object.getOwnPropertyNames(Object.prototype).map(key => key.toLowerCase()),
]);

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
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

function sanitizeUtf16(value: string): string {
  if (!hasLoneSurrogate(value)) return value;
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value.slice(i, i + 2);
        i += 1;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      out += value[i]!;
    }
  }
  return out;
}

function sliceUtf16WellFormed(value: string, maxUnits: number): string {
  const safe = sanitizeUtf16(value);
  if (maxUnits <= 0 || safe.length === 0) return '';
  if (safe.length <= maxUnits) return safe;
  let end = maxUnits;
  if (end > 0) {
    const prev = safe.charCodeAt(end - 1);
    const next = safe.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      end -= 1;
    }
  }
  return safe.slice(0, end);
}

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeInstanceOfPromise(value: unknown): value is Promise<unknown> {
  try {
    return value instanceof Promise;
  } catch {
    return false;
  }
}

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function hasOwnStrict(record: object, key: string): boolean | typeof OWN_PROP_THREW {
  try {
    return objectHasOwn(record, key);
  } catch {
    return OWN_PROP_THREW;
  }
}

function hasUnsafeOwnKey(record: object): boolean | typeof OWN_PROP_THREW {
  for (const key of UNSAFE_OWN_KEYS) {
    const has = hasOwnStrict(record, key);
    if (has === OWN_PROP_THREW) return OWN_PROP_THREW;
    if (has) return true;
  }
  return false;
}

function isUnreadableProp(value: unknown): boolean {
  return value === OWN_PROP_THREW || value === OWN_PROP_WRITE_ONLY;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    if (objectHasOwn(value, '__proto__')) return false;
    const keys = Object.getOwnPropertyNames(value);
    return !keys.includes('__proto__');
  } catch {
    return false;
  }
}

function isEnvRecord(value: unknown): value is Record<string, string | undefined> {
  if (typeof process !== 'undefined' && value === process.env) {
    try {
      Reflect.ownKeys(value);
      return true;
    } catch {
      return false;
    }
  }
  return isPlainRecord(value);
}

function isPlainArray(value: unknown): value is unknown[] {
  if (!safeIsArray(value)) return false;
  try {
    if (Object.getPrototypeOf(value) !== Array.prototype) return false;
    return !objectHasOwn(value, '__proto__');
  } catch {
    return false;
  }
}

function readOwnPropStrict(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    if (!objectHasOwn(obj, key)) {
      return undefined;
    }
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc) {
      return OWN_PROP_THREW;
    }
    if (
      (objectHasOwn(desc, 'get') || objectHasOwn(desc, 'set')) &&
      typeof desc.get !== 'function'
    ) {
      return OWN_PROP_WRITE_ONLY;
    }
    return (obj as Record<string, unknown>)[key];
  } catch {
    return OWN_PROP_THREW;
  }
}

function readOwnArrayElementStrict(arr: unknown[], index: number): unknown {
  const indexKey = String(index);
  try {
    if (!objectHasOwn(arr, indexKey)) {
      return undefined;
    }
    const desc = Object.getOwnPropertyDescriptor(arr, indexKey);
    if (!desc) {
      return OWN_PROP_THREW;
    }
    if (
      (objectHasOwn(desc, 'get') || objectHasOwn(desc, 'set')) &&
      typeof desc.get !== 'function'
    ) {
      return OWN_PROP_WRITE_ONLY;
    }
    return arr[index];
  } catch {
    return OWN_PROP_THREW;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  const value = readOwnPropStrict(obj, key);
  return isUnreadableProp(value) ? undefined : value;
}

function isSafeStringValue(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    value.trim().length > 0 &&
    !/\p{Cc}/u.test(value) &&
    !hasLoneSurrogate(value)
  );
}

function readOwnSafeString(obj: unknown, key: string, maxLength: number): string | null {
  const value = ownProp(obj, key);
  return isSafeStringValue(value, maxLength) ? value : null;
}

function snapshotPlainRow(row: Record<string, unknown>): Record<string, unknown> | null {
  let keys: string[];
  try {
    keys = Object.getOwnPropertyNames(row);
  } catch {
    return null;
  }
  const copy = Object.create(null) as Record<string, unknown>;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (key === '__proto__') return null;
    let value: unknown;
    try {
      value = row[key];
    } catch {
      return null;
    }
    copy[key] = value;
  }
  return copy;
}

function resolveMethod(obj: unknown, name: string): ((...a: unknown[]) => unknown) | null {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(name)) {
    return null;
  }
  try {
    let cur: object | null = obj;
    while (cur && cur !== Object.prototype) {
      if (objectHasOwn(cur, name)) {
        const desc = Object.getOwnPropertyDescriptor(cur, name);
        if (desc && 'value' in desc && typeof desc.value === 'function') {
          return (desc.value as (...a: unknown[]) => unknown).bind(obj);
        }
        return null;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return null;
  } catch {
    return null;
  }
}

function callClientMethod(target: unknown, methodName: string, ...args: unknown[]): unknown {
  const fn = resolveMethod(target, methodName);
  if (!fn) throw new Error(`Supabase client method "${methodName}" is not available`);
  return fn(...args);
}

async function awaitQueryResult(value: unknown): Promise<{ readonly raw: unknown }> {
  if (safeInstanceOfPromise(value)) {
    return { raw: await value };
  }
  if (typeof value === 'object' && value !== null) {
    try {
      Object.getPrototypeOf(value);
    } catch {
      return { raw: MALFORMED_ENVELOPE };
    }
  }
  const thenFn = resolveMethod(value, 'then');
  if (!thenFn) {
    if (typeof value === 'object' && value !== null) {
      try {
        if (objectHasOwn(value, 'then')) {
          const desc = Object.getOwnPropertyDescriptor(value, 'then');
          if (desc && ('get' in desc || 'set' in desc)) {
            return { raw: MALFORMED_ENVELOPE };
          }
        }
      } catch {
        return { raw: MALFORMED_ENVELOPE };
      }
    }
    return { raw: value };
  }
  const resolved = await new Promise<unknown>((resolve, reject) => {
    thenFn(resolve, reject);
  });
  return { raw: resolved };
}

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isUrlSchemeChar(code: number): boolean {
  return (
    isAsciiLetter(code) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2b || // '+'
    code === 0x2d || // '-'
    code === 0x2e // '.'
  );
}

function isUrlAuthorityTerminator(input: string, index: number): boolean {
  const code = input.charCodeAt(index);
  if (
    code <= 0x20 ||
    code === 0x2f || // '/'
    code === 0x3f || // '?'
    code === 0x23 || // '#'
    code === 0x22 || // '"'
    code === 0x60 || // '`'
    code === 0x3c || // '<'
    code === 0x3e || // '>'
    code === 0x5c || // '\'
    (code >= 0x7f && code <= 0x9f) ||
    code === 0xa0
  ) {
    return true;
  }
  return code > 0x7f && /\s/u.test(input[index]!);
}

interface RedactSpan {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

function collectUrlUserinfoSpans(input: string, spans: RedactSpan[]): void {
  if (!input.includes('://')) return;
  const redactedTag = '[REDACTED]';
  let searchFrom = 0;
  let prevAuthStart = 0;

  while (searchFrom < input.length) {
    const sep = input.indexOf('://', searchFrom);
    if (sep === -1) break;

    let schemeStart = sep;
    while (schemeStart > prevAuthStart && isUrlSchemeChar(input.charCodeAt(schemeStart - 1))) {
      schemeStart -= 1;
    }
    while (schemeStart < sep && !isAsciiLetter(input.charCodeAt(schemeStart))) {
      schemeStart += 1;
    }

    const authStart = sep + 3;
    prevAuthStart = authStart;
    if (schemeStart >= sep || authStart >= input.length) {
      searchFrom = authStart;
      continue;
    }

    let pos = authStart;
    let lastAt = -1;
    while (pos < input.length) {
      const code = input.charCodeAt(pos);
      if (code === 0x5b && input.startsWith(redactedTag, pos)) {
        pos += redactedTag.length;
        continue;
      }
      if (
        code === 0x3a &&
        pos + 2 < input.length &&
        input.charCodeAt(pos + 1) === 0x2f &&
        input.charCodeAt(pos + 2) === 0x2f
      ) {
        break;
      }
      if (isUrlAuthorityTerminator(input, pos)) {
        break;
      }
      if (code === 0x40) {
        lastAt = pos;
      }
      pos += 1;
    }

    if (lastAt > authStart) {
      const userinfo = input.slice(authStart, lastAt);
      const replacement = userinfo.includes(':') ? '[REDACTED]:[REDACTED]' : '[REDACTED]';
      appendArrayElement(spans, { start: authStart, end: lastAt, replacement });
    }

    searchFrom = Math.max(authStart, pos);
  }
}

/**
 * Linear-time O(n) URL userinfo redactor using `indexOf('://')`.
 * Preserves RFC 3986 userinfo sub-delim punctuation (`, ; ( ) '`), skips `[REDACTED]`
 * markers cleanly without backtracking, and stops only on true authority terminators
 * or a nested `://` separator.
 */
export function redactUrlUserinfo(input: string): string {
  if (typeof input !== 'string') return '';
  if (!input.includes('://')) return input;
  const spans: RedactSpan[] = [];
  collectUrlUserinfoSpans(input, spans);
  if (spans.length === 0) return input;
  let out = '';
  let copyFrom = 0;
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i]!;
    out += input.slice(copyFrom, span.start);
    out += span.replacement;
    copyFrom = span.end;
  }
  return `${out}${input.slice(copyFrom)}`;
}

function normalizeForRedaction(
  text: string,
  maxNormalizedUnits: number
): { readonly text: string; readonly truncated: boolean } {
  let out = '';
  let prevWasControl = false;
  let started = false;
  let truncated = false;
  for (let i = 0; i < text.length; i += 1) {
    if (out.length >= maxNormalizedUnits) {
      truncated = true;
      break;
    }
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          if (out.length + 2 > maxNormalizedUnits) {
            truncated = true;
            break;
          }
          if (prevWasControl && started) {
            out += ' ';
            if (out.length + 2 > maxNormalizedUnits) {
              truncated = true;
              break;
            }
          }
          prevWasControl = false;
          started = true;
          out += text[i]! + text[i + 1]!;
          i += 1;
          continue;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      prevWasControl = true;
      continue;
    }
    if (!started && (code === 0x20 || (code > 0x7f && /\s/u.test(text[i]!)))) {
      continue;
    }
    if (prevWasControl && started) {
      out += ' ';
      if (out.length >= maxNormalizedUnits) {
        truncated = true;
        break;
      }
    }
    prevWasControl = false;
    started = true;
    out += text[i]!;
  }
  return { text: out.trimEnd(), truncated };
}

function buildKmpTable(pattern: string): Int32Array {
  const lps = new Int32Array(pattern.length);
  let len = 0;
  for (let i = 1; i < pattern.length;) {
    if (pattern.charCodeAt(i) === pattern.charCodeAt(len)) {
      len += 1;
      lps[i] = len;
      i += 1;
    } else if (len > 0) {
      len = lps[len - 1]!;
    } else {
      lps[i] = 0;
      i += 1;
    }
  }
  return lps;
}

function appendCandidateSpans(input: string, secret: string, spans: RedactSpan[]): void {
  const m = secret.length;
  if (m === 0 || m > input.length) return;
  const firstIdx = input.indexOf(secret);
  if (firstIdx === -1) return;

  let curStart = firstIdx;
  let curEnd = firstIdx + m;

  if (curEnd < input.length) {
    const lps = buildKmpTable(secret);
    if (lps[m - 1]! === 0) {
      let pos = curEnd;
      while (pos <= input.length - m) {
        const idx = input.indexOf(secret, pos);
        if (idx === -1) break;
        appendArrayElement(spans, { start: curStart, end: curEnd, replacement: '[REDACTED]' });
        curStart = idx;
        curEnd = idx + m;
        pos = curEnd;
      }
    } else {
      let j = lps[m - 1]!;
      for (let i = curEnd; i < input.length; i += 1) {
        const code = input.charCodeAt(i);
        while (j > 0 && code !== secret.charCodeAt(j)) {
          j = lps[j - 1]!;
        }
        if (code === secret.charCodeAt(j)) {
          j += 1;
          if (j === m) {
            const matchStart = i - m + 1;
            const matchEnd = i + 1;
            if (matchStart < curEnd) {
              if (matchEnd > curEnd) curEnd = matchEnd;
            } else {
              appendArrayElement(spans, {
                start: curStart,
                end: curEnd,
                replacement: '[REDACTED]',
              });
              curStart = matchStart;
              curEnd = matchEnd;
            }
            j = lps[m - 1]!;
          }
        }
      }
    }
  }

  appendArrayElement(spans, { start: curStart, end: curEnd, replacement: '[REDACTED]' });
}

/**
 * Unions KMP literal-secret spans and linear URL-userinfo spans against the original
 * normalized text in a single merged pass so URL-origin candidates can never strip a
 * scheme before URL userinfo is detected, and overlapping secrets never leak fragments.
 */
function redactCandidatesAndUrlsWithLimit(
  input: string,
  candidates: readonly string[],
  oversizedPrefixes: readonly string[],
  safeLimit: number | null
): { readonly text: string; readonly limit: number } {
  const fallbackLimit = safeLimit ?? input.length;
  if (input.length === 0) {
    return { text: input, limit: fallbackLimit };
  }

  const seen = new Set<string>();
  const spans: RedactSpan[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const secret = candidates[i];
    if (!secret || seen.has(secret)) continue;
    seen.add(secret);
    appendCandidateSpans(input, secret, spans);
  }
  for (let i = 0; i < oversizedPrefixes.length; i += 1) {
    const prefix = oversizedPrefixes[i];
    if (!prefix) continue;
    const idx = input.indexOf(prefix);
    if (idx !== -1) {
      // Oversized secret (> MAX_REDACT_SCAN_LENGTH) matched: fail closed from match start to end.
      appendArrayElement(spans, { start: idx, end: input.length, replacement: '[REDACTED]' });
    }
  }
  collectUrlUserinfoSpans(input, spans);

  if (spans.length === 0) {
    return { text: input, limit: fallbackLimit };
  }

  spans.sort((a, b) => a.start - b.start || b.end - a.end);

  const merged: RedactSpan[] = [];
  let curStart = spans[0]!.start;
  let curEnd = spans[0]!.end;
  let curReplacement = spans[0]!.replacement;
  for (let i = 1; i < spans.length; i += 1) {
    const span = spans[i]!;
    if (span.start < curEnd) {
      if (span.end > curEnd) {
        curEnd = span.end;
        curReplacement = '[REDACTED]';
      }
    } else {
      appendArrayElement(merged, { start: curStart, end: curEnd, replacement: curReplacement });
      curStart = span.start;
      curEnd = span.end;
      curReplacement = span.replacement;
    }
  }
  appendArrayElement(merged, { start: curStart, end: curEnd, replacement: curReplacement });

  let out = '';
  let pos = 0;
  let mappedLimit = safeLimit ?? 0;
  for (let i = 0; i < merged.length; i += 1) {
    const span = merged[i]!;
    if (span.start > pos) {
      out += input.slice(pos, span.start);
    }
    out += span.replacement;
    if (safeLimit !== null) {
      if (span.end <= safeLimit) {
        mappedLimit += span.replacement.length - (span.end - span.start);
      } else if (span.start < safeLimit) {
        mappedLimit = out.length;
      }
    }
    pos = span.end;
  }
  if (pos < input.length) {
    out += input.slice(pos);
  }

  return {
    text: out,
    limit: safeLimit !== null ? Math.max(0, mappedLimit) : out.length,
  };
}

function isWhitespaceAt(input: string, index: number): boolean {
  const code = input.charCodeAt(index);
  if (code <= 0x7f) {
    return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  }
  return /\s/u.test(input[index]!);
}

function scanUnquotedEnd(input: string, start: number, unquotedStopChars: string): number {
  let i = start;
  while (i < input.length && !isWhitespaceAt(input, i) && !unquotedStopChars.includes(input[i]!)) {
    i += 1;
  }
  return i;
}

/**
 * Scans a quoted (`"..."`, `'...'`), JSON-escaped-quoted (`\"...\"`, `\'...\'`),
 * or unquoted secret value starting at `start` in strictly O(n) time without regex
 * backtracking, handling multi-backslash escapes and trailing lone/even backslashes at EOF.
 */
function scanSecretValueEnd(input: string, start: number, unquotedStopChars: string): number {
  if (start >= input.length) return start;
  const ch = input[start]!;

  // JSON-escaped quoted string: \"...\" or \'...\'
  if (
    ch === '\\' &&
    start + 1 < input.length &&
    (input[start + 1] === '"' || input[start + 1] === "'")
  ) {
    const quote = input[start + 1]!;
    let i = start + 2;
    while (i < input.length) {
      if (input[i] === '\\') {
        const bsStart = i;
        while (i < input.length && input[i] === '\\') {
          i += 1;
        }
        const bsCount = i - bsStart;
        if (i < input.length && input[i] === quote) {
          if (bsCount % 2 === 0) {
            // Even backslashes before quote: outer quote closes the enclosing string.
            return i;
          }
          if (bsCount % 4 === 1) {
            // 1, 5, 9... backslashes before quote: closing escaped quote of inner string.
            return i + 1;
          }
          // 3, 7, 11... backslashes before quote: escaped quote inside inner string.
          i += 1;
        }
        continue;
      }
      if (input[i] === quote) {
        // Unescaped outer quote closes enclosing string; stop before it.
        return i;
      }
      i += 1;
    }
    return input.length;
  }

  // Standard quoted string: "..." or '...'
  if (ch === '"' || ch === "'") {
    const quote = ch;
    let i = start + 1;
    while (i < input.length) {
      if (input[i] === '\\') {
        i += i + 1 < input.length ? 2 : 1;
        continue;
      }
      if (input[i] === quote) {
        return i + 1;
      }
      i += 1;
    }
    return input.length;
  }

  // Unquoted token
  return scanUnquotedEnd(input, start, unquotedStopChars);
}

const AUTH_OR_KV_PREFIX_RE =
  /\b(?:(?:authorization|x-goog-api-key|google_places_server_key|google_places_api_key|rate_worker_password|apikey|api_key|x-api-key|next_public_supabase_[a-z_]{0,64}key|supabase_[a-z_]{0,64}key|password)(?:\\["']|["'])?\s*[:=]\s*|(Bearer|Basic)\s+)/gi;

const AUTH_OR_KV_LOOKAHEAD_RE =
  /\b(?:(?:authorization|x-goog-api-key|google_places_server_key|google_places_api_key|rate_worker_password|apikey|api_key|x-api-key|next_public_supabase_[a-z_]{0,64}key|supabase_[a-z_]{0,64}key|password)(?:\\["']|["'])?\s*[:=]\s*|(Bearer|Basic)\s+)/gi;

const KEY_VALUE_SECRET_PREFIX_STICKY_RE =
  /(?:authorization|x-goog-api-key|google_places_server_key|google_places_api_key|rate_worker_password|apikey|api_key|x-api-key|next_public_supabase_[a-z_]{0,64}key|supabase_[a-z_]{0,64}key|password)(?:\\["']|["'])?\s*[:=]/iy;

const AUTH_SCHEME_PREFIX_STICKY_RE = /(?:bearer|basic)\s+/iy;

function startsWithSecretHeaderKey(input: string, index: number): boolean {
  if (index >= input.length) return false;
  const ch = input[index]!;
  if (ch === '"' || ch === "'" || ch === '\\') return false;
  KEY_VALUE_SECRET_PREFIX_STICKY_RE.lastIndex = index;
  return KEY_VALUE_SECRET_PREFIX_STICKY_RE.test(input);
}

function matchAuthSchemePrefixEnd(input: string, index: number): number {
  if (index >= input.length) return -1;
  AUTH_SCHEME_PREFIX_STICKY_RE.lastIndex = index;
  const match = AUTH_SCHEME_PREFIX_STICKY_RE.exec(input);
  return match ? index + match[0].length : -1;
}

/**
 * Single-pass O(n) redactor for both credential key-value pairs and standalone
 * `Bearer`/`Basic` tokens. Matching whichever prefix starts first prevents inner
 * key-value tokens inside quoted or JSON-escaped `Bearer`/`Basic` values from
 * corrupting enclosing quotes, while an amortized O(n) lookahead cursor extends
 * any token that overlaps a credential key or standalone `Bearer`/`Basic` scheme
 * whose value continues past the token boundary.
 */
function redactAuthAndKeyValueSecrets(input: string): string {
  AUTH_OR_KV_PREFIX_RE.lastIndex = 0;
  let lookaheadInitialized = false;
  let nextLookahead: RegExpExecArray | null = null;
  const peekAuthOrKvAtOrAfter = (pos: number): RegExpExecArray | null => {
    if (!lookaheadInitialized) {
      lookaheadInitialized = true;
      AUTH_OR_KV_LOOKAHEAD_RE.lastIndex = pos;
      nextLookahead = AUTH_OR_KV_LOOKAHEAD_RE.exec(input);
      return nextLookahead;
    }
    if (nextLookahead === null) return null;
    if (nextLookahead.index < pos) {
      AUTH_OR_KV_LOOKAHEAD_RE.lastIndex = pos;
      nextLookahead = AUTH_OR_KV_LOOKAHEAD_RE.exec(input);
    }
    return nextLookahead;
  };

  const isQuotedTokenAt = (idx: number): boolean => {
    if (idx >= input.length) return false;
    const ch = input[idx]!;
    return (
      ch === '"' ||
      ch === "'" ||
      (ch === '\\' && idx + 1 < input.length && (input[idx + 1] === '"' || input[idx + 1] === "'"))
    );
  };

  const closingDelimStartOf = (openStart: number, tokenEnd: number): number => {
    if (openStart >= tokenEnd || openStart >= input.length) return tokenEnd;
    const ch = input[openStart]!;
    if (
      ch === '\\' &&
      openStart + 1 < input.length &&
      (input[openStart + 1] === '"' || input[openStart + 1] === "'")
    ) {
      const quote = input[openStart + 1]!;
      if (
        tokenEnd >= openStart + 4 &&
        input[tokenEnd - 1] === quote &&
        input[tokenEnd - 2] === '\\'
      ) {
        let bs = 0;
        for (let k = tokenEnd - 2; k >= openStart + 2 && input[k] === '\\'; k -= 1) {
          bs += 1;
        }
        if (bs % 4 === 1) {
          return tokenEnd - 2;
        }
      }
      return tokenEnd;
    }
    if (ch === '"' || ch === "'") {
      if (tokenEnd >= openStart + 2 && input[tokenEnd - 1] === ch) {
        let bs = 0;
        for (let k = tokenEnd - 2; k >= openStart + 1 && input[k] === '\\'; k -= 1) {
          bs += 1;
        }
        if (bs % 2 === 0) {
          return tokenEnd - 1;
        }
      }
      return tokenEnd;
    }
    return tokenEnd;
  };

  const extendForOverlappingSecrets = (start: number, initialEnd: number): number => {
    const isInitiallyQuoted = isQuotedTokenAt(start);
    let end = initialEnd;
    let scanFrom = start;
    // Active enclosing quoted token boundary [protectedContentEnd, protectedQuoteEnd):
    // prefixes ending strictly before protectedContentEnd sit inside the quoted value and
    // must not break out past its closing quote; prefixes ending right at protectedContentEnd
    // only extend when non-whitespace/non-delimiter payload immediately follows the closing quote.
    let protectedContentEnd = isInitiallyQuoted ? closingDelimStartOf(start, initialEnd) : -1;
    let protectedQuoteEnd = isInitiallyQuoted ? initialEnd : -1;
    // Invariant: every character in [unquotedRunStart, unquotedRunEnd) is non-whitespace and
    // not in ',;}"\'', so an unquoted value starting inside that range can resume directly
    // at unquotedRunEnd with unquoted scanning semantics (never treating a terminating quote
    // at unquotedRunEnd as a new opening quote, and keeping `&`-chained params strictly O(n)).
    let unquotedRunStart = isInitiallyQuoted ? -1 : start;
    let unquotedRunEnd = isInitiallyQuoted ? -1 : initialEnd;

    const scanExtendedValueEnd = (valStart: number, isStandaloneBearer: boolean): number => {
      const stopChars = isStandaloneBearer ? '"`\',;)}' : ',;}"\'';
      if (isQuotedTokenAt(valStart)) {
        const quotedEnd = scanSecretValueEnd(input, valStart, stopChars);
        if (quotedEnd > protectedQuoteEnd) {
          protectedContentEnd = closingDelimStartOf(valStart, quotedEnd);
          protectedQuoteEnd = quotedEnd;
        }
        if (quotedEnd > unquotedRunEnd) {
          unquotedRunStart = -1;
          unquotedRunEnd = -1;
        }
        return quotedEnd;
      }
      if (unquotedRunStart !== -1 && valStart >= unquotedRunStart && valStart < unquotedRunEnd) {
        if (isStandaloneBearer) {
          // Bearer stop chars are a superset of KV stop chars, so an unquoted Bearer value
          // starting inside an already-scanned unquoted run cannot extend past unquotedRunEnd.
          return unquotedRunEnd;
        }
        const extended = scanUnquotedEnd(input, unquotedRunEnd, stopChars);
        unquotedRunEnd = extended;
        return extended;
      }
      const scanned = scanUnquotedEnd(input, valStart, stopChars);
      unquotedRunStart = valStart;
      unquotedRunEnd = scanned;
      return scanned;
    };

    while (scanFrom < end) {
      const inner = peekAuthOrKvAtOrAfter(scanFrom);
      if (!inner || inner.index >= end) {
        break;
      }
      const innerPrefixEnd = inner.index + inner[0].length;
      if (protectedContentEnd !== -1) {
        if (innerPrefixEnd < protectedContentEnd) {
          // Prefix sits wholly inside an enclosing quoted token; do not break out past its closing quote.
          scanFrom = innerPrefixEnd;
          continue;
        }
        if (innerPrefixEnd === protectedContentEnd) {
          // Prefix ends right at the closing quote delimiter: only extend if a credential payload
          // immediately follows that quote (e.g. Bearer "api_key="secret"), not normal spacing/text.
          const hasImmediatePayload =
            protectedQuoteEnd < input.length &&
            !isWhitespaceAt(input, protectedQuoteEnd) &&
            !',;)}]'.includes(input[protectedQuoteEnd]!);
          if (!hasImmediatePayload) {
            scanFrom = innerPrefixEnd;
            continue;
          }
        }
      }
      if (startsWithSecretHeaderKey(input, innerPrefixEnd)) {
        scanFrom = innerPrefixEnd;
        continue;
      }
      if (inner[1] !== undefined) {
        // Overlapping standalone Bearer/Basic scheme inside the consumed span: extend across its token.
        const innerValEnd = scanExtendedValueEnd(innerPrefixEnd, true);
        if (innerValEnd > end) {
          end = innerValEnd;
        }
        scanFrom = innerPrefixEnd;
        continue;
      }
      let innerValStart = innerPrefixEnd;
      const innerAfterScheme = matchAuthSchemePrefixEnd(input, innerPrefixEnd);
      if (innerAfterScheme !== -1) {
        if (startsWithSecretHeaderKey(input, innerAfterScheme)) {
          scanFrom = innerAfterScheme;
          continue;
        }
        if (scanExtendedValueEnd(innerAfterScheme, false) > innerAfterScheme) {
          innerValStart = innerAfterScheme;
        }
      }
      const innerValEnd = scanExtendedValueEnd(innerValStart, false);
      if (innerValEnd > end) {
        end = innerValEnd;
      }
      scanFrom = innerPrefixEnd;
    }
    return end;
  };

  let out = '';
  let cursor = 0;
  let matched = false;
  let m: RegExpExecArray | null;
  while ((m = AUTH_OR_KV_PREFIX_RE.exec(input)) !== null) {
    const standaloneScheme = m[1];
    if (standaloneScheme !== undefined) {
      const valueStart = m.index + m[0].length;
      if (startsWithSecretHeaderKey(input, valueStart)) {
        continue;
      }
      const rawEnd = scanSecretValueEnd(input, valueStart, '"`\',;)}');
      if (rawEnd <= valueStart) {
        continue;
      }
      const valueEnd = extendForOverlappingSecrets(valueStart, rawEnd);
      matched = true;
      out += input.slice(cursor, m.index);
      out += `${standaloneScheme} [REDACTED]`;
      cursor = valueEnd;
      AUTH_OR_KV_PREFIX_RE.lastIndex = valueEnd;
      continue;
    }

    const prefixEnd = m.index + m[0].length;
    if (startsWithSecretHeaderKey(input, prefixEnd)) {
      // Empty header (e.g. "Authorization:\r\nX-Api-Key: secret" normalized to spaces):
      // do not swallow the next credential header name as this header's value.
      continue;
    }
    let valueStart = prefixEnd;
    const afterScheme = matchAuthSchemePrefixEnd(input, prefixEnd);
    if (afterScheme !== -1) {
      if (startsWithSecretHeaderKey(input, afterScheme)) {
        AUTH_OR_KV_PREFIX_RE.lastIndex = afterScheme;
        continue;
      }
      if (scanSecretValueEnd(input, afterScheme, ',;}"\'') > afterScheme) {
        valueStart = afterScheme;
      }
    }
    const rawEnd = scanSecretValueEnd(input, valueStart, ',;}"\'');
    if (rawEnd <= valueStart) {
      continue;
    }
    const valueEnd = extendForOverlappingSecrets(valueStart, rawEnd);
    matched = true;
    out += input.slice(cursor, prefixEnd);
    out += '[REDACTED]';
    cursor = valueEnd;
    AUTH_OR_KV_PREFIX_RE.lastIndex = valueEnd;
  }
  if (!matched) return input;
  return `${out}${input.slice(cursor)}`;
}

function redactSecretPatterns(
  text: string,
  extraSecrets?: readonly (string | undefined)[]
): string {
  const candidates: string[] = [];
  const oversizedPrefixes: string[] = [];
  let maxCandidateLength = 0;
  if (safeIsArray(extraSecrets)) {
    let secretsLen = 0;
    try {
      secretsLen = Math.min(extraSecrets.length, 128);
    } catch {
      secretsLen = 0;
    }
    for (let i = 0; i < secretsLen; i += 1) {
      let secret: unknown;
      try {
        secret = objectHasOwn(extraSecrets, i) ? extraSecrets[i] : undefined;
      } catch {
        secret = undefined;
      }
      if (typeof secret === 'string') {
        const isOversized = secret.length > MAX_REDACT_SCAN_LENGTH;
        const boundedRaw = isOversized
          ? sliceUtf16WellFormed(
              secret.slice(0, MAX_REDACT_SCAN_LENGTH + 2),
              MAX_REDACT_SCAN_LENGTH
            )
          : sanitizeUtf16(secret);
        const sanitizedRaw = boundedRaw.replace(/\p{Cc}+/gu, ' ');
        const trimmed = sanitizedRaw.trim();
        if (trimmed.length >= 6) {
          if (isOversized) {
            appendArrayElement(oversizedPrefixes, trimmed);
            if (sanitizedRaw !== trimmed) {
              appendArrayElement(oversizedPrefixes, sanitizedRaw);
            }
          } else {
            if (sanitizedRaw !== trimmed) {
              appendArrayElement(candidates, sanitizedRaw);
              if (sanitizedRaw.length > maxCandidateLength) {
                maxCandidateLength = sanitizedRaw.length;
              }
            }
            appendArrayElement(candidates, trimmed);
            if (trimmed.length > maxCandidateLength) {
              maxCandidateLength = trimmed.length;
            }
          }
        }
      }
    }
    candidates.sort((a, b) => b.length - a.length);
  }

  // Normalize control chars and leading whitespace over a bounded 256 KiB scan window
  // so secrets appearing past 16 KiB (e.g. after a long token) are redacted before capping.
  // For >256 KiB payloads, redact overlapping candidates and URL userinfo across the full
  // buffer first, then drop the lookahead margin and any partial trailing token.
  const dropMargin = Math.min(
    Math.max(MAX_ENV_CREDENTIAL_LENGTH, maxCandidateLength, 64),
    MAX_REDACT_SCAN_LENGTH
  );
  const scanLimit = MAX_REDACT_SCAN_LENGTH + dropMargin;
  const normalized = normalizeForRedaction(text, scanLimit);

  let out: string;
  if (normalized.truncated) {
    const safeLimit = Math.max(0, normalized.text.length - dropMargin);
    const mapped = redactCandidatesAndUrlsWithLimit(
      normalized.text,
      candidates,
      oversizedPrefixes,
      safeLimit
    );
    let cutAt = Math.min(mapped.limit, mapped.text.length);
    if (cutAt > 0 && cutAt < mapped.text.length && !/\s/u.test(mapped.text[cutAt - 1]!)) {
      let wsCut = cutAt;
      while (wsCut > 0 && !/\s/u.test(mapped.text[wsCut - 1]!)) {
        wsCut -= 1;
      }
      cutAt = wsCut;
    }
    out = sliceUtf16WellFormed(mapped.text, cutAt).trimEnd();
  } else {
    out = redactCandidatesAndUrlsWithLimit(
      normalized.text,
      candidates,
      oversizedPrefixes,
      null
    ).text;
  }

  const redacted = redactAuthAndKeyValueSecrets(out)
    .replace(
      /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{2,}(?![A-Za-z0-9_-])/g,
      '[REDACTED]'
    )
    .replace(/\bAIza[0-9A-Za-z_-]{10,}(?![A-Za-z0-9_-])/g, '[REDACTED]')
    .replace(
      /\b(?:sb_secret|sb_publishable|sbp|dos_sk|sk_live|sk_test|pk_live|pk_test)_[A-Za-z0-9_-]+/gi,
      '[REDACTED]'
    )
    .replace(
      /([?&](?:apikey|api_key|access_token|token|secret|key|password)=)[^&\s"'`,;)}]+/gi,
      '$1[REDACTED]'
    );

  if (normalized.truncated) {
    const suffix = ' [truncated]';
    const trimmed = sliceUtf16WellFormed(
      redacted,
      MAX_REDACT_INPUT_LENGTH - suffix.length
    ).trimEnd();
    return trimmed ? `${trimmed}${suffix}` : '[truncated]';
  }
  return sliceUtf16WellFormed(redacted, MAX_REDACT_INPUT_LENGTH).trimEnd();
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x2f) {
    end -= 1;
  }
  return end < value.length ? value.slice(0, end) : value;
}

function appendEnvSecretVariants(
  target: Array<string | undefined>,
  key: string,
  value: string
): void {
  appendArrayElement(target, value);
  if (key === 'SUPABASE_URL' || key === 'NEXT_PUBLIC_SUPABASE_URL') {
    const trimmed = value.trim();
    const withoutTrailingSlash = stripTrailingSlashes(trimmed);
    if (withoutTrailingSlash.length >= 6 && withoutTrailingSlash !== value) {
      appendArrayElement(target, withoutTrailingSlash);
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.origin && parsed.origin !== 'null' && parsed.origin.length >= 6) {
        appendArrayElement(target, parsed.origin);
      }
      const host = parsed.hostname.toLowerCase();
      if (host.length >= 6 && host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]') {
        appendArrayElement(target, host);
      }
    } catch {
      // Malformed URL strings are still covered by raw and trimmed entries above.
    }
  }
}

function collectEnvSecrets(env?: unknown): Array<string | undefined> {
  const extraSecrets: Array<string | undefined> = [];
  if (isEnvRecord(env)) {
    for (const key of REFRESH_ENV_SECRET_KEYS) {
      const value = ownProp(env, key);
      if (typeof value === 'string') {
        appendEnvSecretVariants(extraSecrets, key, value);
      }
    }
  }
  return extraSecrets;
}

export function snapshotRefreshEnv(env: unknown): Readonly<Record<string, string | undefined>> {
  const safeEnv = validateEnvObject(env);
  if (REFRESH_ENV_SNAPSHOTS.has(safeEnv)) {
    return safeEnv;
  }
  const snapshot = Object.create(null) as Record<string, string | undefined>;
  for (const key of REFRESH_ENV_SNAPSHOT_KEYS) {
    const value = readOwnPropStrict(safeEnv, key);
    if (value === OWN_PROP_THREW) {
      throw new Error(`Environment variable "${key}" could not be read.`);
    }
    if (value === OWN_PROP_WRITE_ONLY) {
      throw new Error(`Environment variable "${key}" is a write-only accessor.`);
    }
    if (value !== undefined) {
      snapshot[key] = value as string;
    }
  }
  const frozen = Object.freeze(snapshot);
  REFRESH_ENV_SNAPSHOTS.add(frozen);
  if (typeof process !== 'undefined' && safeEnv === process.env) {
    PROCESS_ENV_SNAPSHOTS.add(frozen);
  }
  return frozen;
}

function captureCliEnvSnapshot(env: unknown): {
  readonly snapshot: Readonly<Record<string, string | undefined>>;
  readonly error: unknown;
} {
  let safeEnv: Record<string, string | undefined>;
  try {
    safeEnv = validateEnvObject(env);
  } catch (err) {
    return { snapshot: EMPTY_ENV_SNAPSHOT, error: err };
  }
  if (REFRESH_ENV_SNAPSHOTS.has(safeEnv)) {
    return { snapshot: safeEnv, error: undefined };
  }
  const snapshot = Object.create(null) as Record<string, string | undefined>;
  let firstError: unknown;
  for (const key of REFRESH_ENV_SNAPSHOT_KEYS) {
    const value = readOwnPropStrict(safeEnv, key);
    if (value === OWN_PROP_THREW) {
      if (firstError === undefined) {
        firstError = new Error(`Environment variable "${key}" could not be read.`);
      }
      continue;
    }
    if (value === OWN_PROP_WRITE_ONLY) {
      if (firstError === undefined) {
        firstError = new Error(`Environment variable "${key}" is a write-only accessor.`);
      }
      continue;
    }
    if (value !== undefined) {
      snapshot[key] = value as string;
    }
  }
  const frozen = Object.freeze(snapshot);
  if (firstError === undefined) {
    REFRESH_ENV_SNAPSHOTS.add(frozen);
    if (typeof process !== 'undefined' && safeEnv === process.env) {
      PROCESS_ENV_SNAPSHOTS.add(frozen);
    }
  }
  return { snapshot: frozen, error: firstError };
}

export function redactSecrets(
  raw: unknown,
  extraSecrets?: readonly (string | undefined)[]
): string {
  let text = '';
  if (typeof raw === 'string') {
    text = raw;
  } else if (typeof raw === 'symbol') {
    try {
      text = Symbol.prototype.toString.call(raw);
    } catch {
      text = 'unknown error';
    }
  } else {
    let isErr = false;
    try {
      isErr = raw instanceof Error;
    } catch {
      isErr = false;
    }
    if (isErr) {
      let msg: unknown;
      try {
        const desc = Object.getOwnPropertyDescriptor(raw as object, 'message');
        if (
          desc &&
          (objectHasOwn(desc, 'get') || objectHasOwn(desc, 'set')) &&
          typeof desc.get !== 'function'
        ) {
          msg = undefined;
        } else {
          msg = (raw as Error).message;
        }
      } catch {
        msg = undefined;
      }
      text = typeof msg === 'string' && msg.length > 0 ? msg : 'unknown error';
    } else if (typeof raw === 'object' && raw !== null) {
      const ownMsg = ownProp(raw, 'message');
      if (typeof ownMsg === 'string' && ownMsg.length > 0) {
        text = ownMsg;
      } else {
        try {
          text = String(raw);
        } catch {
          text = 'unknown error';
        }
      }
    } else {
      try {
        text = String(raw);
      } catch {
        text = 'unknown error';
      }
    }
  }

  const redacted = redactSecretPatterns(text, extraSecrets);
  return sliceUtf16WellFormed(redacted, 500).trimEnd() || 'unknown error';
}

export class PartialRefreshApplyError extends Error {
  readonly summary: string;
  readonly writtenSoFar: readonly string[];

  constructor(summary: string, writtenSoFar: readonly string[], options?: ErrorOptions) {
    super(
      writtenSoFar.length > 0
        ? `${summary}\nwritten so far:\n  ${writtenSoFar.join('\n  ')}`
        : summary,
      options
    );
    this.name = 'PartialRefreshApplyError';
    this.summary = summary;
    this.writtenSoFar = Object.freeze([...writtenSoFar]);
  }
}

function snapshotAuditLines(raw: unknown): string[] {
  if (!isPlainArray(raw)) return [];
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (let i = 0; i < keys.length && out.length < MAX_AUDIT_ENTRIES; i += 1) {
    const key = keys[i]!;
    if (!/^(?:0|[1-9]\d*)$/.test(key)) continue;
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index >= 0xffff_ffff) continue;
    const entry = readOwnArrayElementStrict(raw, index);
    if (typeof entry === 'string' && entry.length > 0) {
      out.push(entry);
    }
  }
  return out;
}

function redactAuditLine(line: string, extraSecrets?: readonly (string | undefined)[]): string {
  const redacted = redactSecretPatterns(line, extraSecrets);
  return sliceUtf16WellFormed(redacted, MAX_AUDIT_LINE_LENGTH).trimEnd();
}

export function extractPartialApplyAudit(
  err: unknown,
  env: unknown = typeof process !== 'undefined' ? process.env : undefined
): { readonly summary: string; readonly writtenSoFar: readonly string[] } | null {
  let isPartialApply = false;
  try {
    isPartialApply = err instanceof PartialRefreshApplyError;
  } catch {
    isPartialApply = false;
  }
  if (!isPartialApply) return null;
  const secrets = collectEnvSecrets(env);
  const partial = err as PartialRefreshApplyError;
  const rawSummary = readOwnPropStrict(partial, 'summary');
  const summary = redactSecrets(
    typeof rawSummary === 'string' && rawSummary.length > 0 ? rawSummary : partial,
    secrets
  );
  const rawWritten = readOwnPropStrict(partial, 'writtenSoFar');
  const writtenSoFar: string[] = [];
  for (const entry of snapshotAuditLines(rawWritten)) {
    const cleaned = redactAuditLine(entry, secrets);
    if (cleaned.length > 0) {
      writtenSoFar.push(cleaned);
    }
  }
  return { summary, writtenSoFar };
}

export function formatErrorMessage(
  err: unknown,
  env: unknown = typeof process !== 'undefined' ? process.env : undefined
): string {
  const partialAudit = extractPartialApplyAudit(err, env);
  if (partialAudit !== null) {
    return partialAudit.writtenSoFar.length > 0
      ? `${partialAudit.summary}\nwritten so far:\n  ${partialAudit.writtenSoFar.join('\n  ')}`
      : partialAudit.summary;
  }
  return redactSecrets(err, collectEnvSecrets(env));
}

function sanitizeErrorText(
  value: unknown,
  maxUnits = 500,
  extraSecrets?: readonly (string | undefined)[]
): string {
  if (typeof value !== 'string') return '';
  const secrets =
    extraSecrets !== undefined
      ? extraSecrets
      : collectEnvSecrets(typeof process !== 'undefined' ? process.env : undefined);
  const redacted = redactSecretPatterns(value, secrets);
  return sliceUtf16WellFormed(redacted, maxUnits).trimEnd();
}

function safeThrownErrorMessage(
  err: unknown,
  extraSecrets?: readonly (string | undefined)[]
): string {
  const secrets =
    extraSecrets !== undefined
      ? extraSecrets
      : collectEnvSecrets(typeof process !== 'undefined' ? process.env : undefined);
  return redactSecrets(err, secrets);
}

function readSupabaseErrorMessage(
  rawError: unknown,
  extraSecrets?: readonly (string | undefined)[]
): string | null {
  if (rawError === undefined || rawError === null) return null;
  if (rawError === OWN_PROP_THREW) return 'PostgREST response error getter threw';
  if (rawError === OWN_PROP_WRITE_ONLY) return 'PostgREST response error is a write-only accessor';
  if (typeof rawError === 'string') {
    return sanitizeErrorText(rawError, 500, extraSecrets) || 'unknown error';
  }
  if (typeof rawError !== 'object' || safeIsArray(rawError)) {
    return 'unknown error';
  }
  const message = sanitizeErrorText(ownProp(rawError, 'message'), 500, extraSecrets);
  const rawCode = ownProp(rawError, 'code');
  const code =
    typeof rawCode === 'string'
      ? sanitizeErrorText(rawCode, 100, extraSecrets)
      : typeof rawCode === 'number' && Number.isFinite(rawCode)
        ? String(Object.is(rawCode, -0) ? 0 : rawCode)
        : '';
  const details = sanitizeErrorText(ownProp(rawError, 'details'), 500, extraSecrets);
  const hint = sanitizeErrorText(ownProp(rawError, 'hint'), 500, extraSecrets);

  const parts = [
    message,
    code ? `code ${code}` : '',
    details ? `details: ${details}` : '',
    hint ? `hint: ${hint}` : '',
  ].filter(Boolean);
  if (parts.length > 0) {
    return sliceUtf16WellFormed(parts.join('; '), 500).trimEnd() || 'unknown error';
  }
  return 'unknown error';
}

type PostgrestStatusValidation =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false; readonly problem: string };

function validatePostgrestStatus(envelope: Record<string, unknown>): PostgrestStatusValidation {
  const hasStatus = hasOwnStrict(envelope, 'status');
  if (hasStatus === OWN_PROP_THREW) {
    return { ok: false, problem: 'PostgREST response status getter threw' };
  }
  if (!hasStatus) {
    return { ok: true, status: undefined };
  }
  const rawStatus = readOwnPropStrict(envelope, 'status');
  if (rawStatus === undefined) {
    return { ok: true, status: undefined };
  }
  if (isUnreadableProp(rawStatus)) {
    return { ok: false, problem: 'PostgREST response status getter threw' };
  }
  if (typeof rawStatus !== 'number' || !Number.isInteger(rawStatus) || Object.is(rawStatus, -0)) {
    const described = Object.is(rawStatus, -0)
      ? '-0'
      : typeof rawStatus === 'number'
        ? String(rawStatus)
        : rawStatus === null
          ? 'null'
          : typeof rawStatus;
    return { ok: false, problem: `PostgREST returned invalid HTTP status (${described})` };
  }
  if (rawStatus < 200 || rawStatus >= 300 || rawStatus === 204 || rawStatus === 205) {
    return { ok: false, problem: `PostgREST returned HTTP status ${rawStatus}` };
  }
  return { ok: true, status: rawStatus };
}

type SupabaseParsedResponse =
  | { readonly rows: Record<string, unknown>[]; readonly errorMessage: null }
  | {
      readonly rows: null;
      readonly errorMessage: string;
      readonly isMissingPlaceIdColumn?: boolean;
    };

function readSupabaseResponse(
  raw: unknown,
  options: {
    readonly maxRows: number;
    readonly extraSecrets?: readonly (string | undefined)[];
  }
): SupabaseParsedResponse {
  if (!isPlainRecord(raw)) {
    return {
      rows: null,
      errorMessage: 'PostgREST returned a malformed response envelope',
    };
  }
  const hasError = hasOwnStrict(raw, 'error');
  const hasData = hasOwnStrict(raw, 'data');
  if (hasError === OWN_PROP_THREW || hasData === OWN_PROP_THREW) {
    return {
      rows: null,
      errorMessage: 'PostgREST returned an unreadable response envelope',
    };
  }
  const rawError = hasError ? readOwnPropStrict(raw, 'error') : undefined;
  const errorMessage = readSupabaseErrorMessage(rawError, options.extraSecrets);
  if (errorMessage !== null) {
    const hasStatus = hasOwnStrict(raw, 'status');
    const rawStatus =
      hasStatus === OWN_PROP_THREW
        ? OWN_PROP_THREW
        : hasStatus
          ? readOwnPropStrict(raw, 'status')
          : undefined;
    if (isUnreadableProp(rawStatus)) {
      return {
        rows: null,
        errorMessage: 'PostgREST response status getter threw',
      };
    }
    const isNonOutageStatus = rawStatus === undefined || rawStatus === 400;
    const isMissingPlaceIdColumn =
      !isUnreadableProp(rawError) &&
      isNonOutageStatus &&
      /google_place_id/.test(errorMessage) &&
      /exist|column/i.test(errorMessage);
    return { rows: null, errorMessage, isMissingPlaceIdColumn };
  }

  const statusResult = validatePostgrestStatus(raw);
  if (!statusResult.ok) {
    return { rows: null, errorMessage: statusResult.problem };
  }

  if (!hasData && !hasError) {
    return {
      rows: null,
      errorMessage: 'PostgREST returned an empty response envelope',
    };
  }

  const rawData = hasData ? readOwnPropStrict(raw, 'data') : undefined;
  if (isUnreadableProp(rawData)) {
    return {
      rows: null,
      errorMessage: 'PostgREST response data getter threw',
    };
  }

  if (rawError === undefined && rawData === undefined) {
    return {
      rows: null,
      errorMessage: 'PostgREST returned an empty response envelope',
    };
  }

  if (!hasData || rawData === undefined) {
    return {
      rows: null,
      errorMessage: 'PostgREST returned a response without data',
    };
  }

  if (!isPlainArray(rawData)) {
    return {
      rows: null,
      errorMessage: 'PostgREST returned non-array data',
    };
  }

  let rawLength: unknown;
  try {
    rawLength = rawData.length;
  } catch {
    return {
      rows: null,
      errorMessage: 'PostgREST returned unreadable array data',
    };
  }
  if (
    typeof rawLength !== 'number' ||
    !Number.isSafeInteger(rawLength) ||
    rawLength < 0 ||
    Object.is(rawLength, -0)
  ) {
    return {
      rows: null,
      errorMessage: 'PostgREST returned unreadable array data',
    };
  }
  if (rawLength > options.maxRows) {
    return {
      rows: null,
      errorMessage: `PostgREST returned array data exceeding maximum length (${options.maxRows})`,
    };
  }

  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    const indexKey = String(i);
    const hasIndex = hasOwnStrict(rawData, indexKey);
    if (hasIndex === OWN_PROP_THREW) {
      return {
        rows: null,
        errorMessage: `PostgREST returned an unreadable row at index ${i}`,
      };
    }
    if (!hasIndex) {
      return {
        rows: null,
        errorMessage: `PostgREST returned a sparse array at index ${i}`,
      };
    }
    let item: unknown;
    try {
      item = rawData[i];
    } catch {
      return {
        rows: null,
        errorMessage: `PostgREST returned an unreadable row at index ${i}`,
      };
    }
    if (!isPlainRecord(item)) {
      return {
        rows: null,
        errorMessage: `PostgREST returned a malformed row at index ${i}`,
      };
    }
    const safeRow = snapshotPlainRow(item);
    if (safeRow === null) {
      return {
        rows: null,
        errorMessage: `PostgREST returned an unreadable row at index ${i}`,
      };
    }
    rows.push(safeRow);
  }

  return { rows, errorMessage: null };
}

function readHttpResponseStatus(response: unknown): number | null {
  if (typeof response !== 'object' || response === null || safeIsArray(response)) {
    return null;
  }
  let rawStatus: unknown;
  try {
    rawStatus = (response as { status?: unknown }).status;
  } catch {
    return null;
  }
  if (
    typeof rawStatus !== 'number' ||
    !Number.isInteger(rawStatus) ||
    Object.is(rawStatus, -0) ||
    rawStatus < 100 ||
    rawStatus > 599
  ) {
    return null;
  }
  return rawStatus;
}

function isValidOkFlag(response: unknown): boolean {
  if (typeof response !== 'object' || response === null || safeIsArray(response)) {
    return false;
  }
  try {
    if (!('ok' in response)) return true;
    const rawOk = (response as { ok?: unknown }).ok;
    return rawOk === undefined || rawOk === true;
  } catch {
    return false;
  }
}

function extractMasterProductRecord(
  rawMasterProducts: unknown,
  rowIndex: number,
  masterId: string
): Record<string, unknown> {
  if (isPlainRecord(rawMasterProducts)) {
    const snapped = snapshotPlainRow(rawMasterProducts);
    if (snapped === null) {
      throw new Error(
        `place read failed: PostgREST returned unreadable master_products at index ${rowIndex} for master_id ${masterId}`
      );
    }
    return snapped;
  }
  if (isPlainArray(rawMasterProducts)) {
    let rawLength: unknown;
    try {
      rawLength = rawMasterProducts.length;
    } catch {
      throw new Error(
        `place read failed: PostgREST returned unreadable master_products array at index ${rowIndex} for master_id ${masterId}`
      );
    }
    if (
      typeof rawLength !== 'number' ||
      !Number.isSafeInteger(rawLength) ||
      Object.is(rawLength, -0) ||
      rawLength !== 1
    ) {
      throw new Error(
        `place read failed: PostgREST returned malformed master_products array at index ${rowIndex} for master_id ${masterId}`
      );
    }
    const hasZero = hasOwnStrict(rawMasterProducts, '0');
    if (hasZero === OWN_PROP_THREW || !hasZero) {
      throw new Error(
        `place read failed: PostgREST returned sparse or unreadable master_products array at index ${rowIndex} for master_id ${masterId}`
      );
    }
    let elem: unknown;
    try {
      elem = rawMasterProducts[0];
    } catch {
      throw new Error(
        `place read failed: PostgREST returned unreadable master_products element at index ${rowIndex} for master_id ${masterId}`
      );
    }
    if (!isPlainRecord(elem)) {
      throw new Error(
        `place read failed: PostgREST returned malformed master_products element at index ${rowIndex} for master_id ${masterId}`
      );
    }
    const snapped = snapshotPlainRow(elem);
    if (snapped === null) {
      throw new Error(
        `place read failed: PostgREST returned unreadable master_products element at index ${rowIndex} for master_id ${masterId}`
      );
    }
    return snapped;
  }
  throw new Error(
    `place read failed: PostgREST returned missing or malformed master_products at index ${rowIndex} for master_id ${masterId}`
  );
}

function parseResolvedPlaceRow(raw: Record<string, unknown>, rowIndex: number): StoredPlace {
  const masterId = readOwnSafeString(raw, 'master_id', MAX_ID_LENGTH);
  if (masterId === null) {
    throw new Error(
      `place read failed: PostgREST returned a malformed row at index ${rowIndex} (missing or invalid master_id)`
    );
  }
  const googlePlaceId = readOwnSafeString(raw, 'google_place_id', MAX_GOOGLE_PLACE_ID_LENGTH);
  if (googlePlaceId === null) {
    throw new Error(
      `place read failed: PostgREST returned a malformed row at index ${rowIndex} for master_id ${masterId} (missing or invalid google_place_id)`
    );
  }
  const rawLat = ownProp(raw, 'geo_lat');
  const rawLng = ownProp(raw, 'geo_lng');
  if (
    typeof rawLat !== 'number' ||
    !Number.isFinite(rawLat) ||
    rawLat < -90 ||
    rawLat > 90 ||
    typeof rawLng !== 'number' ||
    !Number.isFinite(rawLng) ||
    rawLng < -180 ||
    rawLng > 180
  ) {
    throw new Error(
      `place read failed: PostgREST returned a malformed row at index ${rowIndex} for master_id ${masterId} (invalid geo_lat or geo_lng)`
    );
  }
  const lat = Object.is(rawLat, -0) ? 0 : rawLat;
  const lng = Object.is(rawLng, -0) ? 0 : rawLng;

  const hasAddress = hasOwnStrict(raw, 'address');
  const rawAddress = hasAddress === true ? ownProp(raw, 'address') : undefined;
  let address: string | null;
  if (rawAddress === null) {
    address = null;
  } else if (
    typeof rawAddress === 'string' &&
    rawAddress.length <= MAX_ADDRESS_LENGTH &&
    !rawAddress.includes('\0')
  ) {
    address = rawAddress;
  } else {
    throw new Error(
      `place read failed: PostgREST returned a malformed row at index ${rowIndex} for master_id ${masterId} (invalid address)`
    );
  }

  const master = extractMasterProductRecord(ownProp(raw, 'master_products'), rowIndex, masterId);
  const modelKey = readOwnSafeString(master, 'model_key', MAX_MODEL_KEY_LENGTH);
  if (modelKey === null) {
    throw new Error(
      `place read failed: PostgREST returned a malformed master_products at index ${rowIndex} for master_id ${masterId} (missing or invalid model_key)`
    );
  }
  const name = readOwnSafeString(master, 'name', MAX_NAME_LENGTH);
  if (name === null) {
    throw new Error(
      `place read failed: PostgREST returned a malformed master_products at index ${rowIndex} for master_id ${masterId} (missing or invalid name)`
    );
  }
  const rawStatus = ownProp(master, 'status');
  if (rawStatus !== undefined && rawStatus !== 'published') {
    throw new Error(
      `place read failed: PostgREST returned unexpected master_products.status at index ${rowIndex} for master_id ${masterId}`
    );
  }
  const rawEntityType = ownProp(master, 'entity_type');
  if (rawEntityType !== undefined && rawEntityType !== 'place') {
    throw new Error(
      `place read failed: PostgREST returned unexpected master_products.entity_type at index ${rowIndex} for master_id ${masterId}`
    );
  }

  return {
    masterId,
    modelKey,
    name,
    address,
    lat,
    lng,
    googlePlaceId,
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Arguments                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export interface RefreshArgs {
  readonly apply: boolean;
  readonly expect?: number;
  readonly only?: readonly string[];
  readonly maxCalls: number;
}

function validateOnlyModelKey(rawKey: unknown, sourceLabel: string): string {
  if (typeof rawKey !== 'string') {
    throw new Error(`${sourceLabel} contains a non-string model_key`);
  }
  if (
    rawKey.length === 0 ||
    rawKey.length > MAX_MODEL_KEY_LENGTH ||
    /\p{Cc}/u.test(rawKey) ||
    hasLoneSurrogate(rawKey) ||
    isUnsafeObjectKey(rawKey) ||
    !ONLY_MODEL_KEY_PATTERN.test(rawKey)
  ) {
    throw new Error(`${sourceLabel} contains a malformed model_key`);
  }
  return rawKey;
}

function validateRefreshArgs(args: unknown): RefreshArgs {
  if (!isPlainRecord(args)) {
    throw new Error('refreshGooglePlaceIds requires a plain args object');
  }
  const unsafeArgsKey = hasUnsafeOwnKey(args);
  if (unsafeArgsKey === OWN_PROP_THREW || unsafeArgsKey) {
    throw new Error('refreshGooglePlaceIds args contains an unsafe property key');
  }

  const rawApply = readOwnPropStrict(args, 'apply');
  if (isUnreadableProp(rawApply) || typeof rawApply !== 'boolean') {
    throw new Error('refreshGooglePlaceIds requires args.apply to be a boolean');
  }

  const rawExpect = readOwnPropStrict(args, 'expect');
  if (isUnreadableProp(rawExpect)) {
    throw new Error('refreshGooglePlaceIds received unreadable args.expect');
  }
  if (
    rawExpect !== undefined &&
    (typeof rawExpect !== 'number' ||
      Object.is(rawExpect, -0) ||
      !Number.isSafeInteger(rawExpect) ||
      rawExpect < 0)
  ) {
    throw new Error('refreshGooglePlaceIds requires args.expect to be a non-negative safe integer');
  }
  if (rawApply && rawExpect === undefined) {
    throw new Error('--apply needs --expect <ids to change>');
  }
  if (!rawApply && rawExpect !== undefined) {
    throw new Error('--expect only goes with --apply');
  }

  const rawMaxCalls = readOwnPropStrict(args, 'maxCalls');
  if (isUnreadableProp(rawMaxCalls)) {
    throw new Error('refreshGooglePlaceIds received unreadable args.maxCalls');
  }
  if (
    typeof rawMaxCalls !== 'number' ||
    Object.is(rawMaxCalls, -0) ||
    !Number.isSafeInteger(rawMaxCalls) ||
    rawMaxCalls < 1
  ) {
    throw new Error('refreshGooglePlaceIds requires args.maxCalls to be a positive safe integer');
  }

  const rawOnly = readOwnPropStrict(args, 'only');
  if (isUnreadableProp(rawOnly)) {
    throw new Error('refreshGooglePlaceIds received unreadable args.only');
  }
  let validatedOnly: string[] | undefined;
  if (rawOnly !== undefined) {
    if (!isPlainArray(rawOnly)) {
      throw new Error('refreshGooglePlaceIds requires args.only to be a plain array of model keys');
    }
    let onlyLen: unknown;
    try {
      onlyLen = rawOnly.length;
    } catch {
      throw new Error('refreshGooglePlaceIds received unreadable args.only length');
    }
    if (
      typeof onlyLen !== 'number' ||
      Object.is(onlyLen, -0) ||
      !Number.isSafeInteger(onlyLen) ||
      onlyLen < 0 ||
      onlyLen > MAX_ONLY_KEYS
    ) {
      throw new Error(`--only length is invalid or exceeds limit (${MAX_ONLY_KEYS})`);
    }
    if (onlyLen === 0) {
      throw new Error('--only names no place');
    }
    const seen = new Set<string>();
    const out: string[] = [];
    for (let i = 0; i < onlyLen; i += 1) {
      const present = hasOwnStrict(rawOnly, String(i));
      if (present === OWN_PROP_THREW || !present) {
        throw new Error(`--only contains a missing or unreadable entry at index ${i}`);
      }
      const entry = readOwnArrayElementStrict(rawOnly, i);
      if (isUnreadableProp(entry)) {
        throw new Error(`--only entry at index ${i} could not be read`);
      }
      const safeKey = validateOnlyModelKey(entry, '--only');
      if (!seen.has(safeKey)) {
        seen.add(safeKey);
        out.push(safeKey);
      }
    }
    validatedOnly = out;
  }

  return {
    apply: rawApply,
    maxCalls: rawMaxCalls,
    ...(rawExpect !== undefined ? { expect: rawExpect } : {}),
    ...(validatedOnly !== undefined ? { only: validatedOnly } : {}),
  };
}

export function parseRefreshArgs(argv: readonly string[]): RefreshArgs {
  if (!isPlainArray(argv)) {
    throw new Error('argv must be a plain array of strings');
  }
  let argvLen: unknown;
  try {
    argvLen = argv.length;
  } catch {
    throw new Error('argv length is unreadable');
  }
  if (
    typeof argvLen !== 'number' ||
    Object.is(argvLen, -0) ||
    !Number.isSafeInteger(argvLen) ||
    argvLen < 0 ||
    argvLen > MAX_CLI_ARGS
  ) {
    throw new Error(`argv length is invalid or exceeds limit (${MAX_CLI_ARGS})`);
  }
  const safeArgv: string[] = [];
  for (let i = 0; i < argvLen; i += 1) {
    const present = hasOwnStrict(argv, String(i));
    if (present === OWN_PROP_THREW || !present) {
      throw new Error(`argv contains a missing or unreadable element at index ${i}`);
    }
    const item = readOwnArrayElementStrict(argv, i);
    if (isUnreadableProp(item) || typeof item !== 'string') {
      throw new Error(`argv element at index ${i} must be a string`);
    }
    if (item.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(item) || hasLoneSurrogate(item)) {
      throw new Error(
        `argv element at index ${i} is too long or holds a control character or lone surrogate`
      );
    }
    safeArgv.push(item);
  }

  const flags = new Set<string>();
  const values = new Map<string, string>();
  const valued = new Set(['--expect', '--only', '--max-calls']);
  for (let i = 0; i < safeArgv.length; i++) {
    const arg = safeArgv[i]!;
    if (arg === '--apply') {
      if (flags.has(arg)) throw new Error(`${arg} is repeated`);
      flags.add(arg);
    } else if (valued.has(arg)) {
      const value = safeArgv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      if (values.has(arg)) throw new Error(`${arg} is repeated`);
      values.set(arg, value);
      i++;
    } else {
      throw new Error(`unknown or malformed argument ${JSON.stringify(arg)}`);
    }
  }
  const whole = (flag: string, raw: string): number => {
    if (!/^\d+$/.test(raw)) {
      throw new Error(`${flag} needs a whole number, got ${JSON.stringify(raw)}`);
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || Object.is(parsed, -0)) {
      throw new Error(`${flag} needs a whole number, got ${JSON.stringify(raw)}`);
    }
    return parsed;
  };
  const apply = flags.has('--apply');
  const expect = values.has('--expect') ? whole('--expect', values.get('--expect')!) : undefined;
  if (apply && expect === undefined) throw new Error('--apply needs --expect <ids to change>');
  if (!apply && expect !== undefined) throw new Error('--expect only goes with --apply');
  const maxCalls = values.has('--max-calls')
    ? whole('--max-calls', values.get('--max-calls')!)
    : DEFAULT_MAX_CALLS;
  if (maxCalls < 1) throw new Error('--max-calls needs at least 1');
  const onlyRaw = values.get('--only');
  let only: string[] | undefined;
  if (onlyRaw !== undefined) {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const part of onlyRaw.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const safeKey = validateOnlyModelKey(trimmed, '--only');
      if (!seen.has(safeKey)) {
        seen.add(safeKey);
        if (seen.size > MAX_ONLY_KEYS) {
          throw new Error(
            `--only names more than ${MAX_ONLY_KEYS} places; at most ${MAX_ONLY_KEYS} per run`
          );
        }
        out.push(safeKey);
      }
    }
    if (out.length === 0) throw new Error('--only names no place');
    only = out;
  }
  return {
    apply,
    maxCalls,
    ...(expect !== undefined ? { expect } : {}),
    ...(only !== undefined ? { only } : {}),
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Google Place Details (New), id only                                                        */
/* ------------------------------------------------------------------------------------------ */

export interface StoredPlace extends PlaceRow {
  readonly googlePlaceId: string;
}

export type IdCheck =
  | { readonly kind: 'same' }
  | { readonly kind: 'moved'; readonly id: string }
  | { readonly kind: 'gone' };

export type CheckFn = (googlePlaceId: string) => Promise<IdCheck>;

export type GoogleIdCheckOptions = GoogleSearchOptions;

function validateGooglePlacesApiKey(rawKey: unknown): string {
  if (typeof rawKey !== 'string') {
    throw new Error(
      'GOOGLE_PLACES_SERVER_KEY must be a non-empty string without control characters or lone surrogates.'
    );
  }
  if (
    rawKey.length > MAX_ENV_CREDENTIAL_LENGTH ||
    /\p{Cc}/u.test(rawKey) ||
    hasLoneSurrogate(rawKey)
  ) {
    throw new Error(
      'GOOGLE_PLACES_SERVER_KEY must be a non-empty string without control characters or lone surrogates.'
    );
  }
  const trimmed = rawKey.trim();
  if (trimmed.length === 0 || /\s/u.test(trimmed) || /[^\x21-\x7e]/.test(trimmed)) {
    throw new Error(
      'GOOGLE_PLACES_SERVER_KEY must be a non-empty printable ASCII key without whitespace.'
    );
  }
  return trimmed;
}

function validateGooglePlaceId(rawId: unknown): string {
  if (
    typeof rawId !== 'string' ||
    rawId.length === 0 ||
    rawId.length > MAX_GOOGLE_PLACE_ID_LENGTH ||
    hasLoneSurrogate(rawId) ||
    !PLACE_ID_RE.test(rawId)
  ) {
    throw new Error('Google Place Details requires a valid googlePlaceId');
  }
  return rawId;
}

/** A Place Details call that asks for the `id` field only, the free IDs-only tier. */
export function createGoogleIdCheck(
  key: string,
  fetchImpl: typeof fetch = fetch,
  options: GoogleIdCheckOptions = {}
): CheckFn {
  const safeKey = validateGooglePlacesApiKey(key);
  const minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_REQUEST_INTERVAL_MS;
  const retry429DelaysMs = options.retry429DelaysMs ?? DEFAULT_RETRY_429_DELAYS_MS;
  const timeoutMs =
    typeof options.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.max(1, Math.min(Math.trunc(options.timeoutMs), DETAILS_TIMEOUT_MS))
      : DETAILS_TIMEOUT_MS;
  const nowFn = options.now ?? (() => Date.now());
  const sleepFn = options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  let nextAllowedAt = 0;

  const waitForSlot = async (minDelayMs = 0): Promise<void> => {
    const now = nowFn();
    const earliest = now + Math.max(0, minDelayMs);
    const scheduledAt = minIntervalMs > 0 ? Math.max(earliest, nextAllowedAt) : earliest;
    if (minIntervalMs > 0) {
      nextAllowedAt = scheduledAt + minIntervalMs;
    }
    const waitMs = scheduledAt - now;
    if (waitMs > 0) await sleepFn(waitMs);
  };

  return async googlePlaceId => {
    const safePlaceId = validateGooglePlaceId(googlePlaceId);
    const url = `${DETAILS_URL}${encodeURIComponent(safePlaceId)}`;
    for (let attempt = 0; ; attempt++) {
      if (attempt === 0) {
        await waitForSlot();
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let retryDelayMs: number | undefined;
      try {
        const response = await fetchImpl(url, {
          method: 'GET',
          headers: { 'X-Goog-Api-Key': safeKey, 'X-Goog-FieldMask': 'id' },
          redirect: 'error',
          signal: controller.signal,
        });
        const status = readHttpResponseStatus(response);
        if (status === null) {
          releaseBoundedResponseBody(response);
          throw new Error('Google returned an invalid HTTP response');
        }
        if (status === 429) {
          releaseBoundedResponseBody(response);
          retryDelayMs = retry429DelaysMs[attempt];
          if (retryDelayMs === undefined) {
            throw new GoogleStopError('Google answered 429: quota, key or permission');
          }
        } else if (status === 401 || status === 403) {
          releaseBoundedResponseBody(response);
          throw new GoogleStopError(`Google answered ${status}: quota, key or permission`);
        } else if (status === 404) {
          // Only Google's own NOT_FOUND counts as gone: a proxy or edge 404 must not trigger a re-search.
          let body: unknown = null;
          try {
            body = await readBoundedJsonValue(response, {
              maxBytes: MAX_GOOGLE_PLACE_DETAILS_BYTES,
              signal: controller.signal,
            });
          } catch (err) {
            if (
              err instanceof BoundedBodyLimitError ||
              isAbortError(err) ||
              controller.signal.aborted
            ) {
              throw err;
            }
            body = null;
          }
          const rawErrObj = isPlainRecord(body) ? readOwnPropStrict(body, 'error') : undefined;
          const errObj = isPlainRecord(rawErrObj) ? rawErrObj : null;
          const errStatus = errObj ? readOwnPropStrict(errObj, 'status') : undefined;
          if (errStatus === 'NOT_FOUND') {
            return { kind: 'gone' };
          }
          throw new Error('Google answered 404 without NOT_FOUND');
        } else if (status !== 200) {
          releaseBoundedResponseBody(response);
          throw new Error(`Google answered ${status}`);
        } else {
          if (!isValidOkFlag(response)) {
            releaseBoundedResponseBody(response);
            throw new Error('Google returned an invalid HTTP response');
          }
          const body = await readBoundedJsonValue(response, {
            maxBytes: MAX_GOOGLE_PLACE_DETAILS_BYTES,
            signal: controller.signal,
          });
          const rawId = isPlainRecord(body) ? readOwnPropStrict(body, 'id') : undefined;
          if (typeof rawId !== 'string' || !PLACE_ID_RE.test(rawId)) {
            throw new Error('Google answered without a usable id');
          }
          return rawId === safePlaceId ? { kind: 'same' } : { kind: 'moved', id: rawId };
        }
      } finally {
        clearTimeout(timer);
      }
      await waitForSlot(retryDelayMs);
    }
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Store                                                                                      */
/* ------------------------------------------------------------------------------------------ */

export interface PlaceIdRefreshStore {
  /** Published places that hold a Google place id; throws when the column is missing. */
  listResolved(only?: readonly string[]): Promise<readonly StoredPlace[]>;
  /** Sets `next` where the row still holds `previous`; true when a row changed. `null` clears it. */
  swapPlaceId(masterId: string, previous: string, next: string | null): Promise<boolean>;
}

function createSupabaseRefreshStoreInternal(
  client: RateSupabaseClient,
  extraSecrets?: readonly (string | undefined)[]
): PlaceIdRefreshStore {
  return {
    async listResolved(only) {
      if (only && only.length === 0) return [];
      const keyChunks: ReadonlyArray<readonly string[] | undefined> = only
        ? (() => {
            const uniqueKeys = [...new Set(only)];
            const chunks: string[][] = [];
            for (let i = 0; i < uniqueKeys.length; i += DB_IN_CHUNK_SIZE) {
              chunks.push(uniqueKeys.slice(i, i + DB_IN_CHUNK_SIZE));
            }
            return chunks;
          })()
        : [undefined];
      const byMasterId = new Map<string, StoredPlace>();
      for (const keyChunk of keyChunks) {
        const seenInChunk = new Set<string>();
        for (let pageIndex = 0, from = 0; ; pageIndex += 1, from += PAGE_SIZE) {
          if (pageIndex >= MAX_REFRESH_PAGES) {
            throw new Error(
              `place read failed: exceeded maximum pagination limit (${MAX_REFRESH_PAGES} pages)`
            );
          }
          let query: unknown = callClientMethod(client, 'from', 'place_details');
          query = callClientMethod(
            query,
            'select',
            'master_id, address, geo_lat, geo_lng, google_place_id, master_products!inner(model_key, name, status, entity_type)'
          );
          query = callClientMethod(query, 'not', 'google_place_id', 'is', null);
          query = callClientMethod(query, 'not', 'geo_lat', 'is', null);
          query = callClientMethod(query, 'not', 'geo_lng', 'is', null);
          query = callClientMethod(query, 'eq', 'master_products.status', 'published');
          query = callClientMethod(query, 'eq', 'master_products.entity_type', 'place');
          query = callClientMethod(query, 'order', 'master_id');
          query = callClientMethod(query, 'range', from, from + PAGE_SIZE - 1);
          if (keyChunk) {
            query = callClientMethod(query, 'in', 'master_products.model_key', [...keyChunk]);
          }
          const { raw } = await awaitQueryResult(query);
          const parsed = readSupabaseResponse(raw, { maxRows: PAGE_SIZE, extraSecrets });
          if (parsed.errorMessage !== null) {
            if (parsed.isMissingPlaceIdColumn) {
              throw new Error(
                'rate.place_details.google_place_id does not exist: the DOS-Me migration is not applied here'
              );
            }
            throw new Error(`place read failed: ${parsed.errorMessage}`);
          }
          const seenInPage = new Set<string>();
          let newlySeen = 0;
          for (let i = 0; i < parsed.rows.length; i += 1) {
            const place = parseResolvedPlaceRow(parsed.rows[i]!, i);
            if (seenInPage.has(place.masterId)) {
              throw new Error(
                `place read failed: PostgREST returned duplicate master_id ${place.masterId} on page ${pageIndex}`
              );
            }
            seenInPage.add(place.masterId);
            if (!seenInChunk.has(place.masterId)) {
              seenInChunk.add(place.masterId);
              newlySeen += 1;
            }
            if (!byMasterId.has(place.masterId)) {
              byMasterId.set(place.masterId, place);
            }
          }
          if (parsed.rows.length < PAGE_SIZE) break;
          if (newlySeen === 0) {
            throw new Error(
              `place read failed: PostgREST pagination stalled (full page ${pageIndex} yielded 0 new rows)`
            );
          }
        }
      }
      const rows = [...byMasterId.values()];
      if (keyChunks.length > 1) {
        rows.sort((a, b) => (a.masterId < b.masterId ? -1 : a.masterId > b.masterId ? 1 : 0));
      }
      return rows;
    },
    async swapPlaceId(masterId, previous, next) {
      if (!isSafeStringValue(masterId, MAX_ID_LENGTH)) {
        throw new Error('place id write failed: invalid masterId');
      }
      if (
        typeof previous !== 'string' ||
        previous.length === 0 ||
        previous.length > MAX_GOOGLE_PLACE_ID_LENGTH ||
        hasLoneSurrogate(previous) ||
        !PLACE_ID_RE.test(previous)
      ) {
        throw new Error('place id write failed: invalid previous googlePlaceId');
      }
      if (
        next !== null &&
        (typeof next !== 'string' ||
          next.length === 0 ||
          next.length > MAX_GOOGLE_PLACE_ID_LENGTH ||
          hasLoneSurrogate(next) ||
          !PLACE_ID_RE.test(next))
      ) {
        throw new Error('place id write failed: invalid next googlePlaceId');
      }
      let query: unknown = callClientMethod(client, 'from', 'place_details');
      query = callClientMethod(query, 'update', { google_place_id: next });
      query = callClientMethod(query, 'eq', 'master_id', masterId);
      query = callClientMethod(query, 'eq', 'google_place_id', previous);
      query = callClientMethod(query, 'select', 'master_id');
      const { raw } = await awaitQueryResult(query);
      const parsed = readSupabaseResponse(raw, { maxRows: PAGE_SIZE, extraSecrets });
      if (parsed.errorMessage !== null) {
        throw new Error(`place id write failed: ${parsed.errorMessage}`);
      }
      if (parsed.rows.length === 0) return false;
      if (parsed.rows.length > 1) {
        throw new Error(
          `place id write failed: PostgREST updated ${parsed.rows.length} rows for master_id ${masterId} (expected at most 1)`
        );
      }
      const returnedMasterId = readOwnSafeString(parsed.rows[0], 'master_id', MAX_ID_LENGTH);
      if (returnedMasterId === null) {
        throw new Error(
          'place id write failed: PostgREST returned a malformed updated row (missing or invalid master_id)'
        );
      }
      if (returnedMasterId !== masterId) {
        throw new Error(
          `place id write failed: PostgREST updated unexpected master_id ${returnedMasterId} (expected ${masterId})`
        );
      }
      return true;
    },
  };
}

export function createSupabaseRefreshStore(client: RateSupabaseClient): PlaceIdRefreshStore {
  return createSupabaseRefreshStoreInternal(client);
}

/* ------------------------------------------------------------------------------------------ */
/* The run                                                                                    */
/* ------------------------------------------------------------------------------------------ */

export interface RefreshChange {
  readonly place: StoredPlace;
  /** The new id, or null to clear a place Google no longer knows. */
  readonly next: string | null;
  readonly why: 'moved' | 'gone-rematched' | 'gone-cleared';
}

export interface RefreshPlan {
  readonly considered: number;
  readonly calls: number;
  readonly unchanged: number;
  readonly changes: readonly RefreshChange[];
  readonly ambiguous: readonly { readonly place: StoredPlace; readonly ids: readonly string[] }[];
  readonly failed: readonly { readonly place: StoredPlace; readonly reason: string }[];
  readonly stoppedEarly: string | null;
}

export interface RefreshResult {
  readonly dryRun: boolean;
  readonly plan: RefreshPlan;
  readonly written: number;
  readonly skipped: readonly string[];
}

async function planRefreshInternal(
  store: PlaceIdRefreshStore,
  check: CheckFn,
  search: SearchFn,
  safeArgs: RefreshArgs,
  extraSecrets?: readonly (string | undefined)[]
): Promise<RefreshPlan> {
  const places = await store.listResolved(safeArgs.only);
  if (safeArgs.only) {
    const found = new Set(places.map(p => p.modelKey));
    const unknown = safeArgs.only.filter(key => !found.has(key));
    if (unknown.length > 0) {
      throw new Error(
        `--only names no published place with a Google place id: ${unknown.join(', ')}`
      );
    }
  }
  const changes: RefreshChange[] = [];
  const ambiguous: Array<RefreshPlan['ambiguous'][number]> = [];
  const failed: Array<RefreshPlan['failed'][number]> = [];
  let unchanged = 0;
  let calls = 0;
  let stoppedEarly: string | null = null;
  let next = 0;
  /** Counts one Google call, or stops the run when the cap is spent. */
  const spend = (): boolean => {
    if (stoppedEarly !== null) return false;
    if (calls >= safeArgs.maxCalls) {
      stoppedEarly = `--max-calls ${safeArgs.maxCalls} reached`;
      return false;
    }
    calls++;
    return true;
  };
  const worker = async (): Promise<void> => {
    while (stoppedEarly === null) {
      const index = next++;
      const place = places[index];
      if (!place) return;
      try {
        if (!spend()) return;
        const result = await check(place.googlePlaceId);
        if (result.kind === 'same') {
          unchanged++;
        } else if (result.kind === 'moved') {
          changes.push({ place, next: result.id, why: 'moved' });
        } else {
          if (!spend()) return;
          const outcome = pickCandidate(place, await search(place));
          if (outcome.kind === 'matched') {
            if (outcome.candidate.id === place.googlePlaceId) unchanged++;
            else changes.push({ place, next: outcome.candidate.id, why: 'gone-rematched' });
          } else if (outcome.kind === 'ambiguous') {
            ambiguous.push({ place, ids: outcome.ids });
          } else {
            changes.push({ place, next: null, why: 'gone-cleared' });
          }
        }
      } catch (err) {
        if (err instanceof GoogleStopError) {
          stoppedEarly = safeThrownErrorMessage(err, extraSecrets);
          return;
        }
        failed.push({ place, reason: safeThrownErrorMessage(err, extraSecrets) });
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  const byKey = <T extends { place: StoredPlace }>(a: T, b: T) =>
    a.place.modelKey.localeCompare(b.place.modelKey);
  return {
    considered: places.length,
    calls,
    unchanged,
    changes: changes.sort(byKey),
    ambiguous: ambiguous.sort(byKey),
    failed: failed.sort(byKey),
    stoppedEarly,
  };
}

export async function planRefresh(
  store: PlaceIdRefreshStore,
  check: CheckFn,
  search: SearchFn,
  args: RefreshArgs
): Promise<RefreshPlan> {
  const safeArgs = validateRefreshArgs(args);
  return planRefreshInternal(store, check, search, safeArgs);
}

async function runRefreshInternal(
  store: PlaceIdRefreshStore,
  check: CheckFn,
  search: SearchFn,
  safeArgs: RefreshArgs,
  extraSecrets?: readonly (string | undefined)[]
): Promise<RefreshResult> {
  const plan = await planRefreshInternal(store, check, search, safeArgs, extraSecrets);
  if (!safeArgs.apply) return { dryRun: true, plan, written: 0, skipped: [] };
  if (plan.stoppedEarly) {
    throw new Error(`the run stopped early (${plan.stoppedEarly}): nothing written`);
  }
  if (safeArgs.expect !== plan.changes.length) {
    throw new Error(
      `--expect ${safeArgs.expect} does not match the ${plan.changes.length} id(s) this run would change: nothing written`
    );
  }
  let written = 0;
  const skipped: string[] = [];
  const done: string[] = [];
  for (const c of plan.changes) {
    try {
      if (await store.swapPlaceId(c.place.masterId, c.place.googlePlaceId, c.next)) {
        written++;
        done.push(`${c.place.modelKey}  ${c.place.googlePlaceId} -> ${c.next ?? '(cleared)'}`);
      } else skipped.push(`${c.place.modelKey} (changed since the plan)`);
    } catch (err) {
      // The old ids of the rows already written (and the in-flight failing row, which may have
      // committed on the server before the transport failed) exist nowhere else: keep them all.
      const base = safeThrownErrorMessage(err, extraSecrets);
      const rawSummary = `after ${written} id(s) written; stopped at ${c.place.modelKey}: ${base}`;
      const summary = sliceUtf16WellFormed(rawSummary, 500).trimEnd();
      const unconfirmedLine = `UNCONFIRMED (write threw; verify DB): ${c.place.modelKey}  ${c.place.googlePlaceId} -> ${c.next ?? '(cleared)'}`;
      const auditLines = [...done, unconfirmedLine];
      throw new PartialRefreshApplyError(summary, auditLines);
    }
  }
  return { dryRun: false, plan, written, skipped };
}

export async function runRefresh(
  store: PlaceIdRefreshStore,
  check: CheckFn,
  search: SearchFn,
  args: RefreshArgs
): Promise<RefreshResult> {
  const safeArgs = validateRefreshArgs(args);
  return runRefreshInternal(store, check, search, safeArgs);
}

/** One line per change with the old and the new id: the only record once an apply has run. */
export function formatChangeAudit(plan: RefreshPlan): string[] {
  return plan.changes.map(
    c => `${c.place.modelKey}  ${c.place.googlePlaceId} -> ${c.next ?? '(cleared)'}  ${c.why}`
  );
}

export function formatRefreshPlan(plan: RefreshPlan): string {
  const replaced = plan.changes.filter(c => c.next !== null).length;
  const cleared = plan.changes.length - replaced;
  const lines = [
    `places with a Google place id: ${plan.considered}; Google calls: ${plan.calls}`,
    `unchanged: ${plan.unchanged}; to replace: ${replaced}; to clear: ${cleared}; ambiguous: ${plan.ambiguous.length}; failed: ${plan.failed.length}`,
  ];
  if (plan.stoppedEarly) lines.push(`STOPPED EARLY: ${plan.stoppedEarly}`);
  for (const c of plan.changes.slice(0, MAX_SAMPLES)) {
    lines.push(
      `  ${c.next === null ? '-' : '~'} ${c.place.modelKey}  ${c.place.name}  ${c.place.googlePlaceId} -> ${c.next ?? '(cleared)'}  ${c.why}`
    );
  }
  for (const a of plan.ambiguous.slice(0, MAX_SAMPLES)) {
    lines.push(`  ? ambiguous: ${a.place.modelKey}  ${a.place.name}  (${a.ids.length} candidates)`);
  }
  for (const f of plan.failed.slice(0, MAX_SAMPLES)) {
    lines.push(`  ! failed: ${f.place.modelKey}  ${f.reason}`);
  }
  if (plan.changes.length > 0) {
    lines.push(`pin these with --only: ${plan.changes.map(c => c.place.modelKey).join(',')}`);
  }
  return lines.join('\n');
}

export interface RefreshGooglePlaceIdsOptions {
  readonly createClientFn?: (
    env: Record<string, string | undefined>
  ) => Promise<RateSupabaseClient>;
  readonly createCheckFn?: (key: string) => CheckFn;
  readonly createSearchFn?: (key: string) => SearchFn;
}

function readOptionalOwnFunction<T extends (...args: never[]) => unknown>(
  record: Record<string, unknown>,
  key: string,
  label: string
): T | undefined {
  const value = readOwnPropStrict(record, key);
  if (isUnreadableProp(value)) {
    throw new Error(`${label} could not be read.`);
  }
  if (value === undefined) return undefined;
  if (typeof value !== 'function') {
    throw new Error(`${label} must be a function.`);
  }
  return value as T;
}

function validateEnvObject(env: unknown): Record<string, string | undefined> {
  if (!isEnvRecord(env)) {
    throw new Error('Environment must be a plain object.');
  }
  if (typeof process === 'undefined' || env !== process.env) {
    const unsafeKey = hasUnsafeOwnKey(env);
    if (unsafeKey === OWN_PROP_THREW || unsafeKey) {
      throw new Error('Environment contains an unsafe property key.');
    }
  }
  return env;
}

function readEnvVarStrict(
  env: Record<string, string | undefined>,
  key: string,
  options: {
    readonly maxLength: number;
    readonly requirePrintableAscii?: boolean;
    readonly invalidMessage?: string;
  }
): string {
  const value = readOwnPropStrict(env, key);
  if (value === OWN_PROP_THREW) {
    throw new Error(`Environment variable "${key}" could not be read.`);
  }
  if (value === OWN_PROP_WRITE_ONLY) {
    throw new Error(`Environment variable "${key}" is a write-only accessor.`);
  }
  if (value === undefined) {
    return '';
  }
  const invalidMsg =
    options.invalidMessage ??
    `Environment variable "${key}" is invalid (non-string, too long, control character, or lone surrogate).`;
  if (typeof value !== 'string') {
    throw new Error(invalidMsg);
  }
  if (value.length > options.maxLength || /\p{Cc}/u.test(value) || hasLoneSurrogate(value)) {
    throw new Error(invalidMsg);
  }
  const trimmed = value.trim();
  if (trimmed.length > 0 && /\s/u.test(trimmed)) {
    throw new Error(invalidMsg);
  }
  if (options.requirePrintableAscii && trimmed.length > 0 && /[^\x21-\x7e]/.test(trimmed)) {
    throw new Error(invalidMsg);
  }
  return trimmed;
}

function readGooglePlacesApiKey(env: Record<string, string | undefined>): string {
  const raw = readOwnPropStrict(env, 'GOOGLE_PLACES_SERVER_KEY');
  if (raw === OWN_PROP_THREW) {
    throw new Error('Environment variable "GOOGLE_PLACES_SERVER_KEY" could not be read.');
  }
  if (raw === OWN_PROP_WRITE_ONLY) {
    throw new Error('Environment variable "GOOGLE_PLACES_SERVER_KEY" is a write-only accessor.');
  }
  if (raw === undefined) {
    throw new Error('GOOGLE_PLACES_SERVER_KEY is not set in the environment.');
  }
  if (
    typeof raw === 'string' &&
    raw.length <= MAX_ENV_CREDENTIAL_LENGTH &&
    !/\p{Cc}/u.test(raw) &&
    !hasLoneSurrogate(raw) &&
    raw.trim().length === 0
  ) {
    throw new Error('GOOGLE_PLACES_SERVER_KEY is not set in the environment.');
  }
  return validateGooglePlacesApiKey(raw);
}

export async function refreshGooglePlaceIds(
  args: RefreshArgs,
  env: NodeJS.ProcessEnv = process.env,
  options?: RefreshGooglePlaceIdsOptions
): Promise<RefreshResult> {
  const safeArgs = validateRefreshArgs(args);

  let createClientFn: RefreshGooglePlaceIdsOptions['createClientFn'];
  let createCheckFn: RefreshGooglePlaceIdsOptions['createCheckFn'];
  let createSearchFn: RefreshGooglePlaceIdsOptions['createSearchFn'];
  if (options !== undefined) {
    if (!isPlainRecord(options)) {
      throw new Error('refreshGooglePlaceIds options must be a plain object.');
    }
    const unsafeOptKey = hasUnsafeOwnKey(options);
    if (unsafeOptKey === OWN_PROP_THREW || unsafeOptKey) {
      throw new Error('refreshGooglePlaceIds options contains an unsafe property key.');
    }
    createClientFn = readOptionalOwnFunction<
      NonNullable<RefreshGooglePlaceIdsOptions['createClientFn']>
    >(options, 'createClientFn', 'options.createClientFn');
    createCheckFn = readOptionalOwnFunction<
      NonNullable<RefreshGooglePlaceIdsOptions['createCheckFn']>
    >(options, 'createCheckFn', 'options.createCheckFn');
    createSearchFn = readOptionalOwnFunction<
      NonNullable<RefreshGooglePlaceIdsOptions['createSearchFn']>
    >(options, 'createSearchFn', 'options.createSearchFn');
  }

  const envSnapshot = snapshotRefreshEnv(env);
  const key = readGooglePlacesApiKey(envSnapshot);
  const rawUrl =
    readEnvVarStrict(envSnapshot, 'SUPABASE_URL', { maxLength: MAX_ENV_CREDENTIAL_LENGTH }) ||
    readEnvVarStrict(envSnapshot, 'NEXT_PUBLIC_SUPABASE_URL', {
      maxLength: MAX_ENV_CREDENTIAL_LENGTH,
    });
  const secretKey =
    readEnvVarStrict(envSnapshot, 'SUPABASE_SECRET_KEY', {
      maxLength: MAX_ENV_CREDENTIAL_LENGTH,
      requirePrintableAscii: true,
    }) ||
    readEnvVarStrict(envSnapshot, 'SUPABASE_KEY', {
      maxLength: MAX_ENV_CREDENTIAL_LENGTH,
      requirePrintableAscii: true,
    });
  if (!rawUrl || !secretKey) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }

  const runSecrets = collectEnvSecrets(envSnapshot);
  for (const extra of [rawUrl, secretKey, key]) {
    if (!runSecrets.includes(extra)) {
      appendArrayElement(runSecrets, extra);
    }
  }
  if (
    typeof process !== 'undefined' &&
    env !== process.env &&
    !PROCESS_ENV_SNAPSHOTS.has(envSnapshot)
  ) {
    for (const ambient of collectEnvSecrets(process.env)) {
      if (typeof ambient === 'string' && !runSecrets.includes(ambient)) {
        appendArrayElement(runSecrets, ambient);
      }
    }
  }

  const clientEnv = Object.create(null) as Record<string, string | undefined>;
  clientEnv.SUPABASE_URL = rawUrl;
  clientEnv.SUPABASE_SECRET_KEY = secretKey;
  Object.freeze(clientEnv);

  const clientFactory = createClientFn ?? createRateSupabaseClientFromEnv;
  let client: RateSupabaseClient;
  try {
    client = await clientFactory(clientEnv);
  } catch (err) {
    throw new Error(redactSecrets(err, runSecrets));
  }
  if (!resolveMethod(client, 'from')) {
    throw new Error('Supabase client method "from" is not available');
  }

  const store = createSupabaseRefreshStoreInternal(client, runSecrets);
  try {
    const check = (createCheckFn ?? createGoogleIdCheck)(key);
    const search = (createSearchFn ?? createGoogleSearch)(key);
    return await runRefreshInternal(store, check, search, safeArgs, runSecrets);
  } catch (err) {
    let isPartialApply = false;
    try {
      isPartialApply = err instanceof PartialRefreshApplyError;
    } catch {
      isPartialApply = false;
    }
    if (isPartialApply) {
      const partial = err as PartialRefreshApplyError;
      const rawSummary = readOwnPropStrict(partial, 'summary');
      const redactedSummary = redactSecrets(
        typeof rawSummary === 'string' && rawSummary.length > 0 ? rawSummary : partial,
        runSecrets
      );
      const rawWritten = readOwnPropStrict(partial, 'writtenSoFar');
      const redactedAudit: string[] = [];
      for (const entry of snapshotAuditLines(rawWritten)) {
        const cleaned = redactAuditLine(entry, runSecrets);
        if (cleaned.length > 0) {
          redactedAudit.push(cleaned);
        }
      }
      throw new PartialRefreshApplyError(redactedSummary, redactedAudit);
    }
    throw new Error(redactSecrets(err, runSecrets));
  }
}

function readEntryArgv1(argv: unknown): string | null {
  if (!isPlainArray(argv)) return null;
  try {
    if (!objectHasOwn(argv, 1)) return null;
    const desc = Object.getOwnPropertyDescriptor(argv, 1);
    if (!desc) return null;
    if (
      (objectHasOwn(desc, 'get') || objectHasOwn(desc, 'set')) &&
      typeof desc.get !== 'function'
    ) {
      return null;
    }
    const value = (argv as unknown[])[1];
    if (
      typeof value !== 'string' ||
      value.length === 0 ||
      value.length > MAX_PATH_ARG_LENGTH ||
      /\p{Cc}/u.test(value) ||
      hasLoneSurrogate(value)
    ) {
      return null;
    }
    return value;
  } catch {
    return null;
  }
}

export function isDirectExecution(...args: [argv?: unknown, moduleUrl?: unknown]): boolean {
  const argv =
    args.length >= 1 ? args[0] : typeof process !== 'undefined' ? process.argv : undefined;
  const moduleUrl = args.length >= 2 ? args[1] : import.meta.url;
  const entryArg = readEntryArgv1(argv);
  if (entryArg === null) return false;
  if (
    typeof moduleUrl !== 'string' ||
    !moduleUrl.startsWith('file://') ||
    moduleUrl.length > MAX_MODULE_URL_LENGTH ||
    /\p{Cc}/u.test(moduleUrl) ||
    hasLoneSurrogate(moduleUrl)
  ) {
    return false;
  }
  try {
    const resolved = path.resolve(entryArg);
    const realEntry = realpathSync(resolved);
    const realModule = realpathSync(fileURLToPath(moduleUrl));
    return realEntry === realModule;
  } catch {
    return false;
  }
}

export function resolveDotenvPaths(moduleUrl: unknown = import.meta.url): readonly string[] {
  if (
    typeof moduleUrl !== 'string' ||
    !moduleUrl.startsWith('file://') ||
    moduleUrl.length > MAX_MODULE_URL_LENGTH ||
    /\p{Cc}/u.test(moduleUrl) ||
    hasLoneSurrogate(moduleUrl)
  ) {
    return [];
  }
  try {
    let modulePath = fileURLToPath(moduleUrl);
    if (
      modulePath.length === 0 ||
      modulePath.length > MAX_PATH_ARG_LENGTH ||
      /\p{Cc}/u.test(modulePath) ||
      hasLoneSurrogate(modulePath)
    ) {
      return [];
    }
    try {
      modulePath = realpathSync(modulePath);
    } catch {
      // Keep resolved fileURLToPath when testing with non-existent virtual paths.
    }
    if (/\p{Cc}/u.test(modulePath) || hasLoneSurrogate(modulePath)) {
      return [];
    }
    const moduleDir = path.dirname(modulePath);
    const packageEnv = path.resolve(moduleDir, '..', '..', '..', '.env');
    const repoEnv = path.resolve(moduleDir, '..', '..', '..', '..', '..', '.env');
    return packageEnv === repoEnv ? [packageEnv] : [packageEnv, repoEnv];
  } catch {
    return [];
  }
}

export function loadDotenv(
  configFn: (options?: { path?: string; quiet?: boolean }) => unknown = dotenv.config,
  moduleUrl: unknown = import.meta.url
): void {
  if (typeof configFn !== 'function') return;
  for (const envPath of resolveDotenvPaths(moduleUrl)) {
    try {
      configFn({ path: envPath, quiet: true });
    } catch {
      // Ignore dotenv errors so already-populated process.env values can still be used.
    }
  }
}

export interface AuditWritableStream {
  write(chunk: string, cb?: (err?: Error | null) => void): boolean;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export async function writeAuditLinesToStderr(
  lines: readonly string[],
  stream: AuditWritableStream = process.stderr
): Promise<void> {
  if (!isPlainArray(lines) || lines.length === 0) return;

  const validLines: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = readOwnArrayElementStrict(lines, i);
    if (typeof line === 'string' && line.length > 0) {
      validLines.push(`  ${line}\n`);
    }
  }
  if (validLines.length === 0) return;

  const detach = (event: string, listener: (...args: unknown[]) => void) => {
    try {
      if (typeof stream.off === 'function') {
        stream.off(event, listener);
      } else if (typeof stream.removeListener === 'function') {
        stream.removeListener(event, listener);
      }
    } catch {
      // Best-effort listener cleanup.
    }
  };

  let streamError: Error | null = null;
  let streamClosed = false;
  const onStreamError = (err: unknown) => {
    streamError = err instanceof Error ? err : new Error(String(err));
  };
  const onStreamClose = () => {
    streamClosed = true;
  };
  if (typeof stream.on === 'function') {
    stream.on('error', onStreamError);
  } else {
    stream.once('error', onStreamError);
  }
  stream.once('close', onStreamClose);

  const waitForDrain = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (streamError) {
        reject(streamError);
        return;
      }
      if (streamClosed) {
        resolve();
        return;
      }
      const cleanup = () => {
        detach('drain', onDrain);
        detach('error', onErr);
        detach('close', onClose);
      };
      const onDrain = () => {
        cleanup();
        resolve();
      };
      const onErr = (err: unknown) => {
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      const onClose = () => {
        cleanup();
        resolve();
      };
      stream.once('drain', onDrain);
      stream.once('error', onErr);
      stream.once('close', onClose);
    });

  const flushChunk = (chunk: string): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (streamError) {
        reject(streamError);
        return;
      }
      if (streamClosed) {
        resolve();
        return;
      }
      let settled = false;
      let writeReturned = false;
      let waitingDrain = false;
      let writeCallbackDone = false;

      const finish = (err?: Error | null) => {
        if (settled) return;
        settled = true;
        detach('drain', onDrain);
        detach('error', onErr);
        detach('close', onClose);
        if (err) reject(err);
        else resolve();
      };

      const maybeResolve = () => {
        if (writeReturned && writeCallbackDone && !waitingDrain) {
          finish();
        }
      };

      const onDrain = () => {
        waitingDrain = false;
        maybeResolve();
      };
      const onErr = (err: unknown) => {
        finish(err instanceof Error ? err : new Error(String(err)));
      };
      const onClose = () => {
        finish();
      };

      stream.once('error', onErr);
      stream.once('close', onClose);

      try {
        const ok = stream.write(chunk, (err?: Error | null) => {
          if (err) {
            finish(err);
            return;
          }
          writeCallbackDone = true;
          maybeResolve();
        });
        if (!ok) {
          waitingDrain = true;
          stream.once('drain', onDrain);
        }
        writeReturned = true;
        maybeResolve();
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    });

  try {
    const chunks = ['written so far:\n', ...validLines];
    for (let i = 0; i < chunks.length; i += 1) {
      if (streamError || streamClosed) break;
      const chunk = chunks[i]!;
      const isLast = i === chunks.length - 1;
      if (isLast) {
        // Wait for the final write callback (and drain if backpressured) so all buffered
        // bytes are guaranteed flushed to the OS pipe/fd before returning.
        await flushChunk(chunk);
      } else {
        const ok = stream.write(chunk);
        if (!ok) {
          await waitForDrain();
        }
      }
    }
  } catch {
    // Best-effort flush (ignore EPIPE or stream errors if downstream closed stderr).
  } finally {
    // Yield a turn before removing the outer error listener so deferred stream 'error'
    // events from EPIPE / write failures cannot become uncaught exceptions.
    await new Promise<void>(resolve => setImmediate(resolve));
    detach('error', onStreamError);
    detach('close', onStreamClose);
  }
}

if (isDirectExecution()) {
  let cliEnvSnapshot: Readonly<Record<string, string | undefined>> = EMPTY_ENV_SNAPSHOT;
  let cliEnvSnapshotError: unknown;
  void (async () => {
    loadDotenv();
    if (typeof process !== 'undefined') {
      const captured = captureCliEnvSnapshot(process.env);
      cliEnvSnapshot = captured.snapshot;
      cliEnvSnapshotError = captured.error;
    }
    const rawArgv =
      typeof process !== 'undefined' && isPlainArray(process.argv) ? process.argv : [];
    const args = parseRefreshArgs(rawArgv.slice(2));
    if (cliEnvSnapshotError !== undefined) {
      throw cliEnvSnapshotError;
    }
    const result = await refreshGooglePlaceIds(args, cliEnvSnapshot);
    process.stdout.write(`${formatRefreshPlan(result.plan)}\n`);
    if (result.dryRun && result.plan.stoppedEarly) {
      process.stdout.write('dry run stopped early: not a complete plan, nothing to apply\n');
      process.exitCode = 1;
    } else if (result.dryRun) {
      process.stdout.write(
        `dry run: nothing written; to apply: --apply --expect ${result.plan.changes.length}\n`
      );
    } else {
      // The old ids are written nowhere else once the rows change.
      for (const line of formatChangeAudit(result.plan))
        process.stdout.write(`  changed: ${line}\n`);
      process.stdout.write(
        `applied: ${result.written} id(s) changed${result.skipped.length ? `; skipped ${result.skipped.join('; ')}` : ''}\n`
      );
    }
  })().catch(async (err: unknown) => {
    try {
      const partialAudit = extractPartialApplyAudit(err, cliEnvSnapshot);
      if (partialAudit !== null && partialAudit.writtenSoFar.length > 0) {
        // Flush every completed old -> new id record (and the unconfirmed in-flight row,
        // even when written === 0) to stderr with backpressure handling so piped log
        // collectors never lose recovery records on exit.
        await writeAuditLinesToStderr(partialAudit.writtenSoFar);
        logger.error('refresh-google-place-ids.fatal', `Run failed: ${partialAudit.summary}`);
      } else {
        logger.error(
          'refresh-google-place-ids.fatal',
          `Run failed: ${formatErrorMessage(err, cliEnvSnapshot)}`
        );
      }
    } catch {
      // Never allow fatal error logging failure to trigger an unhandled rejection.
    }
    process.exitCode = 1;
  });
}
