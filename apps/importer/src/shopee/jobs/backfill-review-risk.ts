/**
 * Merchant review risk report (DOS/Rate#691)
 *
 * Usage:
 *   pnpm --filter @repo/crawlers exec tsx src/shopee/jobs/backfill-review-risk.ts
 *
 * Scores every seller that has analyzed reviews over all of its reviews with
 * the scoring ingestion logs (../merchant-review-risk.ts) and reports how it
 * differs from the stored score.
 *
 * Read-only: Rate Services' MerchantRiskAuditor is the single writer of
 * review_risk_score, review_risk_breakdown and the risk keys in
 * merchants.metadata (DOS/Rate#1341, DOS/Rate-Services#724). `--apply` is
 * refused.
 */
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { AiReviewAnalyzer } from '../ai-review-analyzer.js';
import { fetchByKey, resolveBackfillSupabaseTarget } from '../paging.js';
import {
  MERCHANT_RISK_SELECT,
  PRODUCT_RISK_SELECT,
  REVIEW_RISK_SELECT,
  normalizeSafeId,
  scoreMerchants,
  toValidPrice,
  type MerchantRow,
  type MerchantScore,
  type ProductRow,
  type ReviewRow,
} from '../merchant-review-risk.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

export {
  mapStoredReview,
  scoreMerchants,
  strongestPriceAnomaly,
  type MerchantRow,
  type MerchantScore,
  type ProductRow,
  type ReviewRow,
} from '../merchant-review-risk.js';

const logger = createImporterLogger('BackfillReviewRiskJob');
const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CATALOG_ARRAY_ITEMS = 2_000_000;
export const MAX_CLI_ARGS = 256;
const MAX_CLI_ARG_LENGTH = 1024;
export const MAX_ENV_CREDENTIAL_LENGTH = 4096;
export const MAX_PROTO_DEPTH = 32;
const MAX_PATH_ARG_LENGTH = 1024;
const MAX_MODULE_URL_LENGTH = 4096;
export const MAX_REDACT_INPUT_LENGTH = 16_384;
export const MAX_REDACT_SCAN_LENGTH = 256 * 1024;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const OWN_PROP_WRITE_ONLY = Symbol('OWN_PROP_WRITE_ONLY');
const UNSAFE_OWN_KEYS = ['__proto__', 'constructor', 'prototype'] as const;
const BACKFILL_ENV_SNAPSHOTS = new WeakSet<object>();
const EMPTY_ENV_SNAPSHOT: Readonly<Record<string, string | undefined>> = Object.freeze(
  Object.create(null) as Record<string, string | undefined>
);
const ENV_SECRET_KEYS = [
  'SUPABASE_SECRET_KEY',
  'SUPABASE_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_PUBLISHABLE_KEY',
  'SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
] as const;
const ENV_SNAPSHOT_KEYS = ['SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL', ...ENV_SECRET_KEYS] as const;
const objectHasOwn = Object.hasOwn;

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
  'tojson',
  ...Object.getOwnPropertyNames(Object.prototype).map(key => key.toLowerCase()),
]);

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isCanonicalArrayIndex(key: string): boolean {
  if (key.length === 0 || key.length > 10) return false;
  if (key.length > 1 && key.charCodeAt(0) === 48) return false;
  for (let i = 0; i < key.length; i += 1) {
    const code = key.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  const n = Number(key);
  return Number.isInteger(n) && n >= 0 && n < 0xffffffff;
}

function appendArrayElement<T>(arr: T[], value: T): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.configurable = true;
  desc.enumerable = true;
  desc.writable = true;
  Object.defineProperty(arr, arr.length, desc);
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return true;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function stripLoneSurrogates(value: string): string {
  if (!hasLoneSurrogate(value)) return value;
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          out += value[i]! + value[i + 1]!;
          i += 1;
          continue;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    out += value[i]!;
  }
  return out;
}

function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (maxUnits <= 0 || value.length === 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      return false;
    }
    if (objectHasOwn(value, '__proto__')) {
      return false;
    }
    const keys = Object.getOwnPropertyNames(value);
    return !keys.includes('__proto__');
  } catch {
    return false;
  }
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

function ownProp(obj: unknown, key: string): unknown {
  const value = readOwnPropStrict(obj, key);
  return isUnreadableProp(value) ? undefined : value;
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

function readEnvString(
  env: unknown,
  key: string,
  options?: { readonly asciiPrintable?: boolean }
): string {
  const safeEnv = validateEnvObject(env);
  const value = readOwnPropStrict(safeEnv, key);
  if (value === OWN_PROP_THREW) {
    throw new Error(`Environment variable "${key}" could not be read.`);
  }
  if (value === OWN_PROP_WRITE_ONLY) {
    throw new Error(`Environment variable "${key}" is a write-only accessor.`);
  }
  if (value === undefined) {
    return '';
  }
  const invalidMsg = `Environment variable "${key}" is invalid (non-string, too long, control character, or lone surrogate).`;
  if (typeof value !== 'string') {
    throw new Error(invalidMsg);
  }
  if (
    value.length > MAX_ENV_CREDENTIAL_LENGTH ||
    /\p{Cc}/u.test(value) ||
    hasLoneSurrogate(value)
  ) {
    throw new Error(invalidMsg);
  }
  if (options?.asciiPrintable && /[^\x20-\x7e]/.test(value)) {
    throw new Error(`Environment variable "${key}" must be a printable ASCII credential.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return '';
  }
  if (/\s/u.test(trimmed)) {
    throw new Error(`Environment variable "${key}" must not contain whitespace.`);
  }
  if (options?.asciiPrintable && /[^\x21-\x7e]/.test(trimmed)) {
    throw new Error(`Environment variable "${key}" must be a printable ASCII credential.`);
  }
  return trimmed;
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isUrlSchemeNonAlphaChar(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2b || // '+'
    code === 0x2d || // '-'
    code === 0x2e // '.'
  );
}

function hasValidUrlSchemeBefore(text: string, sepIndex: number, minIndex: number): boolean {
  for (let i = sepIndex - 1; i >= minIndex; i -= 1) {
    const code = text.charCodeAt(i);
    if (isAsciiAlpha(code)) {
      return true;
    }
    if (!isUrlSchemeNonAlphaChar(code)) {
      return false;
    }
  }
  return false;
}

function isUrlAuthorityTerminator(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) {
    return true;
  }
  if (
    code === 0x2f || // '/'
    code === 0x3f || // '?'
    code === 0x23 || // '#'
    code === 0x22 || // '"'
    code === 0x60 || // '`'
    code === 0x3c || // '<'
    code === 0x3e || // '>'
    code === 0x5c // '\\'
  ) {
    return true;
  }
  if (code < 0x80) {
    return false;
  }
  return /\s/u.test(text[index]!);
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
  let schemeFloor = 0;

  while (searchFrom < input.length) {
    const sep = input.indexOf('://', searchFrom);
    if (sep === -1) break;
    const afterScheme = sep + 3;
    if (!hasValidUrlSchemeBefore(input, sep, schemeFloor)) {
      schemeFloor = afterScheme;
      searchFrom = afterScheme;
      continue;
    }
    schemeFloor = afterScheme;

    let pos = afterScheme;
    let firstColon = -1;
    let lastAt = -1;
    while (pos < input.length) {
      if (input.charCodeAt(pos) === 0x5b && input.startsWith(redactedTag, pos)) {
        pos += redactedTag.length;
        continue;
      }
      const code = input.charCodeAt(pos);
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
      } else if (code === 0x3a && firstColon === -1) {
        firstColon = pos;
      }
      pos += 1;
    }

    if (lastAt > afterScheme) {
      const replacement =
        firstColon > afterScheme && firstColon + 1 < lastAt
          ? '[REDACTED]:[REDACTED]'
          : '[REDACTED]';
      appendArrayElement(spans, { start: afterScheme, end: lastAt, replacement });
      searchFrom = Math.max(lastAt + 1, pos);
    } else {
      searchFrom = Math.max(afterScheme, pos);
    }
  }
}

/**
 * Linear-time O(n) URL userinfo scanner using `indexOf('://')`.
 * Tracks the last `@` before RFC 3986 authority terminators (`/`, `?`, `#`, `"`, `` ` ``,
 * `<`, `>`, `\`, whitespace, or nested `://`), preserves RFC 3986 sub-delims (`, ; ( ) '`),
 * and skips `[REDACTED]` markers without premature authority breaks.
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

function kmpIndexOf(input: string, pattern: string): number {
  const m = pattern.length;
  const n = input.length;
  if (m === 0 || m > n) return -1;
  if (m <= 64) return input.indexOf(pattern);
  const lps = buildKmpTable(pattern);
  let j = 0;
  for (let i = 0; i < n; i += 1) {
    const code = input.charCodeAt(i);
    while (j > 0 && code !== pattern.charCodeAt(j)) {
      j = lps[j - 1]!;
    }
    if (code === pattern.charCodeAt(j)) {
      j += 1;
      if (j === m) {
        return i - m + 1;
      }
    }
  }
  return -1;
}

function appendCandidateSpans(input: string, secret: string, spans: RedactSpan[]): void {
  const m = secret.length;
  const n = input.length;
  if (m === 0 || m > n) return;

  if (m <= 64) {
    const firstIdx = input.indexOf(secret);
    if (firstIdx === -1) return;

    let curStart = firstIdx;
    let curEnd = firstIdx + m;

    if (curEnd < n) {
      const lps = buildKmpTable(secret);
      if (lps[m - 1]! === 0) {
        let pos = curEnd;
        while (pos <= n - m) {
          const idx = input.indexOf(secret, pos);
          if (idx === -1) break;
          appendArrayElement(spans, { start: curStart, end: curEnd, replacement: '[REDACTED]' });
          curStart = idx;
          curEnd = idx + m;
          pos = curEnd;
        }
      } else {
        let j = lps[m - 1]!;
        for (let i = curEnd; i < n; i += 1) {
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
    return;
  }

  // Run pure KMP directly for long candidates (> 64 chars) so periodic mid-tail near-misses
  // stay strictly O(N + M) without V8 indexOf fallback overhead.
  const lps = buildKmpTable(secret);
  let curStart = -1;
  let curEnd = -1;
  let j = 0;
  for (let i = 0; i < n; i += 1) {
    const code = input.charCodeAt(i);
    while (j > 0 && code !== secret.charCodeAt(j)) {
      j = lps[j - 1]!;
    }
    if (code === secret.charCodeAt(j)) {
      j += 1;
      if (j === m) {
        const matchStart = i - m + 1;
        const matchEnd = i + 1;
        if (curStart === -1) {
          curStart = matchStart;
          curEnd = matchEnd;
        } else if (matchStart < curEnd) {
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
  if (curStart !== -1) {
    appendArrayElement(spans, { start: curStart, end: curEnd, replacement: '[REDACTED]' });
  }
}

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
    const idx = kmpIndexOf(input, prefix);
    if (idx !== -1) {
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

const AUTH_OR_KV_PREFIX_RE =
  /(?:((?:\b|(?<=\\[nrt]))(?:authorization|apikey|api_key|x-api-key|next_public_supabase_[a-z_]{0,64}key|supabase_[a-z_]{0,64}key|password)(?:\\?["'])?\s*[:=]\s*)(?:(?:bearer|basic|token)\s+)?|(?:\b|(?<=\\[nrt]))(Bearer|Basic)\s+|(?:\b|(?<=\\[nrt]))(auth\s*[:=]\s*Token)\s+)/gi;

const NEXT_SENSITIVE_HEADER_RE =
  /^(?:authorization|apikey|api_key|x-api-key|next_public_supabase_[a-z_]{0,64}key|supabase_[a-z_]{0,64}key|password):\s*[^\s,;}]/i;

const NEXT_SENSITIVE_KV_WITH_VALUE_RE =
  /^(?:authorization|apikey|api_key|x-api-key|next_public_supabase_[a-z_]{0,64}key|supabase_[a-z_]{0,64}key|password)(?:\\?["'])?\s*[:=]\s*[^\s,=;}]/i;

const NEXT_AUTH_TOKEN_SCHEME_RE = /^auth\s*[:=]\s*token\s+\S/i;

const NEXT_SENSITIVE_AFTER_ESCAPED_WS_RE =
  /^(?:(?:authorization|apikey|api_key|x-api-key|next_public_supabase_[a-z_]{0,64}key|supabase_[a-z_]{0,64}key|password)(?:\\?["'])?\s*[:=]\s*[^\s,;}]|(?:bearer|basic)\s+\S|auth\s*[:=]\s*token\s+\S)/i;

const AMPERSAND_NEXT_SENSITIVE_FIELD_RE =
  /^(?:(?:authorization|apikey|api_key|x-api-key|next_public_supabase_[a-z_]{0,64}key|supabase_[a-z_]{0,64}key|password)(?:\\?["'])?\s*[:=]|(?:access_token|token|secret|key)=[^&\s"'`,;)}])/i;

const AMPERSAND_AUTH_SCHEME_PREFIX_RE =
  /^(?:(?:[a-z0-9_.-]{1,64}\s*[:=]\s*)?(?:bearer|basic)|auth\s*[:=]\s*token)\s/i;

const AUTH_SCHEME_AFTER_DELIM_RE = /^(?:bearer|basic)\s/i;

function isWhitespaceAt(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code <= 0x7f) {
    return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  }
  return /\s/u.test(text[index]!);
}

function hasNonWhitespaceAfter(text: string, start: number): boolean {
  let pos = start;
  while (pos < text.length && isWhitespaceAt(text, pos)) {
    pos += 1;
  }
  return pos < text.length;
}

function isEmptyHeaderBoundary(
  fullMatch: string,
  kvPrefix: string | undefined,
  authScheme: string | undefined,
  input: string,
  valStart: number
): boolean {
  if (authScheme === undefined && (kvPrefix === undefined || !/\s$/.test(fullMatch))) {
    return false;
  }
  if (valStart >= input.length) return false;
  const ch = input[valStart]!;
  if (ch === '"' || ch === "'" || ch === '\\') return false;
  const ahead = input.slice(valStart, valStart + 112);
  return (
    NEXT_SENSITIVE_HEADER_RE.test(ahead) ||
    NEXT_SENSITIVE_KV_WITH_VALUE_RE.test(ahead) ||
    NEXT_AUTH_TOKEN_SCHEME_RE.test(ahead)
  );
}

function getEscapedWhitespaceEnd(text: string, index: number): number {
  let pos = index;
  while (pos + 1 < text.length && text.charCodeAt(pos) === 0x5c) {
    const next = text.charCodeAt(pos + 1);
    if (next === 0x6e || next === 0x72 || next === 0x74) {
      pos += 2;
    } else {
      break;
    }
  }
  return pos;
}

function startsWithAmpersandSensitiveField(input: string, index: number): boolean {
  if (index >= input.length) return false;
  const ahead = input.slice(index, index + 112);
  if (AMPERSAND_NEXT_SENSITIVE_FIELD_RE.test(ahead)) {
    return true;
  }
  const schemeMatch = AMPERSAND_AUTH_SCHEME_PREFIX_RE.exec(ahead);
  return schemeMatch !== null && hasNonWhitespaceAfter(input, index + schemeMatch[0].length);
}

function startsWithAuthSchemeAfterDelim(input: string, index: number): boolean {
  if (index >= input.length) return false;
  const code = input.charCodeAt(index);
  if (code !== 0x42 && code !== 0x62) return false;
  const schemeMatch = AUTH_SCHEME_AFTER_DELIM_RE.exec(input.slice(index, index + 8));
  return schemeMatch !== null && hasNonWhitespaceAfter(input, index + schemeMatch[0].length);
}

function isKvUnquotedStopChar(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (
    code <= 0x20 ||
    code === 0x2c || // ','
    code === 0x3b || // ';'
    code === 0x7d || // '}'
    code === 0x22 || // '"'
    code === 0x27 // '\''
  ) {
    return true;
  }
  if (code < 0x80) return false;
  return /\s/u.test(text[index]!);
}

function isBearerUnquotedStopChar(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (
    code <= 0x20 ||
    code === 0x22 || // '"'
    code === 0x27 || // '\''
    code === 0x60 || // '`'
    code === 0x2c || // ','
    code === 0x3b || // ';'
    code === 0x29 || // ')'
    code === 0x7d // '}'
  ) {
    return true;
  }
  if (code < 0x80) return false;
  return /\s/u.test(text[index]!);
}

function scanSecretValueEnd(input: string, valStart: number, isBearerMode: boolean): number {
  if (valStart >= input.length) return valStart;
  const firstChar = input[valStart]!;

  if (firstChar === '"' || firstChar === "'") {
    let pos = valStart + 1;
    while (pos < input.length) {
      const ch = input[pos]!;
      if (ch === '\\') {
        pos = pos + 1 < input.length ? pos + 2 : input.length;
      } else if (ch === firstChar) {
        pos += 1;
        break;
      } else {
        pos += 1;
      }
    }
    return pos;
  }

  if (
    firstChar === '\\' &&
    valStart + 1 < input.length &&
    (input[valStart + 1] === '"' || input[valStart + 1] === "'")
  ) {
    const quote = input[valStart + 1]!;
    let pos = valStart + 2;
    while (pos < input.length) {
      const ch = input[pos]!;
      if (ch === '\\') {
        let bs = 0;
        while (pos + bs < input.length && input[pos + bs] === '\\') {
          bs += 1;
        }
        const afterBs = pos + bs;
        if (afterBs >= input.length) {
          return input.length;
        }
        if (input[afterBs] === quote) {
          if (bs % 2 === 0) {
            return afterBs;
          }
          if (bs % 4 === 1) {
            return afterBs + 1;
          }
          pos = afterBs + 1;
        } else {
          pos = afterBs;
        }
      } else if (ch === quote) {
        return pos;
      } else {
        pos += 1;
      }
    }
    return pos;
  }

  let pos = valStart;
  while (
    pos < input.length &&
    !(isBearerMode ? isBearerUnquotedStopChar(input, pos) : isKvUnquotedStopChar(input, pos))
  ) {
    const code = input.charCodeAt(pos);
    if (code === 0x26 && startsWithAmpersandSensitiveField(input, pos + 1)) {
      break;
    }
    if ((code === 0x3d || code === 0x3a) && startsWithAuthSchemeAfterDelim(input, pos + 1)) {
      return pos + 1;
    }
    if (code === 0x5c) {
      const escEnd = getEscapedWhitespaceEnd(input, pos);
      if (escEnd > pos) {
        if (NEXT_SENSITIVE_AFTER_ESCAPED_WS_RE.test(input.slice(escEnd, escEnd + 112))) {
          break;
        }
        pos = escEnd;
        continue;
      }
    }
    pos += 1;
  }
  return pos;
}

/**
 * Single-pass O(n) redactor combining `key[:=]value` and `Bearer|Basic <token>` so whichever
 * construct starts first atomically consumes its entire quoted/escaped value (including
 * nested `\"...\"` JSON-escaped strings, triple-backslash escapes, and trailing backslashes at EOF).
 */
function redactAuthAndKvSecrets(input: string): string {
  AUTH_OR_KV_PREFIX_RE.lastIndex = 0;
  let out = '';
  let emitPos = 0;
  let m: RegExpExecArray | null;

  while ((m = AUTH_OR_KV_PREFIX_RE.exec(input)) !== null) {
    const kvPrefix = m[1];
    const authScheme = m[2] ?? m[3];
    let valStart = m.index + m[0].length;
    if (valStart >= input.length) {
      if (kvPrefix !== undefined && m[0].length > kvPrefix.length) {
        valStart = m.index + kvPrefix.length;
      } else {
        break;
      }
    }

    if (isEmptyHeaderBoundary(m[0], kvPrefix, authScheme, input, valStart)) {
      AUTH_OR_KV_PREFIX_RE.lastIndex = valStart;
      continue;
    }

    if (input.charCodeAt(valStart) === 0x5c) {
      const escEnd = getEscapedWhitespaceEnd(input, valStart);
      if (
        escEnd > valStart &&
        NEXT_SENSITIVE_AFTER_ESCAPED_WS_RE.test(input.slice(escEnd, escEnd + 112))
      ) {
        AUTH_OR_KV_PREFIX_RE.lastIndex = escEnd;
        continue;
      }
    }

    let valEnd = scanSecretValueEnd(input, valStart, authScheme !== undefined);
    if (valEnd <= valStart && kvPrefix !== undefined && m[0].length > kvPrefix.length) {
      valStart = m.index + kvPrefix.length;
      valEnd = scanSecretValueEnd(input, valStart, false);
    }

    if (valEnd > valStart) {
      out += input.slice(emitPos, m.index);
      out += kvPrefix !== undefined ? `${kvPrefix}[REDACTED]` : `${authScheme!} [REDACTED]`;
      emitPos = valEnd;
      AUTH_OR_KV_PREFIX_RE.lastIndex = valEnd;
    }
  }

  if (emitPos === 0) return input;
  return `${out}${input.slice(emitPos)}`;
}

export function redactSecretPatterns(
  text: string,
  extraSecrets?: readonly (string | undefined)[]
): string {
  const input = typeof text === 'string' ? text : '';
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
        if (isOversized) {
          // Advance past leading control/whitespace chars (matching normalizeForRedaction's
          // leading-whitespace skip) and bound oversized secret probing to MAX_ENV_CREDENTIAL_LENGTH
          // (<= dropMargin) so a prefix match fits inside the lookahead from any offset <= safeLimit.
          let lead = 0;
          while (lead < secret.length) {
            const code = secret.charCodeAt(lead);
            if (
              code <= 0x20 ||
              (code >= 0x7f && code <= 0x9f) ||
              (code > 0x7f && /\s/u.test(secret[lead]!))
            ) {
              lead += 1;
            } else {
              break;
            }
          }
          const boundedSlice = secret.slice(
            lead,
            lead + MAX_REDACT_SCAN_LENGTH + MAX_ENV_CREDENTIAL_LENGTH + 2
          );
          const probe = normalizeForRedaction(boundedSlice, MAX_ENV_CREDENTIAL_LENGTH).text;
          if (probe.length >= 6) {
            appendArrayElement(oversizedPrefixes, probe);
          }
          continue;
        }
        const sanitizedRaw = stripLoneSurrogates(secret).replace(/\p{Cc}+/gu, ' ');
        const trimmed = sanitizedRaw.trim();
        if (trimmed.length > 0 && sanitizedRaw.length >= 6 && sanitizedRaw !== trimmed) {
          appendArrayElement(candidates, sanitizedRaw);
          if (sanitizedRaw.length > maxCandidateLength) {
            maxCandidateLength = sanitizedRaw.length;
          }
        }
        if (trimmed.length >= 6) {
          appendArrayElement(candidates, trimmed);
          if (trimmed.length > maxCandidateLength) {
            maxCandidateLength = trimmed.length;
          }
        }
      }
    }
    candidates.sort((a, b) => b.length - a.length);
  }

  const dropMargin = Math.min(
    Math.max(MAX_ENV_CREDENTIAL_LENGTH, maxCandidateLength, 64),
    MAX_REDACT_SCAN_LENGTH
  );
  const scanLimit = MAX_REDACT_SCAN_LENGTH + dropMargin;
  const normalized = normalizeForRedaction(input, scanLimit);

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
    out = truncateUtf16Safe(mapped.text, cutAt).trimEnd();
  } else {
    out = redactCandidatesAndUrlsWithLimit(
      normalized.text,
      candidates,
      oversizedPrefixes,
      null
    ).text;
  }

  const redacted = redactAuthAndKvSecrets(out)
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
    const trimmed = truncateUtf16Safe(redacted, MAX_REDACT_INPUT_LENGTH - suffix.length).trimEnd();
    return trimmed ? `${trimmed}${suffix}` : '[truncated]';
  }
  return truncateUtf16Safe(redacted, MAX_REDACT_INPUT_LENGTH).trimEnd();
}

function collectEnvSecrets(env?: unknown): Array<string | undefined> {
  const extraSecrets: Array<string | undefined> = [];
  if (isEnvRecord(env)) {
    for (let i = 0; i < ENV_SECRET_KEYS.length; i += 1) {
      const value = ownProp(env, ENV_SECRET_KEYS[i]!);
      if (typeof value === 'string') {
        appendArrayElement(extraSecrets, value);
      }
    }
  }
  return extraSecrets;
}

export function snapshotBackfillEnv(
  env: unknown = typeof process !== 'undefined' ? process.env : undefined
): Readonly<Record<string, string | undefined>> {
  const safeEnv = validateEnvObject(env);
  if (BACKFILL_ENV_SNAPSHOTS.has(safeEnv)) {
    return safeEnv;
  }
  const snapshot = Object.create(null) as Record<string, string | undefined>;
  for (let i = 0; i < ENV_SNAPSHOT_KEYS.length; i += 1) {
    const key = ENV_SNAPSHOT_KEYS[i]!;
    const value = readOwnPropStrict(safeEnv, key);
    if (value === OWN_PROP_THREW) {
      throw new Error(`Environment variable "${key}" could not be read.`);
    }
    if (value === OWN_PROP_WRITE_ONLY) {
      throw new Error(`Environment variable "${key}" is a write-only accessor.`);
    }
    if (value !== undefined) {
      snapshot[key] = value as string | undefined;
    }
  }
  const frozen = Object.freeze(snapshot);
  BACKFILL_ENV_SNAPSHOTS.add(frozen);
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
  if (BACKFILL_ENV_SNAPSHOTS.has(safeEnv)) {
    return { snapshot: safeEnv, error: undefined };
  }
  const snapshot = Object.create(null) as Record<string, string | undefined>;
  let firstError: unknown;
  for (let i = 0; i < ENV_SNAPSHOT_KEYS.length; i += 1) {
    const key = ENV_SNAPSHOT_KEYS[i]!;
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
      snapshot[key] = value as string | undefined;
    }
  }
  const frozen = Object.freeze(snapshot);
  if (firstError === undefined) {
    BACKFILL_ENV_SNAPSHOTS.add(frozen);
  }
  return { snapshot: frozen, error: firstError };
}

function collectClientErrorSecrets(
  safeEnv: Record<string, string | undefined>,
  primaryKey: string,
  alreadyReadKeys: ReadonlySet<string>
): Array<string | undefined> {
  const secrets: Array<string | undefined> = [];
  appendArrayElement(secrets, primaryKey);
  const isSnapshot = BACKFILL_ENV_SNAPSHOTS.has(safeEnv);
  for (let i = 0; i < ENV_SECRET_KEYS.length; i += 1) {
    const envKey = ENV_SECRET_KEYS[i]!;
    if (!isSnapshot && alreadyReadKeys.has(envKey)) continue;
    const value = ownProp(safeEnv, envKey);
    if (typeof value === 'string') {
      appendArrayElement(secrets, value);
    }
  }
  return secrets;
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
  return truncateUtf16Safe(redacted, 500).trimEnd() || 'unknown error';
}

export function formatErrorMessage(
  err: unknown,
  env: unknown = typeof process !== 'undefined' ? process.env : undefined
): string {
  return redactSecrets(err, collectEnvSecrets(env));
}

function denseArrayElements<T = unknown>(
  value: unknown,
  maxItems = MAX_DENSE_ARRAY_ITEMS,
  failOnExceed = false
): T[] {
  if (!safeIsArray(value)) {
    return [];
  }
  let rawLength = 0;
  try {
    rawLength = value.length;
  } catch {
    return [];
  }
  const safeMax =
    typeof maxItems === 'number' && Number.isInteger(maxItems) && maxItems >= 0
      ? Math.min(maxItems, MAX_CATALOG_ARRAY_ITEMS)
      : MAX_DENSE_ARRAY_ITEMS;
  if (failOnExceed && typeof rawLength === 'number' && rawLength > safeMax) {
    throw new Error(`Catalog array exceeds maximum length ${safeMax}`);
  }
  const limit =
    typeof rawLength === 'number' && Number.isInteger(rawLength) && rawLength > 0
      ? Math.min(rawLength, safeMax)
      : 0;
  if (limit === 0) {
    return [];
  }
  let ownKeys: string[];
  try {
    ownKeys = Object.keys(value);
  } catch {
    return [];
  }
  const indices: number[] = [];
  for (let i = 0; i < ownKeys.length; i += 1) {
    const key = ownKeys[i]!;
    if (!isCanonicalArrayIndex(key)) continue;
    const idx = Number(key);
    if (idx < limit) {
      appendArrayElement(indices, idx);
    }
  }
  indices.sort((a, b) => a - b);
  const out: T[] = [];
  for (let i = 0; i < indices.length; i += 1) {
    const idx = indices[i]!;
    try {
      if (Object.prototype.hasOwnProperty.call(value, idx)) {
        appendArrayElement(out, value[idx] as T);
      }
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return out;
}

function sanitizePlainRows<T>(rows: unknown): T[] {
  return denseArrayElements(rows, MAX_CATALOG_ARRAY_ITEMS, true).filter(
    isPlainRecord
  ) as unknown as T[];
}

function resolveObjectMethod<T extends (...args: never[]) => unknown>(
  obj: unknown,
  methodName: string
): T | null {
  if (
    typeof obj !== 'object' ||
    obj === null ||
    safeIsArray(obj) ||
    isUnsafeObjectKey(methodName)
  ) {
    return null;
  }
  try {
    let cur: object | null = obj;
    let depth = 0;
    while (cur && cur !== Object.prototype && depth <= MAX_PROTO_DEPTH) {
      if (objectHasOwn(cur, methodName)) {
        const desc = Object.getOwnPropertyDescriptor(cur, methodName);
        if (desc && objectHasOwn(desc, 'value') && typeof desc.value === 'function') {
          return (desc.value as (...args: unknown[]) => unknown).bind(obj) as unknown as T;
        }
        return null;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
      depth += 1;
    }
    return null;
  } catch {
    return null;
  }
}

function callClientMethod(target: unknown, methodName: string, ...args: unknown[]): unknown {
  const fn = resolveObjectMethod<(...a: unknown[]) => unknown>(target, methodName);
  if (!fn) {
    throw new Error(`Supabase client method "${methodName}" is not available`);
  }
  return fn(...args);
}

function safeInstanceOfPromise(value: unknown): value is Promise<unknown> {
  try {
    return value instanceof Promise;
  } catch {
    return false;
  }
}

async function awaitQueryResult(value: unknown): Promise<unknown> {
  if (safeInstanceOfPromise(value)) {
    return await value;
  }
  const thenFn = resolveObjectMethod<
    (onFulfilled: (v: unknown) => void, onRejected: (err: unknown) => void) => unknown
  >(value, 'then');
  if (!thenFn) {
    if (typeof value === 'object' && value !== null) {
      try {
        Object.getPrototypeOf(value);
        if (objectHasOwn(value, 'then')) {
          const desc = Object.getOwnPropertyDescriptor(value, 'then');
          if (desc && (objectHasOwn(desc, 'get') || objectHasOwn(desc, 'set'))) {
            return null;
          }
        }
      } catch {
        return null;
      }
    }
    return value;
  }
  return await new Promise<unknown>((resolve, reject) => {
    thenFn(v => {
      if (typeof v === 'object' && v !== null) {
        try {
          Object.getPrototypeOf(v);
        } catch {
          resolve(null);
          return;
        }
      }
      resolve(v);
    }, reject);
  });
}

function readSupabaseErrorMessage(rawError: unknown): string | null {
  if (rawError === undefined || rawError === null || rawError === false) return null;
  if (isUnreadableProp(rawError)) return 'unknown error';
  if (typeof rawError === 'string') {
    const cleaned = truncateUtf16Safe(
      stripLoneSurrogates(rawError)
        .replace(/\p{Cc}+/gu, ' ')
        .trim(),
      500
    );
    return cleaned || 'unknown error';
  }
  if (typeof rawError !== 'object' || safeIsArray(rawError)) {
    return 'unknown error';
  }
  const msg = readOwnPropStrict(rawError, 'message');
  if (typeof msg === 'string') {
    const cleaned = truncateUtf16Safe(
      stripLoneSurrogates(msg)
        .replace(/\p{Cc}+/gu, ' ')
        .trim(),
      500
    );
    return cleaned || 'unknown error';
  }
  return 'unknown error';
}

function validateSupabaseStatus(raw: object): string | null {
  const rawStatus = readOwnPropStrict(raw, 'status');
  if (rawStatus === undefined) {
    return null;
  }
  if (rawStatus === OWN_PROP_THREW) {
    return 'PostgREST response status getter threw';
  }
  if (rawStatus === OWN_PROP_WRITE_ONLY) {
    return 'PostgREST response status is a write-only accessor';
  }
  if (
    typeof rawStatus !== 'number' ||
    !Number.isFinite(rawStatus) ||
    !Number.isInteger(rawStatus)
  ) {
    const statusDesc =
      typeof rawStatus === 'number'
        ? String(rawStatus)
        : rawStatus === null
          ? 'null'
          : typeof rawStatus;
    return `PostgREST returned invalid HTTP status (${statusDesc})`;
  }
  const status = Object.is(rawStatus, -0) ? 0 : rawStatus;
  if (status === 0 || status === 204 || status < 200 || status >= 300) {
    return `PostgREST returned HTTP status ${status}`;
  }
  return null;
}

function readSupabaseResponse(raw: unknown): {
  data: unknown;
  errorMessage: string | null;
} {
  if (typeof raw !== 'object' || raw === null || safeIsArray(raw)) {
    return {
      data: null,
      errorMessage: 'PostgREST returned a malformed response envelope',
    };
  }
  try {
    Object.getPrototypeOf(raw);
  } catch {
    return {
      data: null,
      errorMessage: 'PostgREST returned a malformed response envelope',
    };
  }
  const rawError = readOwnPropStrict(raw, 'error');
  if (rawError === OWN_PROP_THREW) {
    return {
      data: null,
      errorMessage: 'unknown error (PostgREST response error getter threw)',
    };
  }
  if (rawError === OWN_PROP_WRITE_ONLY) {
    return {
      data: null,
      errorMessage: 'unknown error (PostgREST response error is a write-only accessor)',
    };
  }
  const errorMessage = readSupabaseErrorMessage(rawError);
  if (errorMessage !== null) {
    return { data: null, errorMessage };
  }
  const statusError = validateSupabaseStatus(raw);
  if (statusError !== null) {
    return { data: null, errorMessage: statusError };
  }
  const rawData = readOwnPropStrict(raw, 'data');
  if (rawData === OWN_PROP_THREW) {
    return {
      data: null,
      errorMessage: 'PostgREST response data getter threw',
    };
  }
  if (rawData === OWN_PROP_WRITE_ONLY) {
    return {
      data: null,
      errorMessage: 'PostgREST response data is a write-only accessor',
    };
  }
  return {
    data: rawData,
    errorMessage: null,
  };
}

function wrapQueryBuilder(
  target: unknown,
  onRows: (rawRowCount: number) => void
): Record<string, unknown> {
  const wrapper: Record<string, unknown> = Object.create(null);
  for (const chainMethod of ['select', 'in', 'gt', 'order'] as const) {
    wrapper[chainMethod] = (...args: unknown[]) =>
      wrapQueryBuilder(callClientMethod(target, chainMethod, ...args), onRows);
  }
  wrapper.limit = async (n: number) => {
    const rawRes = await awaitQueryResult(callClientMethod(target, 'limit', n));
    const { data, errorMessage } = readSupabaseResponse(rawRes);
    if (errorMessage !== null) {
      return { data: null, error: { message: errorMessage } };
    }
    if (!safeIsArray(data)) {
      const dataDesc = data === null ? 'null' : typeof data;
      return {
        data: null,
        error: { message: `PostgREST returned non-array data (${dataDesc})` },
      };
    }
    const rawRows = denseArrayElements<unknown>(data, MAX_CATALOG_ARRAY_ITEMS, true);
    onRows(rawRows.length);
    const plainRows = rawRows.filter(isPlainRecord);
    return { data: plainRows, error: null };
  };
  return wrapper;
}

async function fetchCatalogTable<T>(
  supabase: RateSupabaseClient,
  table: string,
  columns: string
): Promise<T[]> {
  if (!resolveObjectMethod(supabase, 'from')) {
    throw new Error('Supabase client method "from" is not available');
  }
  let totalRawRows = 0;
  const guardedClient = Object.create(null) as Record<string, unknown>;
  guardedClient.from = (tableName: string) =>
    wrapQueryBuilder(callClientMethod(supabase, 'from', tableName), rawCount => {
      if (!Number.isSafeInteger(rawCount) || rawCount < 0) {
        throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
      }
      totalRawRows += rawCount;
      if (totalRawRows > MAX_CATALOG_ARRAY_ITEMS) {
        throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
      }
    });
  return sanitizePlainRows<T>(
    await fetchByKey<T>(guardedClient as unknown as RateSupabaseClient, table, columns, 'id')
  );
}

export const REVIEW_RISK_OWNER_MESSAGE =
  "Merchant review risk is written by Rate Services' MerchantRiskAuditor (DOS/Rate#1341); this job only reports.";

export function parseReviewRiskBackfillArgs(argv: readonly string[]): { apply: boolean } {
  if (!isPlainArray(argv)) {
    throw new Error('CLI arguments must be an array.');
  }
  const unsafeKey = hasUnsafeOwnKey(argv);
  if (unsafeKey === OWN_PROP_THREW || unsafeKey) {
    throw new Error('CLI arguments contain an unsafe property key.');
  }
  let rawLength: unknown = 0;
  try {
    rawLength = argv.length;
  } catch {
    throw new Error('CLI arguments length could not be read.');
  }
  if (
    typeof rawLength !== 'number' ||
    Object.is(rawLength, -0) ||
    !Number.isSafeInteger(rawLength) ||
    rawLength < 0 ||
    rawLength > MAX_CLI_ARGS
  ) {
    throw new Error('CLI arguments exceed allowed length bounds.');
  }

  let ownKeys: string[] = [];
  if (rawLength > 0) {
    try {
      ownKeys = Object.keys(argv);
    } catch {
      throw new Error('CLI argument could not be read.');
    }
    let numericCount = 0;
    for (let i = 0; i < ownKeys.length; i += 1) {
      const key = ownKeys[i]!;
      if (isCanonicalArrayIndex(key) && Number(key) < rawLength) {
        numericCount += 1;
      }
    }
    if (numericCount !== rawLength) {
      let allOwnNames: string[];
      try {
        allOwnNames = Object.getOwnPropertyNames(argv);
      } catch {
        throw new Error('CLI argument could not be read.');
      }
      let allIndexCount = 0;
      for (let i = 0; i < allOwnNames.length; i += 1) {
        const key = allOwnNames[i]!;
        if (isCanonicalArrayIndex(key) && Number(key) < rawLength) {
          allIndexCount += 1;
        }
      }
      if (allIndexCount !== rawLength) {
        throw new Error('CLI arguments must not contain sparse holes.');
      }
      throw new Error('CLI arguments must not contain non-enumerable elements.');
    }
  }

  const args: string[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    const indexKey = String(i);
    let hasIndex = false;
    let desc: PropertyDescriptor | undefined;
    try {
      hasIndex = objectHasOwn(argv, indexKey);
      if (hasIndex) {
        desc = Object.getOwnPropertyDescriptor(argv, indexKey);
      }
    } catch {
      throw new Error('CLI argument could not be read.');
    }
    if (!hasIndex) {
      throw new Error('CLI arguments must not contain sparse holes.');
    }
    if (!desc) {
      throw new Error('CLI argument could not be read.');
    }
    if (desc.enumerable !== true) {
      throw new Error('CLI arguments must not contain non-enumerable elements.');
    }
    if (
      (objectHasOwn(desc, 'get') || objectHasOwn(desc, 'set')) &&
      typeof desc.get !== 'function'
    ) {
      throw new Error('CLI argument is a write-only accessor.');
    }
    let item: unknown;
    try {
      item = argv[i];
    } catch {
      throw new Error('CLI argument could not be read.');
    }
    if (typeof item !== 'string') {
      throw new Error('CLI argument must be a string.');
    }
    if (item.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(item) || hasLoneSurrogate(item)) {
      throw new Error('CLI argument contains invalid characters or exceeds length bounds.');
    }
    appendArrayElement(args, item);
  }

  let apply = false;
  for (const arg of args) {
    if (arg === '--apply') {
      if (apply) throw new Error('--apply is repeated.');
      apply = true;
      continue;
    }
    throw new Error(`Unknown CLI argument: ${JSON.stringify(arg)}.`);
  }
  return { apply };
}

export async function loadAndScore(supabase: RateSupabaseClient): Promise<MerchantScore[]> {
  const merchants = await fetchCatalogTable<MerchantRow>(
    supabase,
    'merchants',
    MERCHANT_RISK_SELECT
  );
  const products = await fetchCatalogTable<ProductRow>(supabase, 'products', PRODUCT_RISK_SELECT);
  const reviews = await fetchCatalogTable<ReviewRow>(supabase, 'reviews', REVIEW_RISK_SELECT);
  const masters = await fetchCatalogTable<{ id: string; min_price: number | string | null }>(
    supabase,
    'master_products',
    'id, min_price'
  );
  const masterMinByCluster = new Map<string, number>();
  for (const m of masters) {
    if (!isPlainRecord(m)) continue;
    const clusterId = normalizeSafeId(ownProp(m, 'id'));
    if (!clusterId) continue;
    const rawMinPrice = readOwnPropStrict(m, 'min_price');
    if (isUnreadableProp(rawMinPrice)) continue;
    const price = toValidPrice(rawMinPrice);
    if (price !== null && Number.isFinite(price) && price > 0) {
      masterMinByCluster.set(clusterId, price);
    }
  }
  logger.info(
    'backfill.loaded',
    `Loaded ${merchants.length} merchants, ${products.length} listings, ${reviews.length} reviews.`,
    { merchants: merchants.length, products: products.length, reviews: reviews.length }
  );
  return scoreMerchants(new AiReviewAnalyzer(), merchants, products, reviews, masterMinByCluster);
}

export async function runReviewRiskBackfill(
  supabase: RateSupabaseClient,
  options: { apply?: boolean } = {}
): Promise<{ apply: boolean; scored: number; changed: number; written: number }> {
  if (!isPlainRecord(options)) {
    throw new Error('runReviewRiskBackfill options must be a plain object');
  }
  const unsafeOptKey = hasUnsafeOwnKey(options);
  if (unsafeOptKey === OWN_PROP_THREW || unsafeOptKey) {
    throw new Error('runReviewRiskBackfill options contains an unsafe property key');
  }
  const rawApply = readOwnPropStrict(options, 'apply');
  if (rawApply === OWN_PROP_THREW) {
    throw new Error('runReviewRiskBackfill could not read options.apply');
  }
  if (rawApply === OWN_PROP_WRITE_ONLY) {
    throw new Error('runReviewRiskBackfill options.apply is a write-only accessor');
  }
  if (rawApply !== undefined && typeof rawApply !== 'boolean') {
    throw new Error('runReviewRiskBackfill options.apply must be a boolean');
  }
  if (rawApply === true) {
    throw new Error(REVIEW_RISK_OWNER_MESSAGE);
  }
  const apply = false;
  const scores = await loadAndScore(supabase);
  const changed = scores.filter(s => s.previousScore !== s.risk.risk_score);
  for (const s of changed.slice(0, 25)) {
    logger.info(
      'backfill.change',
      `${s.merchantId}: ${s.previousScore ?? 'none'} -> ${s.risk.risk_score} (${s.risk.total_reviews} reviews${s.risk.price_anomaly_detected ? ', price anomaly' : ''})`,
      { merchantId: s.merchantId }
    );
  }
  const written = 0;
  logger.info(
    'backfill.summary',
    `Review risk report [read-only]: ${scores.length} sellers scored, ${changed.length} differ from the stored score.`,
    { apply, scored: scores.length, changed: changed.length, written }
  );
  return { apply, scored: scores.length, changed: changed.length, written };
}

export interface CreateRateSupabaseClientOptions {
  readonly createClientFn?: typeof import('@supabase/supabase-js').createClient;
  readonly resolveTargetFn?: typeof resolveBackfillSupabaseTarget;
}

export async function createRateSupabaseClientFromEnv(
  env: Record<string, string | undefined> = process.env,
  options?: CreateRateSupabaseClientOptions
): Promise<{ supabase: RateSupabaseClient; host: string }> {
  const safeEnv = validateEnvObject(env);
  let createClientFn: CreateRateSupabaseClientOptions['createClientFn'];
  let resolveTargetFn: CreateRateSupabaseClientOptions['resolveTargetFn'];
  if (options !== undefined) {
    if (!isPlainRecord(options)) {
      throw new Error('createRateSupabaseClientFromEnv options must be a plain object.');
    }
    const unsafeOptKey = hasUnsafeOwnKey(options);
    if (unsafeOptKey === OWN_PROP_THREW || unsafeOptKey) {
      throw new Error('createRateSupabaseClientFromEnv options contains an unsafe property key.');
    }
    createClientFn = readOptionalOwnFunction<
      NonNullable<CreateRateSupabaseClientOptions['createClientFn']>
    >(options, 'createClientFn', 'options.createClientFn');
    resolveTargetFn = readOptionalOwnFunction<
      NonNullable<CreateRateSupabaseClientOptions['resolveTargetFn']>
    >(options, 'resolveTargetFn', 'options.resolveTargetFn');
  }

  const rawUrl =
    readEnvString(safeEnv, 'SUPABASE_URL') || readEnvString(safeEnv, 'NEXT_PUBLIC_SUPABASE_URL');
  const alreadyReadKeyVars = new Set<string>(['SUPABASE_SECRET_KEY']);
  let key = readEnvString(safeEnv, 'SUPABASE_SECRET_KEY', { asciiPrintable: true });
  if (!key) {
    alreadyReadKeyVars.add('SUPABASE_KEY');
    key = readEnvString(safeEnv, 'SUPABASE_KEY', { asciiPrintable: true });
  }
  if (!rawUrl || !key) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }

  const resolveTarget = resolveTargetFn ?? resolveBackfillSupabaseTarget;
  let target: unknown;
  try {
    target = resolveTarget(rawUrl);
  } catch (err) {
    throw new Error(
      redactSecrets(err, collectClientErrorSecrets(safeEnv, key, alreadyReadKeyVars))
    );
  }
  const url = isPlainRecord(target) ? readOwnPropStrict(target, 'url') : undefined;
  const host = isPlainRecord(target) ? readOwnPropStrict(target, 'host') : undefined;
  if (
    typeof url !== 'string' ||
    !url.trim() ||
    url.length > MAX_ENV_CREDENTIAL_LENGTH ||
    /\p{Cc}/u.test(url) ||
    hasLoneSurrogate(url) ||
    typeof host !== 'string' ||
    !host.trim() ||
    host.length > MAX_ENV_CREDENTIAL_LENGTH ||
    /\p{Cc}/u.test(host) ||
    hasLoneSurrogate(host)
  ) {
    throw new Error('Missing or malformed SUPABASE_URL in environment.');
  }

  const clientFactory = createClientFn ?? (await import('@supabase/supabase-js')).createClient;
  let rawClient: unknown;
  try {
    rawClient = clientFactory(url, key, { auth: { persistSession: false } });
  } catch (err) {
    throw new Error(
      `Failed to initialize Supabase client: ${redactSecrets(err, collectClientErrorSecrets(safeEnv, key, alreadyReadKeyVars))}`
    );
  }
  const schemaFn = resolveObjectMethod<(name: 'rate') => RateSupabaseClient>(rawClient, 'schema');
  if (!schemaFn) {
    throw new Error('Supabase client method "schema" is not available');
  }
  let scopedClient: RateSupabaseClient;
  try {
    scopedClient = scopeSupabaseToRate({
      schema: schemaFn,
    } as unknown as Parameters<typeof scopeSupabaseToRate>[0]);
  } catch (err) {
    throw new Error(
      `Failed to scope Supabase client: ${redactSecrets(err, collectClientErrorSecrets(safeEnv, key, alreadyReadKeyVars))}`
    );
  }
  if (!resolveObjectMethod(scopedClient, 'from')) {
    throw new Error('Supabase client method "from" is not available');
  }
  return {
    supabase: scopedClient,
    host,
  };
}

function readEntryArgv1(argv: unknown): string | null {
  if (!isPlainArray(argv)) return null;
  if (hasUnsafeOwnKey(argv) !== false) return null;
  try {
    if (!objectHasOwn(argv, 1)) return null;
    const desc = Object.getOwnPropertyDescriptor(argv, 1);
    if (!desc) return null;
    if (desc.enumerable !== true) return null;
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
    const modulePath = fileURLToPath(moduleUrl);
    if (
      modulePath.length === 0 ||
      modulePath.length > MAX_PATH_ARG_LENGTH ||
      /\p{Cc}/u.test(modulePath) ||
      hasLoneSurrogate(modulePath)
    ) {
      return false;
    }
    const resolved = path.resolve(entryArg);
    const realEntry = realpathSync(resolved);
    const realModule = realpathSync(modulePath);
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
    const { apply } = parseReviewRiskBackfillArgs(rawArgv.slice(2));
    if (apply) {
      throw new Error(REVIEW_RISK_OWNER_MESSAGE);
    }
    if (cliEnvSnapshotError !== undefined) {
      throw cliEnvSnapshotError;
    }
    const { supabase, host } = await createRateSupabaseClientFromEnv(cliEnvSnapshot);
    // The host is not secret; it shows which project the report reads.
    logger.info('backfill.target', `Target: ${host} (read-only)`, { host });
    await runReviewRiskBackfill(supabase, { apply });
  })().catch((err: unknown) => {
    try {
      logger.error(
        'backfill.fatal',
        `Review risk report (read-only; Rate Services' MerchantRiskAuditor owns the stored risk) failed: ${formatErrorMessage(err, cliEnvSnapshot)}`
      );
    } catch {
      // Never allow fatal error logging failure to trigger an unhandled rejection.
    }
    process.exitCode = 1;
  });
}
