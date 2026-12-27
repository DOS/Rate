/**
 * Replaces dead pictures of published product masters (DOS/Rate#2868).
 *
 * The importer hotlinks marketplace CDN images. A file the CDN drops leaves a published master with
 * a broken thumbnail. This job probes the thumbnail and gallery of every published product master
 * (image-probe.ts). A master with a dead picture keeps its working ones; one with none takes the
 * first working pictures of its other listings. A master with no working picture anywhere is listed:
 * it needs a picture sourced by hand. It writes only `images` and `thumbnail` of `rate.master_products`.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm exec tsx src/shopee/jobs/repair-dead-images.ts                       (dry run: the plan)
 *   pnpm exec tsx src/shopee/jobs/repair-dead-images.ts --apply --expect <n>  (n = masters to change; stops before the first write unless it matches)
 *   ... --only <model_key,...>   Plans only these published masters (the dry run prints the list to paste); a key that is no published product master fails.
 *   ... --include-403            Treats HTTP 403 as dead so pinned hotlink-blocked masters can fall back to healthy listing CDN images (DOS/Rate#4531). Must be paired with --only.
 *
 * Unknown, repeated or `--flag=value` arguments fail.
 */
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { normalizeOnlyList, onlyHint, parseOnlyList } from '../only-filter.js';
import { assertOnlyKnownWithRenames } from '../renamed-keys.js';
import {
  probeImageUrlDetailed,
  planMasterImages,
  type ImageProbe,
  type MasterImagePlan,
} from '../image-probe.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('RepairDeadImagesJob');
const PAGE_SIZE = 1000;
const LISTING_CHUNK = 100;
const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CATALOG_ARRAY_ITEMS = 2_000_000;
const MAX_EMBED_ARRAY_ITEMS = 100;
const MAX_CLI_ARG_LENGTH = 65_536;
const MAX_CLI_ECHO_LENGTH = 120;
export const MAX_ENV_CREDENTIAL_LENGTH = 4096;
export const MAX_PAGES = Math.ceil(MAX_CATALOG_ARRAY_ITEMS / PAGE_SIZE) + 1;
export const MAX_LISTING_PAGES = Math.ceil(MAX_CATALOG_ARRAY_ITEMS / LISTING_CHUNK) + 1;
export const MAX_SLUG_LENGTH = 500;
const MAX_PATH_ARG_LENGTH = 1024;
const MAX_MODULE_URL_LENGTH = 4096;
const MAX_REDACT_INPUT_LENGTH = 16_384;
const MAX_REDACT_SCAN_LENGTH = 256 * 1024;
const MAX_PROTO_DEPTH = 32;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const OWN_PROP_WRITE_ONLY = Symbol('OWN_PROP_WRITE_ONLY');
const MALFORMED_ENVELOPE = Symbol('MALFORMED_ENVELOPE');
const objectHasOwn = Object.hasOwn;

const UNSAFE_OWN_KEYS = ['__proto__', 'constructor', 'prototype'] as const;
const ENV_SECRET_KEYS = [
  'SUPABASE_SECRET_KEY',
  'SUPABASE_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_PUBLISHABLE_KEY',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
] as const;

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

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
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

function safeInstanceOfPromise(value: unknown): value is Promise<unknown> {
  try {
    return value instanceof Promise;
  } catch {
    return false;
  }
}

function hasOwnStrict(obj: object, key: string): boolean | typeof OWN_PROP_THREW {
  try {
    return objectHasOwn(obj, key);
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

function isPlainEnvelope(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false;
  }
  try {
    Reflect.ownKeys(value);
    return !objectHasOwn(value, '__proto__');
  } catch {
    return false;
  }
}

function isStrictPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false;
  }
  try {
    Reflect.ownKeys(value);
    return hasUnsafeOwnKey(value) === false;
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
  return isStrictPlainRecord(value);
}

function validateEnvObject(env: unknown): Record<string, string | undefined> {
  if (!isEnvRecord(env)) {
    throw new Error('Environment must be a plain object.');
  }
  return env;
}

function isUnreadableProp(value: unknown): boolean {
  return value === OWN_PROP_THREW || value === OWN_PROP_WRITE_ONLY;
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

function readOwnString(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  return typeof value === 'string' ? value : null;
}

function readOwnNonEmptyId(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  if (typeof value !== 'string') return null;
  if (!value || /\p{Cc}/u.test(value) || hasLoneSurrogate(value) || isUnsafeObjectKey(value)) {
    return null;
  }
  return value;
}

function readOptionalOwnFunction<T extends (...args: never[]) => unknown>(
  record: Record<string, unknown>,
  key: string,
  label: string
): T | undefined {
  const value = readOwnPropStrict(record, key);
  if (value === OWN_PROP_THREW) {
    throw new Error(`${label} could not be read.`);
  }
  if (value === OWN_PROP_WRITE_ONLY) {
    throw new Error(`${label} is a write-only accessor.`);
  }
  if (value === undefined) return undefined;
  if (typeof value !== 'function') {
    throw new Error(`${label} must be a function.`);
  }
  return value as T;
}

function readEnvStringStrict(
  env: Record<string, string | undefined>,
  key: string,
  options?: { readonly asciiPrintable?: boolean }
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

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isUrlSchemeChar(code: number): boolean {
  return (
    isAsciiLetter(code) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2b ||
    code === 0x2d ||
    code === 0x2e
  );
}

function isUrlAuthorityTerminator(code: number): boolean {
  return (
    code <= 0x20 ||
    code === 0x2f ||
    code === 0x3f ||
    code === 0x23 ||
    code === 0x22 ||
    code === 0x60 ||
    code === 0x3c ||
    code === 0x3e ||
    code === 0x5c ||
    code === 0x7f ||
    code === 0xa0
  );
}

/**
 * Redacts `user[:pass]@` inside URL authorities in strictly O(n) linear time using `indexOf('://')`
 * (avoiding quadratic backtracking on long scheme-like runs without `://`).
 */
function redactUrlUserinfoLinear(input: string): string {
  let sep = input.indexOf('://');
  if (sep === -1) return input;
  let out = '';
  let copyFrom = 0;
  while (sep !== -1) {
    let schemeStart = sep;
    while (schemeStart > copyFrom && isUrlSchemeChar(input.charCodeAt(schemeStart - 1))) {
      schemeStart -= 1;
    }
    while (schemeStart < sep && !isAsciiLetter(input.charCodeAt(schemeStart))) {
      schemeStart += 1;
    }
    const authStart = sep + 3;
    if (schemeStart < sep) {
      let i = authStart;
      let lastAt = -1;
      while (i < input.length) {
        const code = input.charCodeAt(i);
        if (isUrlAuthorityTerminator(code) || (code > 0x7f && /\s/u.test(input[i]!))) {
          break;
        }
        if (code === 0x40) {
          lastAt = i;
        }
        i += 1;
      }
      if (lastAt > authStart) {
        const userinfo = input.slice(authStart, lastAt);
        const replacement = userinfo.includes(':') ? '[REDACTED]:[REDACTED]' : '[REDACTED]';
        out += input.slice(copyFrom, authStart);
        out += replacement;
        copyFrom = lastAt;
      }
      sep = input.indexOf('://', Math.max(authStart, i - 1));
    } else {
      sep = input.indexOf('://', authStart);
    }
  }
  if (copyFrom === 0) return input;
  out += input.slice(copyFrom);
  return out;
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
    if (!started && /\s/u.test(text[i]!)) {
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

function appendCandidateSpans(input: string, secret: string, spans: Array<[number, number]>): void {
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
        if (idx <= curEnd) {
          curEnd = idx + m;
        } else {
          appendArrayElement(spans, [curStart, curEnd]);
          curStart = idx;
          curEnd = idx + m;
        }
        pos = idx + m;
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
            if (matchStart <= curEnd) {
              if (matchEnd > curEnd) curEnd = matchEnd;
            } else {
              appendArrayElement(spans, [curStart, curEnd]);
              curStart = matchStart;
              curEnd = matchEnd;
            }
            j = lps[m - 1]!;
          }
        }
      }
    }
  }

  appendArrayElement(spans, [curStart, curEnd]);
}

function isKeyValueUnquotedStop(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return (
    code <= 0x20 ||
    code === 0x2c ||
    code === 0x3b ||
    code === 0x7d ||
    code === 0x22 ||
    code === 0x27 ||
    code === 0x7f ||
    code === 0xa0 ||
    (code > 0x7f && /\s/u.test(text[index]!))
  );
}

function isBearerUnquotedStop(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return (
    code <= 0x20 ||
    code === 0x22 ||
    code === 0x27 ||
    code === 0x60 ||
    code === 0x2c ||
    code === 0x3b ||
    code === 0x29 ||
    code === 0x7d ||
    code === 0x7f ||
    code === 0xa0 ||
    (code > 0x7f && /\s/u.test(text[index]!))
  );
}

/**
 * Scans a secret value starting at `start` in strictly O(n) linear time without backtracking.
 * Handles double/single quoted values (including trailing unmatched `\` at EOF), escaped-quote
 * JSON-in-JSON values (`\"...\"` / `\'...\'` with arbitrary consecutive backslash runs and
 * outer-quote termination), and unquoted values.
 */
function scanSecretValueEnd(
  text: string,
  start: number,
  isUnquotedStop: (input: string, index: number) => boolean
): number {
  const len = text.length;
  if (start >= len) return start;
  const first = text.charCodeAt(start);

  // Normal quoted value: "..." or '...'
  if (first === 0x22 || first === 0x27) {
    let i = start + 1;
    while (i < len) {
      const code = text.charCodeAt(i);
      if (code === 0x5c) {
        i += 2;
        continue;
      }
      if (code === first) {
        return i + 1;
      }
      i += 1;
    }
    return len;
  }

  // Escaped-quote value: \"...\" or \'...\' (e.g. JSON-encoded string inside JSON)
  if (first === 0x5c && start + 1 < len) {
    const quote = text.charCodeAt(start + 1);
    if (quote === 0x22 || quote === 0x27) {
      let i = start + 2;
      while (i < len) {
        const code = text.charCodeAt(i);
        if (code === quote) {
          // Bare outer quote terminates the embedded escaped-quote value cleanly.
          return i;
        }
        if (code === 0x5c) {
          let bsCount = 0;
          while (i + bsCount < len && text.charCodeAt(i + bsCount) === 0x5c) {
            bsCount += 1;
          }
          const afterBs = i + bsCount;
          if (afterBs >= len) {
            return len;
          }
          if (text.charCodeAt(afterBs) === quote) {
            if (bsCount % 2 === 0) {
              // Even backslashes before bare outer quote: consume backslashes, stop before quote.
              return afterBs;
            }
            if (bsCount % 4 === 1) {
              // Closing escaped quote (1, 5, 9... backslashes + quote).
              return afterBs + 1;
            }
            // Inner escaped quote (3, 7, 11... backslashes + quote): continue scanning.
            i = afterBs + 1;
            continue;
          }
          // Arbitrary backslash run followed by non-quote char (e.g. \\\n): consume all and continue.
          i = afterBs + 1;
          continue;
        }
        i += 1;
      }
      return len;
    }
  }

  // Unquoted value
  let i = start;
  while (i < len && !isUnquotedStop(text, i)) {
    i += 1;
  }
  return i;
}

const KEY_VALUE_SECRET_PREFIX_RE =
  /\b(?:authorization|apikey|api_key|x-api-key|next_public_supabase_[a-z_]{0,32}key|supabase_[a-z_]{0,32}key|password|access_token|refresh_token|api_secret|client_secret|secret|token)(?:\\?["'])?\s*[:=]\s*(?:(?:bearer|basic)\s+(?=\S))?/gi;

const STANDALONE_AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+/gi;

function redactKeyValueSecretsLinear(input: string): string {
  KEY_VALUE_SECRET_PREFIX_RE.lastIndex = 0;
  let out = '';
  let copyFrom = 0;
  let match: RegExpExecArray | null;
  while ((match = KEY_VALUE_SECRET_PREFIX_RE.exec(input)) !== null) {
    const matchStart = match.index;
    const valueStart = matchStart + match[0].length;
    if (valueStart >= input.length) break;
    const valueEnd = scanSecretValueEnd(input, valueStart, isKeyValueUnquotedStop);
    if (valueEnd <= valueStart) {
      KEY_VALUE_SECRET_PREFIX_RE.lastIndex = valueStart;
      continue;
    }
    const sepPrefix = match[0].replace(/(?:bearer|basic)\s+$/i, '');
    out += input.slice(copyFrom, matchStart);
    out += sepPrefix;
    out += '[REDACTED]';
    copyFrom = valueEnd;
    KEY_VALUE_SECRET_PREFIX_RE.lastIndex = valueEnd;
  }
  if (copyFrom === 0) return input;
  out += input.slice(copyFrom);
  return out;
}

function redactStandaloneAuthSchemesLinear(input: string): string {
  STANDALONE_AUTH_SCHEME_RE.lastIndex = 0;
  let out = '';
  let copyFrom = 0;
  let match: RegExpExecArray | null;
  while ((match = STANDALONE_AUTH_SCHEME_RE.exec(input)) !== null) {
    const matchStart = match.index;
    const valueStart = matchStart + match[0].length;
    if (valueStart >= input.length) break;
    const valueEnd = scanSecretValueEnd(input, valueStart, isBearerUnquotedStop);
    if (valueEnd <= valueStart) {
      STANDALONE_AUTH_SCHEME_RE.lastIndex = valueStart;
      continue;
    }
    out += input.slice(copyFrom, matchStart);
    out += `${match[1]!} [REDACTED]`;
    copyFrom = valueEnd;
    STANDALONE_AUTH_SCHEME_RE.lastIndex = valueEnd;
  }
  if (copyFrom === 0) return input;
  out += input.slice(copyFrom);
  return out;
}

/**
 * Finds all occurrences of every candidate secret in O(N + M) KMP time and merges
 * overlapping/adjacent spans before replacing so overlapping secrets never leave an unredacted
 * tail behind.
 */
function redactOverlappingCandidatesWithLimit(
  input: string,
  candidates: readonly string[],
  safeLimit: number | null
): { readonly text: string; readonly limit: number } {
  const limit = safeLimit ?? input.length;
  if (candidates.length === 0 || input.length === 0) {
    return { text: input, limit };
  }
  const allSpans: Array<[number, number]> = [];
  for (let c = 0; c < candidates.length; c += 1) {
    const secret = candidates[c]!;
    if (!secret) continue;
    appendCandidateSpans(input, secret, allSpans);
  }
  if (allSpans.length === 0) {
    return { text: input, limit };
  }
  allSpans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [];
  let mStart = allSpans[0]![0];
  let mEnd = allSpans[0]![1];
  for (let i = 1; i < allSpans.length; i += 1) {
    const [s, e] = allSpans[i]!;
    if (s <= mEnd) {
      if (e > mEnd) mEnd = e;
    } else {
      appendArrayElement(merged, [mStart, mEnd]);
      mStart = s;
      mEnd = e;
    }
  }
  appendArrayElement(merged, [mStart, mEnd]);

  let out = '';
  let cursor = 0;
  let mappedLimit = limit;
  const redactedTag = '[REDACTED]';
  for (let i = 0; i < merged.length; i += 1) {
    const [start, end] = merged[i]!;
    out += input.slice(cursor, start);
    out += redactedTag;
    if (safeLimit !== null) {
      if (end <= limit) {
        mappedLimit += redactedTag.length - (end - start);
      } else if (start < limit) {
        mappedLimit = out.length;
      }
    }
    cursor = end;
  }
  out += input.slice(cursor);
  return {
    text: out,
    limit: safeLimit !== null ? Math.max(0, mappedLimit) : out.length,
  };
}

function redactSecretPatterns(
  text: string,
  extraSecrets?: readonly (string | undefined)[]
): string {
  const seenCandidates = new Set<string>();
  const candidates: string[] = [];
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
      if (typeof secret === 'string' && secret.length <= MAX_ENV_CREDENTIAL_LENGTH * 2) {
        const sanitizedRaw = stripLoneSurrogates(secret).replace(/\p{Cc}+/gu, ' ');
        const trimmed = sanitizedRaw.trim();
        if (trimmed.length >= 6 && trimmed.length <= MAX_ENV_CREDENTIAL_LENGTH) {
          if (
            sanitizedRaw !== trimmed &&
            sanitizedRaw.length <= MAX_ENV_CREDENTIAL_LENGTH &&
            !seenCandidates.has(sanitizedRaw)
          ) {
            seenCandidates.add(sanitizedRaw);
            appendArrayElement(candidates, sanitizedRaw);
            if (sanitizedRaw.length > maxCandidateLength) {
              maxCandidateLength = sanitizedRaw.length;
            }
          }
          if (!seenCandidates.has(trimmed)) {
            seenCandidates.add(trimmed);
            appendArrayElement(candidates, trimmed);
            if (trimmed.length > maxCandidateLength) {
              maxCandidateLength = trimmed.length;
            }
          }
        }
      }
    }
  }

  const dropMargin = Math.max(MAX_ENV_CREDENTIAL_LENGTH, maxCandidateLength, 64);
  const scanLimit = MAX_REDACT_SCAN_LENGTH + dropMargin;
  const normalized = normalizeForRedaction(text, scanLimit);

  let out: string;
  if (normalized.truncated) {
    const safeLimit = Math.max(0, normalized.text.length - dropMargin);
    const mapped = redactOverlappingCandidatesWithLimit(normalized.text, candidates, safeLimit);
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
    out = redactOverlappingCandidatesWithLimit(normalized.text, candidates, null).text;
  }

  const redacted = redactStandaloneAuthSchemesLinear(
    redactKeyValueSecretsLinear(redactUrlUserinfoLinear(out))
  )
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
    for (const key of ENV_SECRET_KEYS) {
      const value = readOwnPropStrict(env, key);
      if (typeof value === 'string') {
        appendArrayElement(extraSecrets, value);
      }
    }
  }
  return extraSecrets;
}

function extractErrorText(raw: unknown): string {
  if (typeof raw === 'string') {
    return raw;
  }
  if (typeof raw === 'symbol') {
    try {
      return Symbol.prototype.toString.call(raw);
    } catch {
      return 'unknown error';
    }
  }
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
    return typeof msg === 'string' && msg.length > 0 ? msg : 'unknown error';
  }
  if (typeof raw === 'object' && raw !== null) {
    const ownMsg = readOwnPropStrict(raw, 'message');
    if (typeof ownMsg === 'string' && ownMsg.length > 0) {
      return ownMsg;
    }
    try {
      return String(raw);
    } catch {
      return 'unknown error';
    }
  }
  try {
    return String(raw);
  } catch {
    return 'unknown error';
  }
}

export function redactSecrets(
  raw: unknown,
  extraSecrets?: readonly (string | undefined)[]
): string {
  const text = extractErrorText(raw);
  const redacted = redactSecretPatterns(text, extraSecrets);
  if (redacted.length > 500) {
    const writtenSuffix = / \(\d+ written before it\)$/.exec(redacted);
    if (writtenSuffix) {
      const suffix = writtenSuffix[0];
      const headRaw = redacted.slice(0, redacted.length - suffix.length);
      const headBudget = Math.max(0, 500 - suffix.length);
      const head =
        headBudget >= 4
          ? `${truncateUtf16Safe(headRaw, headBudget - 3).trimEnd()}...`
          : truncateUtf16Safe(headRaw, headBudget).trimEnd();
      return `${head}${suffix}`.trimEnd() || 'unknown error';
    }
  }
  return truncateUtf16Safe(redacted, 500).trimEnd() || 'unknown error';
}

export function formatErrorMessage(
  err: unknown,
  env: unknown = typeof process !== 'undefined' ? process.env : undefined
): string {
  return redactSecrets(err, collectEnvSecrets(env));
}

function formatCliArgForError(raw: string): string {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const cleaned = stripLoneSurrogates(raw)
    .replace(/\p{Cf}+/gu, '')
    .replace(/\p{Cc}+/gu, ' ');
  const redacted = redactSecretPatterns(cleaned, collectEnvSecrets(env));
  const bounded =
    redacted.length > MAX_CLI_ECHO_LENGTH
      ? `${truncateUtf16Safe(redacted, MAX_CLI_ECHO_LENGTH - 3)}...`
      : redacted;
  return JSON.stringify(bounded);
}

function safeCoerceToString(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  try {
    return String(raw);
  } catch {
    return 'unknown';
  }
}

function sanitizeLoggedUrl(raw: unknown, maxUnits = 300): string {
  if (raw === null) return 'null';
  if (raw === undefined) return 'undefined';
  const text = safeCoerceToString(raw);
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const cleaned = stripLoneSurrogates(text).replace(/[\p{Cc}\p{Cf}]+/gu, '');
  const redacted = redactSecretPatterns(cleaned, collectEnvSecrets(env));
  return truncateUtf16Safe(redacted, maxUnits).trimEnd();
}

function sanitizeLoggedReason(raw: unknown, maxUnits = 200): string {
  const text = safeCoerceToString(raw);
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const cleaned = stripLoneSurrogates(text)
    .replace(/\p{Cf}+/gu, '')
    .replace(/\p{Cc}+/gu, ' ');
  const redacted = redactSecretPatterns(cleaned, collectEnvSecrets(env));
  return truncateUtf16Safe(redacted, maxUnits).trimEnd();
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
  const out: T[] = [];
  for (let i = 0; i < limit; i += 1) {
    try {
      if (Object.prototype.hasOwnProperty.call(value, i)) {
        out.push(value[i] as T);
      }
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return out;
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

function hasAccessorThenTrap(value: unknown): boolean {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return false;
  }
  try {
    let cur: object | null = value;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, 'then')) {
        const desc = Object.getOwnPropertyDescriptor(cur, 'then');
        if (desc && ('get' in desc || 'set' in desc)) {
          return true;
        }
        return false;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return false;
  } catch {
    return true;
  }
}

async function awaitQueryResult(value: unknown): Promise<{ readonly raw: unknown }> {
  if (safeInstanceOfPromise(value)) {
    const resolved = await value;
    return { raw: hasAccessorThenTrap(resolved) ? MALFORMED_ENVELOPE : resolved };
  }
  if ((typeof value === 'object' || typeof value === 'function') && value !== null) {
    try {
      Object.getPrototypeOf(value);
    } catch {
      return { raw: MALFORMED_ENVELOPE };
    }
  }
  const thenFn = resolveObjectMethod<
    (onFulfilled: (v: unknown) => void, onRejected: (err: unknown) => void) => unknown
  >(value, 'then');
  if (!thenFn) {
    if (hasAccessorThenTrap(value)) {
      return { raw: MALFORMED_ENVELOPE };
    }
    return { raw: value };
  }
  const resolved = await new Promise<unknown>((resolve, reject) => {
    thenFn(resolve, reject);
  });
  return { raw: hasAccessorThenTrap(resolved) ? MALFORMED_ENVELOPE : resolved };
}

function sanitizeSupabaseErrorText(raw: string, maxLen = 500): string {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const redacted = redactSecretPatterns(raw, collectEnvSecrets(env));
  return truncateUtf16Safe(redacted, maxLen).trimEnd();
}

function readSupabaseErrorMessage(rawError: unknown): string | null {
  if (rawError === undefined || rawError === null) return null;
  if (isUnreadableProp(rawError)) return 'unknown error';
  if (typeof rawError === 'string') {
    return sanitizeSupabaseErrorText(rawError) || 'unknown error';
  }
  if (typeof rawError === 'boolean') {
    return `unexpected error value (${String(rawError)})`;
  }
  if (typeof rawError === 'number') {
    return `unexpected error value (${Object.is(rawError, -0) ? '-0' : String(rawError)})`;
  }
  if (typeof rawError === 'bigint') {
    return `unexpected error value (${String(rawError)})`;
  }
  if (typeof rawError !== 'object' || safeIsArray(rawError)) {
    return 'unknown error';
  }
  const msg = readOwnPropStrict(rawError, 'message');
  if (isUnreadableProp(msg)) return 'unknown error';
  if (typeof msg === 'string') {
    const cleaned = sanitizeSupabaseErrorText(msg);
    if (cleaned) return cleaned;
  }
  const details = readOwnPropStrict(rawError, 'details');
  if (isUnreadableProp(details)) return 'unknown error';
  if (typeof details === 'string') {
    const cleaned = sanitizeSupabaseErrorText(details);
    if (cleaned) return cleaned;
  }
  const code = readOwnPropStrict(rawError, 'code');
  if (isUnreadableProp(code)) return 'unknown error';
  if (typeof code === 'string') {
    const cleaned = sanitizeSupabaseErrorText(code);
    if (cleaned) return cleaned;
  }
  return 'unknown error';
}

type SupabaseEnvelopeMode = 'read' | 'write';

type PostgrestStatusValidation =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false; readonly problem: string };

function validatePostgrestStatus(
  envelope: Record<string, unknown>,
  mode: SupabaseEnvelopeMode
): PostgrestStatusValidation {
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
  if (
    rawStatus < 200 ||
    rawStatus >= 300 ||
    rawStatus === 205 ||
    (mode === 'read' && rawStatus === 204)
  ) {
    return { ok: false, problem: `PostgREST returned HTTP status ${rawStatus}` };
  }
  return { ok: true, status: rawStatus };
}

function validateSupabaseDataArray(data: unknown): string | null {
  if (!safeIsArray(data)) {
    return 'PostgREST returned non-array data';
  }
  try {
    const len = data.length;
    if (typeof len !== 'number' || !Number.isInteger(len) || len < 0 || Object.is(len, -0)) {
      return 'PostgREST returned array with invalid length';
    }
  } catch {
    return 'PostgREST response data length getter threw';
  }
  return null;
}

function readSupabaseResponse(
  raw: unknown,
  mode: SupabaseEnvelopeMode = 'read'
): {
  data: unknown;
  hasData: boolean;
  status: number | undefined;
  errorMessage: string | null;
} {
  if (!isPlainEnvelope(raw)) {
    return {
      data: null,
      hasData: false,
      status: undefined,
      errorMessage: 'PostgREST returned a malformed response envelope',
    };
  }
  const hasError = hasOwnStrict(raw, 'error');
  const hasData = hasOwnStrict(raw, 'data');
  if (hasError === OWN_PROP_THREW || hasData === OWN_PROP_THREW) {
    return {
      data: null,
      hasData: false,
      status: undefined,
      errorMessage: 'PostgREST returned an unreadable response envelope',
    };
  }
  const rawError = hasError ? readOwnPropStrict(raw, 'error') : undefined;
  const errorMessage = readSupabaseErrorMessage(rawError);
  if (errorMessage !== null) {
    return { data: null, hasData: false, status: undefined, errorMessage };
  }

  const statusResult = validatePostgrestStatus(raw, mode);
  if (!statusResult.ok) {
    return { data: null, hasData: false, status: undefined, errorMessage: statusResult.problem };
  }

  if (!hasData && (!hasError || rawError === undefined)) {
    return {
      data: null,
      hasData: false,
      status: statusResult.status,
      errorMessage: 'PostgREST returned an empty response envelope',
    };
  }

  const rawData = hasData ? readOwnPropStrict(raw, 'data') : undefined;
  if (isUnreadableProp(rawData)) {
    return {
      data: null,
      hasData: false,
      status: statusResult.status,
      errorMessage: 'PostgREST response data getter threw',
    };
  }

  if (mode === 'read') {
    if (!hasData || rawData === undefined) {
      return {
        data: null,
        hasData: false,
        status: statusResult.status,
        errorMessage: 'PostgREST returned a response without data',
      };
    }
    return {
      data: rawData,
      hasData: true,
      status: statusResult.status,
      errorMessage: null,
    };
  }

  if (hasData && rawData === undefined) {
    return {
      data: null,
      hasData: false,
      status: statusResult.status,
      errorMessage: 'PostgREST returned an undefined write payload',
    };
  }

  return {
    data: hasData ? rawData : null,
    hasData,
    status: statusResult.status,
    errorMessage: null,
  };
}

function validateWriteResponseData(
  data: unknown,
  hasData: boolean,
  expectedId: string
): string | null {
  if (!hasData || data === null) {
    return null;
  }
  if (!safeIsArray(data)) {
    return 'PostgREST update returned unexpected non-array data';
  }
  const arrayErr = validateSupabaseDataArray(data);
  if (arrayErr !== null) {
    return arrayErr;
  }
  const len = data.length;
  if (len === 0) {
    return 'PostgREST update matched 0 rows';
  }
  if (len > 1) {
    return `PostgREST update returned ${len} rows (expected 1)`;
  }
  let hasFirst: boolean;
  try {
    hasFirst = Object.prototype.hasOwnProperty.call(data, 0);
  } catch {
    return 'PostgREST update returned unreadable row';
  }
  if (!hasFirst) {
    return 'PostgREST update returned sparse row';
  }
  let row: unknown;
  try {
    row = data[0];
  } catch {
    return 'PostgREST update returned unreadable row';
  }
  if (!isPlainEnvelope(row)) {
    return 'PostgREST update returned non-plain row';
  }
  const hasId = hasOwnStrict(row, 'id');
  if (hasId === OWN_PROP_THREW) {
    return 'PostgREST update returned row with unreadable id';
  }
  if (hasId) {
    const rowId = readOwnPropStrict(row, 'id');
    if (isUnreadableProp(rowId)) {
      return 'PostgREST update returned row with unreadable id';
    }
    if (rowId !== expectedId) {
      return 'PostgREST update returned mismatched row id';
    }
  }
  return null;
}

export interface DeadImageRepairArgs {
  apply: boolean;
  expect?: number;
  /** Plans only the published masters with these model_keys (the keys a dry run printed). */
  only?: readonly string[];
  /**
   * Treats HTTP 403 as dead so pinned hotlink-blocked masters can fall back to healthy listing
   * CDN images (DOS/Rate#4531). Must be paired with `only`.
   */
  include403?: boolean;
}

export interface MasterImageRepair {
  id: string;
  modelKey: string;
  slug: string;
  plan: MasterImagePlan;
}

export interface DeadImageRepairResult {
  scanned: number;
  replace: MasterImageRepair[];
  none: MasterImageRepair[];
  written: number;
}

const strings = (v: unknown): string[] =>
  denseArrayElements<unknown>(v, MAX_EMBED_ARRAY_ITEMS).filter(
    (x): x is string =>
      typeof x === 'string' && x.length > 0 && !/\p{Cc}/u.test(x) && !hasLoneSurrogate(x)
  );

export function parseDeadImageArgs(argv: readonly string[]): DeadImageRepairArgs {
  if (!safeIsArray(argv)) {
    throw new Error('CLI arguments must be an array.');
  }
  let rawLength = 0;
  try {
    rawLength = argv.length;
  } catch {
    throw new Error('CLI arguments length could not be read.');
  }
  if (!Number.isInteger(rawLength) || rawLength < 0 || rawLength > MAX_DENSE_ARRAY_ITEMS) {
    throw new Error('CLI arguments exceed allowed length bounds.');
  }

  const args: string[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    let hasIndex = false;
    let desc: PropertyDescriptor | undefined;
    try {
      hasIndex = objectHasOwn(argv, i);
      if (hasIndex) {
        desc = Object.getOwnPropertyDescriptor(argv, i);
      }
    } catch {
      throw new Error('CLI argument could not be read.');
    }
    if (!hasIndex) {
      throw new Error('CLI arguments must not contain sparse holes.');
    }
    if (
      !desc ||
      ((objectHasOwn(desc, 'get') || objectHasOwn(desc, 'set')) && typeof desc.get !== 'function')
    ) {
      throw new Error('CLI argument could not be read.');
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
  let include403 = false;
  let expectRaw: string | undefined;
  let onlyRaw: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--apply') {
      if (apply) throw new Error('--apply is repeated');
      apply = true;
    } else if (arg === '--include-403') {
      if (include403) throw new Error('--include-403 is repeated');
      include403 = true;
    } else if (arg === '--only') {
      if (onlyRaw !== undefined) throw new Error('--only is repeated');
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error('--only needs a value');
      onlyRaw = next;
      i++;
    } else if (arg === '--expect') {
      if (expectRaw !== undefined) throw new Error('--expect is repeated');
      const next = args[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error('--expect needs a value');
      expectRaw = next;
      i++;
    } else {
      throw new Error(`Unknown argument ${formatCliArgForError(arg)}`);
    }
  }
  let expect: number | undefined;
  if (expectRaw !== undefined) {
    if (!/^\d+$/.test(expectRaw)) {
      throw new Error(`--expect must be a whole number, got ${formatCliArgForError(expectRaw)}`);
    }
    const parsed = Number(expectRaw);
    if (!Number.isSafeInteger(parsed)) {
      throw new Error(
        `--expect must be a safe whole number, got ${formatCliArgForError(expectRaw)}`
      );
    }
    expect = parsed;
  }
  if (apply && expect === undefined) throw new Error('--apply needs --expect');
  const only = onlyRaw === undefined ? undefined : parseOnlyList(onlyRaw);
  if (include403 && only === undefined) {
    throw new Error('--include-403 requires --only <model_key,...>');
  }
  return {
    apply,
    ...(only !== undefined ? { only } : {}),
    ...(expect !== undefined ? { expect } : {}),
    ...(include403 ? { include403: true } : {}),
  };
}

export interface PlanDeadImageRepairsOptions {
  readonly maxPages?: number;
  readonly maxListingPages?: number;
}

function readOptionalPositivePageLimit(
  record: Record<string, unknown>,
  key: string,
  ceiling: number
): number | undefined {
  const value = readOwnPropStrict(record, key);
  if (value === OWN_PROP_THREW) {
    throw new Error(`planDeadImageRepairs could not read options.${key}`);
  }
  if (value === OWN_PROP_WRITE_ONLY) {
    throw new Error(`planDeadImageRepairs options.${key} is a write-only accessor`);
  }
  if (value === undefined) return undefined;
  if (
    typeof value !== 'number' ||
    Object.is(value, -0) ||
    !Number.isSafeInteger(value) ||
    value < 1
  ) {
    throw new Error(`planDeadImageRepairs requires options.${key} to be a positive integer`);
  }
  return Math.min(value, ceiling);
}

async function readAll<T>(
  label: string,
  page: (
    from: number,
    to: number
  ) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  maxPages = MAX_PAGES
): Promise<T[]> {
  const out: T[] = [];
  let totalRawRows = 0;
  for (let pageCount = 0, from = 0; pageCount < maxPages; pageCount += 1, from += PAGE_SIZE) {
    const { raw: rawRes } = await awaitQueryResult(page(from, from + PAGE_SIZE - 1));
    const { data, errorMessage } = readSupabaseResponse(rawRes, 'read');
    if (errorMessage !== null) throw new Error(`Failed to read ${label}: ${errorMessage}`);
    const arrayErr = validateSupabaseDataArray(data);
    if (arrayErr !== null) throw new Error(`Failed to read ${label}: ${arrayErr}`);
    const rows = denseArrayElements<unknown>(data, MAX_CATALOG_ARRAY_ITEMS, true);
    totalRawRows += rows.length;
    if (totalRawRows > MAX_CATALOG_ARRAY_ITEMS) {
      throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
    }
    for (const row of rows) {
      if (isPlainRecord(row)) {
        out.push(row as unknown as T);
      }
    }
    if (rows.length < PAGE_SIZE) return out;
  }
  throw new Error(`Failed to read ${label}: exceeded maximum page limit (${maxPages})`);
}

/** Probes every published product master and plans its pictures. Reads only. */
export async function planDeadImageRepairs(
  supabase: RateSupabaseClient,
  probe: ImageProbe,
  only?: readonly string[],
  options?: PlanDeadImageRepairsOptions
): Promise<{ scanned: number; replace: MasterImageRepair[]; none: MasterImageRepair[] }> {
  if (typeof probe !== 'function') {
    throw new Error('planDeadImageRepairs requires a probe function');
  }
  let effectiveMaxPages = MAX_PAGES;
  let effectiveMaxListingPages = MAX_LISTING_PAGES;
  if (options !== undefined) {
    if (!isStrictPlainRecord(options)) {
      throw new Error('planDeadImageRepairs options must be a plain object');
    }
    const optMaxPages = readOptionalPositivePageLimit(options, 'maxPages', MAX_PAGES);
    const optMaxListingPages = readOptionalPositivePageLimit(
      options,
      'maxListingPages',
      MAX_LISTING_PAGES
    );
    if (optMaxPages !== undefined) {
      effectiveMaxPages = optMaxPages;
    }
    if (optMaxListingPages !== undefined) {
      effectiveMaxListingPages = optMaxListingPages;
    } else if (optMaxPages !== undefined) {
      effectiveMaxListingPages = Math.min(optMaxPages, MAX_LISTING_PAGES);
    }
  }
  if (only !== undefined) {
    for (const k of only) {
      if (typeof k !== 'string' || hasLoneSurrogate(k)) {
        throw new Error('--only needs a comma-separated list of model_keys');
      }
    }
  }
  const masters = await readAll<Record<string, unknown>>(
    'master_products',
    (from, to) => {
      const q1 = callClientMethod(supabase, 'from', 'master_products');
      const q2 = callClientMethod(q1, 'select', 'id, slug, model_key, images, thumbnail');
      const q3 = callClientMethod(q2, 'eq', 'status', 'published');
      const q4 = callClientMethod(q3, 'eq', 'entity_type', 'product');
      const q5 = callClientMethod(q4, 'order', 'id');
      return callClientMethod(q5, 'range', from, to) as PromiseLike<{
        data: Record<string, unknown>[] | null;
        error: { message: string } | null;
      }>;
    },
    effectiveMaxPages
  );
  if (only !== undefined) {
    await assertOnlyKnownWithRenames(
      supabase,
      only,
      masters.flatMap(m => {
        const k = isPlainRecord(m) ? readOwnString(m, 'model_key') : null;
        return k && !hasLoneSurrogate(k) ? [k] : [];
      }),
      'published product master'
    );
  }
  const onlySet = only === undefined ? undefined : new Set(only);
  let scanned = 0;
  const replace: MasterImageRepair[] = [];
  const none: MasterImageRepair[] = [];
  for (const m of masters) {
    if (!isPlainRecord(m)) continue;
    const id = readOwnNonEmptyId(m, 'id');
    if (!id) continue;
    const rawModelKey = readOwnString(m, 'model_key');
    const modelKey =
      rawModelKey !== null && !/\p{Cc}/u.test(rawModelKey) && !hasLoneSurrogate(rawModelKey)
        ? rawModelKey
        : '';
    // Pinned run: masters outside the approved set are not probed, planned or counted.
    if (onlySet !== undefined && !onlySet.has(modelKey)) continue;
    const rawImages = readOwnPropStrict(m, 'images');
    const rawThumb = readOwnPropStrict(m, 'thumbnail');
    if (isUnreadableProp(rawImages) || isUnreadableProp(rawThumb)) continue;
    scanned++;
    const rawSlug = readOwnString(m, 'slug');
    const slug =
      rawSlug !== null && !hasLoneSurrogate(rawSlug)
        ? truncateUtf16Safe(rawSlug.replace(/\p{Cc}+/gu, ' '), MAX_SLUG_LENGTH)
        : '';
    const state = {
      images: strings(rawImages),
      thumbnail:
        typeof rawThumb === 'string' &&
        rawThumb.length > 0 &&
        !/\p{Cc}/u.test(rawThumb) &&
        !hasLoneSurrogate(rawThumb)
          ? rawThumb
          : null,
    };
    // A master whose own pictures all work needs no listing lookup: plan with none first.
    let plan = await planMasterImages(state, [], probe);
    if (plan.action === 'none') {
      const listingImages: string[][] = [];
      let totalListingRows = 0;
      let listingCompleted = false;
      for (
        let listingPageCount = 0, from = 0;
        listingPageCount < effectiveMaxListingPages;
        listingPageCount += 1, from += LISTING_CHUNK
      ) {
        const q1 = callClientMethod(supabase, 'from', 'products');
        const q2 = callClientMethod(q1, 'select', 'images');
        const q3 = callClientMethod(q2, 'eq', 'cluster_id', id);
        const q4 = callClientMethod(q3, 'order', 'last_crawled_at', {
          ascending: false,
          nullsFirst: false,
        });
        const tieBreakerOrder = resolveObjectMethod<
          (col: string, opts: { ascending: boolean }) => unknown
        >(q4, 'order');
        const q4Ordered = tieBreakerOrder ? tieBreakerOrder('id', { ascending: true }) : q4;
        const q5 = callClientMethod(q4Ordered, 'range', from, from + LISTING_CHUNK - 1);
        const { raw: rawRes } = await awaitQueryResult(q5);
        const { data, errorMessage } = readSupabaseResponse(rawRes, 'read');
        if (errorMessage !== null) {
          throw new Error(`Failed to read listings of ${slug}: ${errorMessage}`);
        }
        const arrayErr = validateSupabaseDataArray(data);
        if (arrayErr !== null) {
          throw new Error(`Failed to read listings of ${slug}: ${arrayErr}`);
        }
        const rows = denseArrayElements<unknown>(data, MAX_CATALOG_ARRAY_ITEMS, true);
        totalListingRows += rows.length;
        if (totalListingRows > MAX_CATALOG_ARRAY_ITEMS) {
          throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
        }
        for (const r of rows) {
          if (!isPlainRecord(r)) continue;
          const rImages = readOwnPropStrict(r, 'images');
          if (isUnreadableProp(rImages)) continue;
          listingImages.push(strings(rImages));
        }
        if (rows.length < LISTING_CHUNK) {
          listingCompleted = true;
          break;
        }
      }
      if (!listingCompleted) {
        throw new Error(
          `Failed to read listings of ${slug}: exceeded maximum page limit (${effectiveMaxListingPages})`
        );
      }
      plan = await planMasterImages(state, listingImages, probe);
    }
    const repair = { id, modelKey, slug, plan };
    if (plan.action === 'replace') replace.push(repair);
    else if (plan.action === 'none') none.push(repair);
  }
  return { scanned, replace, none };
}

/** The probe the CLI uses: answers with the verdict and the reason the dry run prints. */
export const DEFAULT_IMAGE_PROBE: ImageProbe = url => probeImageUrlDetailed(url);

/** Opt-in probe for pinned `--include-403 --only <keys>` runs (DOS/Rate#4531). */
export const INCLUDE_403_IMAGE_PROBE: ImageProbe = url =>
  probeImageUrlDetailed(url, { treat403AsDead: true });

function formatUpdateFailureMessage(slug: string, detail: string, written: number): string {
  const suffix = ` (${written} written before it)`;
  const fullPrefix = `Updating ${slug} failed: `;
  if (fullPrefix.length + detail.length + suffix.length <= 500) {
    return `${fullPrefix}${detail}${suffix}`;
  }
  const boundedSlug = slug.length > 120 ? `${truncateUtf16Safe(slug, 117).trimEnd()}...` : slug;
  const prefix = `Updating ${boundedSlug} failed: `;
  const detailBudget = Math.max(0, 500 - prefix.length - suffix.length);
  const boundedDetail =
    detail.length <= detailBudget
      ? detail
      : detailBudget >= 4
        ? `${truncateUtf16Safe(detail, detailBudget - 3).trimEnd()}...`
        : truncateUtf16Safe(detail, detailBudget).trimEnd();
  return `${prefix}${boundedDetail}${suffix}`;
}

export async function repairDeadImagesWith(
  supabase: RateSupabaseClient,
  args: DeadImageRepairArgs,
  probe?: ImageProbe
): Promise<DeadImageRepairResult> {
  if (!isPlainRecord(args)) {
    throw new Error('repairDeadImagesWith requires a plain args object');
  }
  const rawApply = readOwnPropStrict(args, 'apply');
  if (isUnreadableProp(rawApply) || typeof rawApply !== 'boolean') {
    throw new Error('repairDeadImagesWith requires args.apply to be a boolean');
  }
  const rawExpect = readOwnPropStrict(args, 'expect');
  if (isUnreadableProp(rawExpect)) {
    throw new Error('repairDeadImagesWith could not read args.expect');
  }
  let expectVal: number | undefined;
  if (rawExpect !== undefined) {
    if (typeof rawExpect !== 'number' || !Number.isSafeInteger(rawExpect) || rawExpect < 0) {
      throw new Error('repairDeadImagesWith requires args.expect to be a whole number');
    }
    expectVal = Object.is(rawExpect, -0) ? 0 : rawExpect;
  }
  const rawInclude403 = readOwnPropStrict(args, 'include403');
  if (isUnreadableProp(rawInclude403)) {
    throw new Error('repairDeadImagesWith could not read args.include403');
  }
  if (rawInclude403 !== undefined && typeof rawInclude403 !== 'boolean') {
    throw new Error('repairDeadImagesWith requires args.include403 to be a boolean');
  }
  const include403 = rawInclude403 === true;
  if (probe !== undefined && typeof probe !== 'function') {
    throw new Error('repairDeadImagesWith requires a probe function');
  }

  const rawOnly = readOwnPropStrict(args, 'only');
  if (isUnreadableProp(rawOnly)) {
    throw new Error('repairDeadImagesWith could not read args.only');
  }
  const only = normalizeOnlyList(rawOnly);
  if (only !== undefined && only.some(hasLoneSurrogate)) {
    throw new Error('--only needs a comma-separated list of model_keys');
  }
  if (include403 && only === undefined) {
    throw new Error('--include-403 requires --only <model_key,...>');
  }
  const baseProbe: ImageProbe =
    probe === undefined ? (include403 ? INCLUDE_403_IMAGE_PROBE : DEFAULT_IMAGE_PROBE) : probe;
  const effectiveProbe: ImageProbe =
    include403 && probe !== undefined
      ? async url => {
          const answer = await baseProbe(url);
          if (
            typeof answer === 'object' &&
            answer !== null &&
            answer.verdict === 'unknown' &&
            answer.reason === 'http 403'
          ) {
            return { verdict: 'dead', reason: 'http 403' };
          }
          return answer;
        }
      : baseProbe;
  const { scanned, replace, none } = await planDeadImageRepairs(supabase, effectiveProbe, only);
  const logDead = (r: MasterImageRepair): void => {
    for (const d of r.plan.deadDetails) {
      // A URL comes from the database: drop control/invisible chars, redact secrets, bound length.
      const url = sanitizeLoggedUrl(d.url, 300);
      const reason = sanitizeLoggedReason(d.reason, 200);
      logger.info('images.dead', `${r.slug}: dead ${url} (${reason})`, {
        masterId: r.id,
        url,
        reason,
      });
    }
  };
  for (const r of replace) {
    const safeThumbnail = sanitizeLoggedUrl(r.plan.thumbnail, 300);
    logger.info(
      'images.replace',
      `${r.slug}: ${r.plan.dead.length} dead, ${r.plan.kept} kept${r.plan.unprobed > 0 ? ` (${r.plan.unprobed} not probed, kept as they are)` : ''}, thumbnail -> ${safeThumbnail}${r.plan.fromListing ? ' (from another listing)' : ''}`,
      { masterId: r.id, dead: r.plan.dead.length, kept: r.plan.kept, unprobed: r.plan.unprobed }
    );
    logDead(r);
  }
  for (const r of none) {
    logger.warn(
      'images.none',
      `${r.slug}: no working picture in the gallery or the listings (${r.plan.dead.length} dead): source one by hand`,
      { masterId: r.id }
    );
    logDead(r);
  }
  const matches = expectVal === undefined ? undefined : replace.length === expectVal;
  logger.info(
    'images.plan',
    `Plan [mode=${rawApply ? 'APPLY' : 'DRY-RUN'}]: ${replace.length} of ${scanned} published master(s) get new pictures, ${none.length} have no working picture${expectVal === undefined ? '' : `, expected ${expectVal}${matches ? '' : ' (MISMATCH)'}`}`,
    { replace: replace.length, none: none.length, scanned, expect: expectVal }
  );
  const pin = onlyHint(replace.map(r => r.modelKey).filter(Boolean));
  if (pin !== null) {
    logger.info('images.only', `To pin this plan: ${pin}`);
  }
  if (matches === false) {
    throw new Error(
      `--expect ${String(expectVal)} does not match the plan (${replace.length} master(s)): nothing written`
    );
  }
  if (!rawApply) return { scanned, replace, none, written: 0 };

  let written = 0;
  for (const r of replace) {
    const mpTable = callClientMethod(supabase, 'from', 'master_products');
    const mpUp = callClientMethod(mpTable, 'update', {
      images: r.plan.images,
      thumbnail: r.plan.thumbnail,
    });
    const mpEqId = callClientMethod(mpUp, 'eq', 'id', r.id);
    const mpEqStatus = callClientMethod(mpEqId, 'eq', 'status', 'published');
    const { raw: rawRes } = await awaitQueryResult(mpEqStatus);
    const { data, hasData, errorMessage } = readSupabaseResponse(rawRes, 'write');
    if (errorMessage !== null) {
      throw new Error(formatUpdateFailureMessage(r.slug, errorMessage, written));
    }
    const writeErr = validateWriteResponseData(data, hasData, r.id);
    if (writeErr !== null) {
      throw new Error(formatUpdateFailureMessage(r.slug, writeErr, written));
    }
    written++;
    logger.info('images.written', `${r.slug}: pictures replaced`, { masterId: r.id });
  }
  return { scanned, replace, none, written };
}

export interface CreateRateSupabaseClientOptions {
  readonly createClientFn?: typeof import('@supabase/supabase-js').createClient;
  readonly resolveTargetFn?: typeof resolveBackfillSupabaseTarget;
}

export async function createRateSupabaseClientFromEnv(
  env: Record<string, string | undefined> = process.env,
  options?: CreateRateSupabaseClientOptions
): Promise<RateSupabaseClient> {
  const safeEnv = validateEnvObject(env);
  let createClientFn: CreateRateSupabaseClientOptions['createClientFn'];
  let resolveTargetFn: CreateRateSupabaseClientOptions['resolveTargetFn'];
  if (options !== undefined) {
    if (!isStrictPlainRecord(options)) {
      throw new Error('createRateSupabaseClientFromEnv options must be a plain object.');
    }
    createClientFn = readOptionalOwnFunction<
      NonNullable<CreateRateSupabaseClientOptions['createClientFn']>
    >(options, 'createClientFn', 'options.createClientFn');
    resolveTargetFn = readOptionalOwnFunction<
      NonNullable<CreateRateSupabaseClientOptions['resolveTargetFn']>
    >(options, 'resolveTargetFn', 'options.resolveTargetFn');
  }

  const rawUrl =
    readEnvStringStrict(safeEnv, 'SUPABASE_URL') ||
    readEnvStringStrict(safeEnv, 'NEXT_PUBLIC_SUPABASE_URL');
  const key =
    readEnvStringStrict(safeEnv, 'SUPABASE_SECRET_KEY', { asciiPrintable: true }) ||
    readEnvStringStrict(safeEnv, 'SUPABASE_KEY', { asciiPrintable: true });
  if (!rawUrl || !key) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }

  const secrets: Array<string | undefined> = [key, ...collectEnvSecrets(safeEnv)];
  const resolveTarget = resolveTargetFn ?? resolveBackfillSupabaseTarget;
  let target: unknown;
  try {
    target = resolveTarget(rawUrl);
  } catch (err) {
    throw new Error(redactSecrets(err, secrets));
  }
  const url = isPlainRecord(target) ? readOwnPropStrict(target, 'url') : undefined;
  if (
    typeof url !== 'string' ||
    url.length === 0 ||
    url.length > MAX_ENV_CREDENTIAL_LENGTH ||
    /\p{Cc}/u.test(url) ||
    /\s/u.test(url) ||
    hasLoneSurrogate(url)
  ) {
    throw new Error('Missing or malformed SUPABASE_URL in environment.');
  }

  const clientFactory = createClientFn ?? (await import('@supabase/supabase-js')).createClient;
  let rawClient: unknown;
  try {
    rawClient = clientFactory(url, key, { auth: { persistSession: false } });
  } catch (err) {
    throw new Error(`Failed to initialize Supabase client: ${redactSecrets(err, secrets)}`);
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
    throw new Error(`Failed to scope Supabase client: ${redactSecrets(err, secrets)}`);
  }
  if (!resolveObjectMethod(scopedClient, 'from')) {
    throw new Error('Supabase client method "from" is not available');
  }
  return scopedClient;
}

function readEntryArgv1(argv: unknown): string | null {
  if (!isPlainArray(argv)) return null;
  if (hasUnsafeOwnKey(argv) !== false) return null;
  try {
    if (!objectHasOwn(argv, 1)) return null;
    const desc = Object.getOwnPropertyDescriptor(argv, 1);
    if (!desc || desc.enumerable !== true) return null;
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

export function isDirectExecutionPath(
  entryArg: unknown,
  moduleUrl: unknown = import.meta.url
): boolean {
  if (
    typeof entryArg !== 'string' ||
    entryArg.length === 0 ||
    entryArg.length > MAX_PATH_ARG_LENGTH ||
    /\p{Cc}/u.test(entryArg) ||
    hasLoneSurrogate(entryArg)
  ) {
    return false;
  }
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
    const resolvedEntry = path.resolve(entryArg);
    const resolvedModule = path.resolve(modulePath);
    const canonicalize = (filePath: string): string => {
      try {
        return realpathSync(filePath);
      } catch {
        return filePath;
      }
    };
    return canonicalize(resolvedEntry) === canonicalize(resolvedModule);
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

const isDirectExecution = isDirectExecutionPath(
  readEntryArgv1(typeof process !== 'undefined' ? process.argv : undefined),
  import.meta.url
);

if (isDirectExecution) {
  void (async () => {
    loadDotenv();
    const rawArgv =
      typeof process !== 'undefined' && isPlainArray(process.argv) ? process.argv : [];
    const args = parseDeadImageArgs(rawArgv.slice(2));
    await repairDeadImagesWith(await createRateSupabaseClientFromEnv(process.env), args);
  })().catch((err: unknown) => {
    try {
      const env = typeof process !== 'undefined' ? process.env : undefined;
      logger.error('images.fatal', `Dead image repair failed: ${formatErrorMessage(err, env)}`);
    } catch {
      // Never allow fatal error logging failure to trigger an unhandled rejection.
    }
    process.exitCode = 1;
  });
}
