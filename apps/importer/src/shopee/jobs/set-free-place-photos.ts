/**
 * Guarded free place-thumbnail importer from official websites and Wikimedia Commons (DOS/Rate#4676).
 *
 * Populates legal, cacheable `thumbnail` + `images` on published `place` masters that currently
 * have no picture, from two free sources in strict priority order:
 *   1. Official place website (`place_details.website` / `metadata.source_url`) `og:image`,
 *      `twitter:image`, or JSON-LD `image` / `photo` (rejecting logos, favicons, 1x1 pixels,
 *      placeholders, and all OTA/aggregator/social hosts).
 *   2. Wikimedia Commons (`commons.wikimedia.org` API) by geosearch (`<= 250 m` + name token
 *      overlap) or exact place name + city/province search, verifying a free license (`CC-BY`,
 *      `CC-BY-SA`, `CC0`, `Public domain`) and recording license/attribution metadata.
 *
 * Google Places photos, OTA photos, social media images, and unattributed search results are
 * never scraped or cached.
 *
 * Usage (from apps/importer, with target database env loaded):
 *   pnpm exec tsx src/shopee/jobs/set-free-place-photos.ts --category hotels --limit 50
 *   pnpm exec tsx src/shopee/jobs/set-free-place-photos.ts --category hotels --apply --expect <n>
 *   pnpm exec tsx src/shopee/jobs/set-free-place-photos.ts --only <slug1,slug2> --apply --expect <n>
 *   pnpm exec tsx src/shopee/jobs/set-free-place-photos.ts --revert <snapshot>
 *   pnpm exec tsx src/shopee/jobs/set-free-place-photos.ts --revert <snapshot> --apply --expect <n>
 */

import { constants as fsConstants, realpathSync } from 'node:fs';
import { lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { createImporterLogger } from '../logger.js';
import {
  fetchBody,
  fetchPage,
  type FetchBodyOptions,
  type FetchedBody,
} from '../official-site-fetch.js';
import { assertOnlyKnown, onlyHint, parseOnlyList } from '../only-filter.js';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import {
  MAX_PHOTO_BYTES,
  resolvePlacePhoto,
  type PickedPlacePhoto,
  type PlacePhotoDeps,
  type PlacePhotoPickResult,
  type PlacePhotoSource,
  type WikimediaGeoHit,
  type WikimediaImageInfo,
} from '../place-photo-picker.js';
import { effectiveProvinceCode, UNRESOLVED_PLACE_PROVINCE } from '../place-province.js';
import type { RateSupabaseClient } from '../types.js';
import {
  DEFAULT_SNAPSHOT_DIR,
  createRateSupabaseClientFromEnv,
  describeDbError,
} from './rekey-previous-slugs.js';

const logger = createImporterLogger('SetFreePlacePhotosJob');

const PAGE_SIZE = 1000;
export const MAX_PLACE_PHOTO_PAGES = 1_000;
export const MAX_CLI_ARGS = 256;
export const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
const IN_CHUNK = 100;
const FETCH_CONCURRENCY = 4;
const MAX_FETCH_CONCURRENCY = 32;
const MAX_CLI_ARG_LENGTH = 4096;
const MAX_ONLY_ARG_LENGTH = 65_536;
const MAX_ONLY_ITEMS = 20_000;
const MAX_PATH_ARG_LENGTH = 1024;
const MAX_MODULE_URL_LENGTH = 4096;
const MAX_ENV_CREDENTIAL_LENGTH = 4096;
const MAX_REDACT_INPUT_LENGTH = 16_384;
const MAX_REDACT_SCAN_LENGTH = 256 * 1024;
const MAX_RECOVERY_SNAPSHOT_LABEL_LENGTH = 120;
const MAX_RECOVERY_PLACE_LABEL_LENGTH = 80;
const MAX_PROTO_DEPTH = 32;
const MAX_SNAPSHOT_CREATED_AT_LENGTH = 128;
const MAX_SANITIZE_DEPTH = 16;
const MAX_SAMPLES = 10;
const COMMONS_API_BASE = 'https://commons.wikimedia.org/w/api.php';
const MAX_COMMONS_API_BYTES = 600_000;
const DEFAULT_COMMONS_GEO_RADIUS_M = 250;
const MISSING_ENV_ERROR = 'Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.';
const OWN_PROP_THREW = Symbol('place-photo-own-prop-threw');
const OWN_PROP_WRITE_ONLY = Symbol('place-photo-own-prop-write-only');
const objectHasOwn = Object.hasOwn;

const UNSAFE_OWN_KEYS = ['__proto__', 'constructor', 'prototype'] as const;
const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set(UNSAFE_OWN_KEYS);
const UNSAFE_METHOD_KEYS: ReadonlySet<string> = new Set([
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

const ENV_SECRET_KEYS = [
  'SUPABASE_SECRET_KEY',
  'SUPABASE_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_PUBLISHABLE_KEY',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
] as const;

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

function isHexDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function parseJsonUnicodeEscape(value: string, backslashIndex: number): number {
  if (backslashIndex + 5 >= value.length || value.charCodeAt(backslashIndex + 1) !== 0x75) {
    return -1;
  }
  for (let j = backslashIndex + 2; j < backslashIndex + 6; j += 1) {
    if (!isHexDigit(value.charCodeAt(j))) return -1;
  }
  return Number.parseInt(value.slice(backslashIndex + 2, backslashIndex + 6), 16);
}

function hasJsonEscapedLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length;) {
    if (value.charCodeAt(i) !== 0x5c) {
      i += 1;
      continue;
    }
    if (i + 1 >= value.length) break;
    const next = value.charCodeAt(i + 1);
    if (next === 0x5c) {
      i += 2;
      continue;
    }
    if (next === 0x75) {
      const code = parseJsonUnicodeEscape(value, i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const pairCode =
          i + 6 < value.length && value.charCodeAt(i + 6) === 0x5c
            ? parseJsonUnicodeEscape(value, i + 6)
            : -1;
        if (pairCode >= 0xdc00 && pairCode <= 0xdfff) {
          i += 12;
          continue;
        }
        return true;
      }
      if (code >= 0xdc00 && code <= 0xdfff) {
        return true;
      }
      if (code >= 0) {
        i += 6;
        continue;
      }
    }
    i += 2;
  }
  return false;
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

function isPlainArray(value: unknown): value is unknown[] {
  if (!safeIsArray(value)) return false;
  try {
    if (Object.getPrototypeOf(value) !== Array.prototype) return false;
    return !objectHasOwn(value, '__proto__');
  } catch {
    return false;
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

function isStrictPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    Reflect.ownKeys(value);
    const unsafe = hasUnsafeOwnKey(value);
    return unsafe === false;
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

function readOwnStrictWithDescriptor(obj: object, key: string): unknown {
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

function isUnreadableProp(value: unknown): boolean {
  return value === OWN_PROP_THREW || value === OWN_PROP_WRITE_ONLY;
}

function readOptionalOwnFunction<T extends (...args: never[]) => unknown>(
  record: Record<string, unknown>,
  key: string,
  label: string
): T | undefined {
  const value = readOwnStrictWithDescriptor(record, key);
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

function resolveObjectMethod<T extends (...args: never[]) => unknown>(
  obj: unknown,
  methodName: string
): T | null {
  if (
    typeof obj !== 'object' ||
    obj === null ||
    safeIsArray(obj) ||
    UNSAFE_METHOD_KEYS.has(methodName.toLowerCase())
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

function readEnvVarStrict(
  env: Record<string, string | undefined>,
  key: string,
  options?: { readonly asciiPrintable?: boolean }
): string {
  const value = readOwnStrictWithDescriptor(env, key);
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

function hasValidUrlSchemeBefore(text: string, sepIndex: number): boolean {
  for (let i = sepIndex - 1; i >= 0; i -= 1) {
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

function isJsWhitespaceAt(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code <= 0x7f) {
    return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  }
  return /\s/.test(text[index]!);
}

function isUrlAuthorityTerminatorAt(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return (
    code === 0x2f || // '/'
    code === 0x3f || // '?'
    code === 0x23 || // '#'
    code === 0x22 || // '"'
    code === 0x60 || // '`'
    code === 0x3c || // '<'
    code === 0x3e || // '>'
    code === 0x5c || // '\'
    isJsWhitespaceAt(text, index)
  );
}

function redactUrlUserinfo(input: string): string {
  let searchFrom = 0;
  let emitPos = 0;
  let out = '';

  while (searchFrom < input.length) {
    const sep = input.indexOf('://', searchFrom);
    if (sep === -1) break;
    const afterScheme = sep + 3;
    if (!hasValidUrlSchemeBefore(input, sep)) {
      searchFrom = afterScheme;
      continue;
    }

    let i = afterScheme;
    let colonIdx = -1;
    let atIdx = -1;
    while (i < input.length) {
      const code = input.charCodeAt(i);
      if (isUrlAuthorityTerminatorAt(input, i)) {
        break;
      }
      if (code === 0x40) {
        atIdx = i;
      } else if (code === 0x3a && colonIdx === -1) {
        colonIdx = i;
      }
      i += 1;
    }

    if (atIdx > afterScheme) {
      out += input.slice(emitPos, afterScheme);
      if (colonIdx > afterScheme && colonIdx + 1 < atIdx) {
        out += '[REDACTED]:[REDACTED]@';
      } else {
        out += '[REDACTED]@';
      }
      emitPos = atIdx + 1;
      searchFrom = atIdx + 1;
    } else {
      searchFrom = afterScheme;
    }
  }

  if (emitPos === 0) return input;
  return `${out}${input.slice(emitPos)}`;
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

function appendCandidateSpans(
  input: string,
  secret: string,
  spans: Array<{ start: number; end: number }>
): void {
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
        appendArrayElement(spans, { start: curStart, end: curEnd });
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
              appendArrayElement(spans, { start: curStart, end: curEnd });
              curStart = matchStart;
              curEnd = matchEnd;
            }
            j = lps[m - 1]!;
          }
        }
      }
    }
  }

  appendArrayElement(spans, { start: curStart, end: curEnd });
}

function redactCandidatesWithLimit(
  input: string,
  candidates: readonly string[],
  safeLimit: number | null
): { readonly text: string; readonly limit: number } {
  const fallbackLimit = safeLimit ?? input.length;
  if (input.length === 0 || candidates.length === 0) {
    return { text: input, limit: fallbackLimit };
  }

  const seen = new Set<string>();
  const spans: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const secret = candidates[i];
    if (!secret || seen.has(secret)) continue;
    seen.add(secret);
    appendCandidateSpans(input, secret, spans);
  }

  if (spans.length === 0) {
    return { text: input, limit: fallbackLimit };
  }

  spans.sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: Array<{ start: number; end: number }> = [];
  let curStart = spans[0]!.start;
  let curEnd = spans[0]!.end;
  for (let i = 1; i < spans.length; i += 1) {
    const span = spans[i]!;
    if (span.start < curEnd) {
      if (span.end > curEnd) curEnd = span.end;
    } else {
      appendArrayElement(merged, { start: curStart, end: curEnd });
      curStart = span.start;
      curEnd = span.end;
    }
  }
  appendArrayElement(merged, { start: curStart, end: curEnd });

  let out = '';
  let pos = 0;
  let mappedLimit = safeLimit ?? 0;
  for (let i = 0; i < merged.length; i += 1) {
    const span = merged[i]!;
    if (span.start > pos) {
      out += input.slice(pos, span.start);
    }
    out += '[REDACTED]';
    if (safeLimit !== null) {
      if (span.end <= safeLimit) {
        mappedLimit += '[REDACTED]'.length - (span.end - span.start);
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

function redactSecretPatterns(
  text: string,
  extraSecrets?: readonly (string | undefined)[]
): string {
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
      if (typeof secret === 'string') {
        const sanitizedRaw = stripLoneSurrogates(secret).replace(/\p{Cc}+/gu, ' ');
        const trimmed = sanitizedRaw.trim();
        if (trimmed.length >= 6) {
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
    candidates.sort((a, b) => b.length - a.length);
  }

  // Normalize control characters and leading whitespace across a generous 256 KiB scan window
  // so long tokens (e.g. a 20 KiB Bearer header) never push a trailing secret past a cut point.
  // If an extreme >256 KiB string is truncated, redact all candidates across the full buffer
  // first, then drop at least max(MAX_ENV_CREDENTIAL_LENGTH, maxCandidateLength) chars plus any
  // partial trailing non-whitespace token BEFORE regex shrinking, and append `[truncated]`.
  const dropMargin = Math.max(MAX_ENV_CREDENTIAL_LENGTH, maxCandidateLength, 64);
  const scanLimit = MAX_REDACT_SCAN_LENGTH + dropMargin;
  const normalized = normalizeForRedaction(text, scanLimit);

  let out: string;
  if (normalized.truncated) {
    const safeLimit = Math.max(0, normalized.text.length - dropMargin);
    const mapped = redactCandidatesWithLimit(normalized.text, candidates, safeLimit);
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
    out = redactCandidatesWithLimit(normalized.text, candidates, null).text;
  }

  const redacted = redactUrlUserinfo(out)
    .replace(
      /(\b(?:authorization|apikey|api_key|x-api-key|next_public_supabase_[a-z_]*key|supabase_[a-z_]*key|password)(?:\\?"|\\?')?\s*[:=]\s*)(?:(?:bearer|basic)\s+)?(?:"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|'(?:\\[\s\S]|[^'\\])*(?:'|\\?$)|\\"(?:[^"\\]|\\\\\\\\|\\\\\\"|\\{1,3}[^"\\])*(?:\\*"|\\*$)|\\'(?:[^'\\]|\\\\\\\\|\\\\\\'|\\{1,3}[^'\\])*(?:\\*'|\\*$)|[^\s,;}"']+)/gi,
      '$1[REDACTED]'
    )
    .replace(/\b(Bearer|Basic)\s+[^\s"'`,;)}]+/gi, '$1 [REDACTED]')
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
      const value = readOwnStrictWithDescriptor(env, key);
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
    const ownMsg = readOwnStrictWithDescriptor(raw, 'message');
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
  return truncateUtf16Safe(redacted, 500).trimEnd() || 'unknown error';
}

export function formatErrorMessage(
  err: unknown,
  env: unknown = typeof process !== 'undefined' ? process.env : undefined
): string {
  return redactSecrets(err, collectEnvSecrets(env));
}

function mergeWithProcessEnvSecrets(
  extraSecrets?: readonly (string | undefined)[]
): Array<string | undefined> {
  const combined: Array<string | undefined> = [];
  const envSecrets = collectEnvSecrets(typeof process !== 'undefined' ? process.env : undefined);
  for (let i = 0; i < envSecrets.length; i += 1) {
    appendArrayElement(combined, envSecrets[i]);
  }
  if (extraSecrets) {
    for (let i = 0; i < extraSecrets.length; i += 1) {
      if (objectHasOwn(extraSecrets, i)) {
        appendArrayElement(combined, extraSecrets[i]);
      }
    }
  }
  return combined;
}

function formatBoundedSnapshotPath(
  snapshotPath: string | undefined,
  extraSecrets?: readonly (string | undefined)[]
): string {
  if (!snapshotPath) return 'none';
  const combined = mergeWithProcessEnvSecrets(extraSecrets);
  const clean = redactSecretPatterns(snapshotPath, combined);
  if (!clean) return 'none';
  if (clean.length <= MAX_RECOVERY_SNAPSHOT_LABEL_LENGTH) return clean;
  const base = path.basename(clean);
  if (base && base.length + 4 <= MAX_RECOVERY_SNAPSHOT_LABEL_LENGTH) {
    return `.../${base}`;
  }
  const tailBudget = MAX_RECOVERY_SNAPSHOT_LABEL_LENGTH - 3;
  return `...${truncateUtf16Safe(stripLoneSurrogates(clean.slice(-tailBudget)), tailBudget)}`;
}

function formatBoundedPlaceLabel(
  label: string,
  extraSecrets?: readonly (string | undefined)[]
): string {
  const combined = mergeWithProcessEnvSecrets(extraSecrets);
  const clean = redactSecretPatterns(label, combined);
  if (!clean) return 'unknown';
  if (clean.length <= MAX_RECOVERY_PLACE_LABEL_LENGTH) return clean;
  return `${truncateUtf16Safe(clean, MAX_RECOVERY_PLACE_LABEL_LENGTH - 3)}...`;
}

function formatBoundedWriteErrorDetail(
  err: unknown,
  extraSecrets: readonly (string | undefined)[],
  maxUnits: number
): string {
  const combined = mergeWithProcessEnvSecrets(extraSecrets);
  const redacted = redactSecretPatterns(extractErrorText(err), combined) || 'unknown error';
  if (redacted.length <= maxUnits) {
    return redacted;
  }
  // Preserve critical trailing item-rollback / post-error recovery notes within `maxUnits`
  // by budgeting the note separately from the leading DB error text.
  const noteMarkers = [
    ' (item rollback failed: ',
    ' (master state unknown because post-error read failed: ',
    ' (post-error check shows master holds the job photo; item left in place)',
  ];
  let noteStart = -1;
  for (const marker of noteMarkers) {
    const idx = redacted.lastIndexOf(marker);
    if (idx !== -1 && idx > noteStart) {
      noteStart = idx;
    }
  }
  if (noteStart > 0) {
    const head = redacted.slice(0, noteStart);
    const note = redacted.slice(noteStart);
    const minHeadBudget = Math.min(head.length, 48);
    const maxNoteBudget = Math.max(
      64,
      Math.floor(maxUnits * 0.55),
      Math.max(0, maxUnits - minHeadBudget)
    );
    const boundedNote =
      note.length <= maxNoteBudget
        ? note
        : `${truncateUtf16Safe(note, maxNoteBudget - 1).trimEnd()})`;
    const headBudget = Math.max(0, maxUnits - boundedNote.length);
    if (headBudget <= 3) {
      return truncateUtf16Safe(boundedNote.trimStart(), maxUnits).trimEnd() || 'unknown error';
    }
    const boundedHead =
      head.length <= headBudget ? head : `${truncateUtf16Safe(head, headBudget - 3).trimEnd()}...`;
    return `${boundedHead}${boundedNote}`;
  }
  return truncateUtf16Safe(redacted, maxUnits).trimEnd() || 'unknown error';
}

function formatErrorWithSecrets(
  err: unknown,
  extraSecrets?: readonly (string | undefined)[],
  maxUnits = 500
): string {
  const combined = mergeWithProcessEnvSecrets(extraSecrets);
  const text = extractErrorText(err);
  const redacted = redactSecretPatterns(text, combined);
  return truncateUtf16Safe(redacted, maxUnits).trimEnd() || 'unknown error';
}

function validateExtraSecretsArg(raw: unknown, label: string): readonly (string | undefined)[] {
  if (raw === undefined) return [];
  if (!isPlainArray(raw)) {
    throw new Error(`${label} must be an array`);
  }
  const unsafeKey = hasUnsafeOwnKey(raw);
  if (unsafeKey === OWN_PROP_THREW || unsafeKey) {
    throw new Error(`${label} contains an unsafe property key`);
  }
  let len: unknown;
  try {
    len = raw.length;
  } catch {
    throw new Error(`${label} length could not be read`);
  }
  if (
    typeof len !== 'number' ||
    Object.is(len, -0) ||
    !Number.isSafeInteger(len) ||
    len < 0 ||
    len > 64
  ) {
    throw new Error(`${label} exceeds allowed length bounds`);
  }
  const out: Array<string | undefined> = [];
  for (let i = 0; i < len; i += 1) {
    const indexKey = String(i);
    let hasIndex = false;
    let desc: PropertyDescriptor | undefined;
    try {
      hasIndex = objectHasOwn(raw, indexKey);
      if (hasIndex) {
        desc = Object.getOwnPropertyDescriptor(raw, indexKey);
      }
    } catch {
      throw new Error(`${label}[${i}] could not be read`);
    }
    if (!hasIndex || !desc || desc.enumerable !== true) {
      throw new Error(`${label} must not contain sparse holes`);
    }
    if (
      (objectHasOwn(desc, 'get') || objectHasOwn(desc, 'set')) &&
      typeof desc.get !== 'function'
    ) {
      throw new Error(`${label}[${i}] is a write-only accessor`);
    }
    let val: unknown;
    try {
      val = raw[i];
    } catch {
      throw new Error(`${label}[${i}] could not be read`);
    }
    if (val !== undefined && typeof val !== 'string') {
      throw new Error(`${label}[${i}] must be a string or undefined`);
    }
    appendArrayElement(out, val);
  }
  return out;
}

function isErrnoCode(err: unknown, code: string): boolean {
  return (
    typeof err === 'object' && err !== null && readOwnStrictWithDescriptor(err, 'code') === code
  );
}

class UnsafeFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeFileError';
  }
}

async function isAllowedSystemRootSymlink(
  cur: string,
  segmentIndex: number,
  realpathFn: typeof realpath
): Promise<boolean> {
  if (
    process.platform !== 'darwin' ||
    segmentIndex !== 0 ||
    (cur !== '/var' && cur !== '/tmp' && cur !== '/etc')
  ) {
    return false;
  }
  try {
    return (await realpathFn(cur)) === `/private${cur}`;
  } catch {
    return false;
  }
}

async function assertNoSymlinkPath(
  resolvedPath: string,
  lstatFn: typeof lstat,
  realpathFn: typeof realpath,
  label: string
): Promise<void> {
  const { root } = path.parse(resolvedPath);
  const rest = resolvedPath.slice(root.length);
  const rawSegments = rest.split(path.sep);
  const segments: string[] = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i]!;
    if (seg.length > 0) appendArrayElement(segments, seg);
  }
  let cur = root;
  for (let i = 0; i < segments.length; i += 1) {
    cur = path.join(cur, segments[i]!);
    let st: Awaited<ReturnType<typeof lstat>>;
    try {
      st = await lstatFn(cur);
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT')) {
        return;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      if (await isAllowedSystemRootSymlink(cur, i, realpathFn)) {
        continue;
      }
      throw new UnsafeFileError(`${label} must not traverse a symbolic link: ${cur}`);
    }
    if (!st.isDirectory()) {
      throw new UnsafeFileError(`${label} is not a directory: ${cur}`);
    }
  }
}

async function readRegularFileUtf8NoFollow(
  resolvedPath: string,
  maxBytes: number,
  label: string,
  openFn: typeof open = open,
  expectedIdentity?: CreatedFileIdentity | null
): Promise<string> {
  const flags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await openFn(resolvedPath, flags);
  } catch (err) {
    if (isErrnoCode(err, 'ELOOP')) {
      throw new UnsafeFileError(`${label} must not be a symbolic link: ${resolvedPath}`);
    }
    if (isErrnoCode(err, 'EISDIR')) {
      throw new UnsafeFileError(`${label} is not a regular file: ${resolvedPath}`);
    }
    throw err;
  }
  let decoded = '';
  let hasErr = false;
  let hasPendingCloseErr = false;
  let pendingCloseErr: unknown;
  try {
    const st = await handle.stat();
    if (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) {
      throw new UnsafeFileError(`${label} must not be a symbolic link: ${resolvedPath}`);
    }
    if (!st.isFile()) {
      throw new UnsafeFileError(`${label} is not a regular file: ${resolvedPath}`);
    }
    if (expectedIdentity !== undefined && expectedIdentity !== null) {
      const readIdentity = readFileIdentity(st);
      if (readIdentity !== null && !sameFileIdentity(expectedIdentity, readIdentity)) {
        throw new UnsafeFileError(
          `${label} was replaced before read-back verification: ${resolvedPath}`
        );
      }
    }
    if (!Number.isSafeInteger(st.size) || st.size < 0 || Object.is(st.size, -0)) {
      throw new Error(`${label} has invalid file size (${st.size} bytes)`);
    }
    if (st.size > maxBytes) {
      throw new Error(
        `${label} exceeds maximum allowed size (${st.size} bytes > ${maxBytes} bytes)`
      );
    }
    const readChunks: Buffer[] = [];
    let total = 0;
    const chunkSize = 65_536;
    while (true) {
      const remaining = maxBytes - total + 1;
      const toRead = Math.min(chunkSize, remaining);
      const buf = Buffer.allocUnsafe(toRead);
      const readResult = await handle.read(buf, 0, toRead, null);
      const bytesRead =
        typeof readResult === 'object' && readResult !== null
          ? readOwnStrictWithDescriptor(readResult, 'bytesRead')
          : undefined;
      if (
        isUnreadableProp(bytesRead) ||
        typeof bytesRead !== 'number' ||
        Object.is(bytesRead, -0) ||
        !Number.isSafeInteger(bytesRead) ||
        bytesRead < 0 ||
        bytesRead > toRead
      ) {
        throw new Error(`${label} read returned invalid byte count`);
      }
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new Error(`${label} exceeds maximum allowed size (max ${maxBytes} bytes)`);
      }
      appendArrayElement(readChunks, bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
    }
    const combined = Buffer.concat(readChunks, total);
    try {
      decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(combined);
    } catch {
      throw new Error(`${label} contains invalid UTF-8 or lone UTF-16 surrogates`);
    }
  } catch (err) {
    hasErr = true;
    throw err;
  } finally {
    try {
      await handle.close();
    } catch (closeErr) {
      if (hasErr) {
        logger.warn(
          'place_photos.file_close',
          `Failed to close ${label} handle for ${resolvedPath}: ${formatErrorMessage(closeErr)}`
        );
      } else {
        hasPendingCloseErr = true;
        pendingCloseErr = closeErr;
      }
    }
  }
  if (hasPendingCloseErr) {
    throw pendingCloseErr;
  }
  return decoded;
}

interface CreatedFileIdentity {
  readonly dev: number | bigint;
  readonly ino: number | bigint;
}

function readFileIdentity(st: unknown): CreatedFileIdentity | null {
  if (typeof st !== 'object' || st === null) return null;
  const dev = readOwnStrictWithDescriptor(st, 'dev');
  const ino = readOwnStrictWithDescriptor(st, 'ino');
  const validId = (v: unknown): v is number | bigint =>
    (typeof v === 'bigint' && v >= 0n) ||
    (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && !Object.is(v, -0));
  if (!validId(dev) || !validId(ino)) return null;
  if (ino === 0 || ino === 0n) return null;
  return { dev, ino };
}

function sameFileIdentity(a: CreatedFileIdentity, b: CreatedFileIdentity): boolean {
  try {
    return BigInt(a.dev) === BigInt(b.dev) && BigInt(a.ino) === BigInt(b.ino);
  } catch {
    return false;
  }
}

async function cleanupRegularFileInDir(
  filePath: string,
  expectedRealDir: string,
  label: string,
  lstatFn: typeof lstat,
  realpathFn: typeof realpath,
  unlinkFn: typeof unlink,
  expectedIdentity: CreatedFileIdentity | null
): Promise<void> {
  if (expectedIdentity === null) {
    logger.warn(
      'place_photos.file_cleanup',
      `Skipped cleanup of ${label} ${filePath}: created file identity (dev/ino) could not be verified`
    );
    return;
  }
  try {
    const realParent = await realpathFn(path.dirname(filePath));
    if (realParent !== expectedRealDir) {
      return;
    }
    const cleanupStat = await lstatFn(filePath);
    if (cleanupStat.isSymbolicLink() || !cleanupStat.isFile()) {
      return;
    }
    const currentIdentity = readFileIdentity(cleanupStat);
    if (currentIdentity === null || !sameFileIdentity(expectedIdentity, currentIdentity)) {
      logger.warn(
        'place_photos.file_cleanup',
        `Skipped cleanup of ${label} ${filePath}: file identity (dev/ino) no longer matches created file`
      );
      return;
    }
    await unlinkFn(filePath);
  } catch (cleanupErr) {
    if (!isErrnoCode(cleanupErr, 'ENOENT')) {
      logger.warn(
        'place_photos.file_cleanup',
        `Failed to clean up partial ${label} ${filePath}: ${formatErrorMessage(cleanupErr)}`
      );
    }
  }
}

async function writeRegularFileExclusiveNoFollow(
  resolvedPath: string,
  text: string,
  label: string,
  openFn: typeof open = open,
  cleanupContext?: {
    readonly expectedRealDir: string;
    readonly lstatFn: typeof lstat;
    readonly realpathFn: typeof realpath;
    readonly unlinkFn: typeof unlink;
  }
): Promise<CreatedFileIdentity | null> {
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await openFn(resolvedPath, flags, 0o600);
  } catch (err) {
    if (isErrnoCode(err, 'ELOOP')) {
      throw new UnsafeFileError(`${label} must not be a symbolic link: ${resolvedPath}`);
    }
    if (isErrnoCode(err, 'EISDIR')) {
      throw new UnsafeFileError(`${label} is not a regular file: ${resolvedPath}`);
    }
    throw err;
  }
  let createdIdentity: CreatedFileIdentity | null = null;
  let hasErr = false;
  let caughtErr: unknown;
  let hasPendingCloseErr = false;
  let pendingCloseErr: unknown;
  try {
    const st = await handle.stat();
    if (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) {
      throw new UnsafeFileError(`${label} must not be a symbolic link: ${resolvedPath}`);
    }
    if (!st.isFile()) {
      throw new UnsafeFileError(`${label} is not a regular file: ${resolvedPath}`);
    }
    createdIdentity = readFileIdentity(st);
    const buf = Buffer.from(text, 'utf8');
    let offset = 0;
    while (offset < buf.length) {
      const writeResult = await handle.write(buf, offset, buf.length - offset, null);
      const bytesWritten =
        typeof writeResult === 'object' && writeResult !== null
          ? readOwnStrictWithDescriptor(writeResult, 'bytesWritten')
          : undefined;
      if (
        isUnreadableProp(bytesWritten) ||
        typeof bytesWritten !== 'number' ||
        Object.is(bytesWritten, -0) ||
        !Number.isSafeInteger(bytesWritten) ||
        bytesWritten <= 0 ||
        bytesWritten > buf.length - offset
      ) {
        throw new Error(`${label} write returned invalid byte count`);
      }
      offset += bytesWritten;
    }
  } catch (err) {
    hasErr = true;
    caughtErr = err;
  } finally {
    try {
      await handle.close();
    } catch (closeErr) {
      if (hasErr) {
        logger.warn(
          'place_photos.file_close',
          `Failed to close ${label} handle for ${resolvedPath}: ${formatErrorMessage(closeErr)}`
        );
      } else {
        hasPendingCloseErr = true;
        pendingCloseErr = closeErr;
      }
    }
  }
  if (hasErr || hasPendingCloseErr) {
    const finalErr = hasErr ? caughtErr : pendingCloseErr;
    if (cleanupContext && !(finalErr instanceof UnsafeFileError)) {
      await cleanupRegularFileInDir(
        resolvedPath,
        cleanupContext.expectedRealDir,
        label,
        cleanupContext.lstatFn,
        cleanupContext.realpathFn,
        cleanupContext.unlinkFn,
        createdIdentity
      );
    }
    throw finalErr;
  }
  return createdIdentity;
}

function validateSafePathArg(value: unknown, flagName: string): string {
  if (typeof value !== 'string') {
    throw new Error(`${flagName} must be a non-empty path`);
  }
  if (
    value.trim() === '' ||
    value.length > MAX_PATH_ARG_LENGTH ||
    /\p{Cc}/u.test(value) ||
    hasLoneSurrogate(value)
  ) {
    throw new Error(
      `${flagName} must be a non-empty path without control characters or lone surrogates`
    );
  }
  if (value === '..' || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(value)) {
    throw new Error(`${flagName} must not contain path traversal segments (..)`);
  }
  return value;
}

function validateSnapshotCreatedAt(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('createdAt must be a non-empty string');
  }
  if (
    value.trim() === '' ||
    value.length > MAX_SNAPSHOT_CREATED_AT_LENGTH ||
    /\p{Cc}/u.test(value) ||
    hasLoneSurrogate(value)
  ) {
    throw new Error(
      'createdAt must be a non-empty timestamp without control characters or lone surrogates'
    );
  }
  if (/[\\/]/.test(value) || value.includes('..') || !/^[0-9A-Za-z._:+-]+$/.test(value)) {
    throw new Error(`createdAt contains unsafe path characters: ${JSON.stringify(value)}`);
  }
  return value;
}

function isUnsafeObjectKey(key: string): boolean {
  return UNSAFE_OBJECT_KEYS.has(key);
}

function safeErrorMessage(err: unknown): string {
  if (err instanceof Error && typeof err.message === 'string') return err.message;
  try {
    return String(err);
  } catch {
    return 'unknown error';
  }
}

/* ------------------------------------------------------------------------------------------ */
/* Arguments                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export interface PlacePhotoArgs {
  readonly apply: boolean;
  readonly expect?: number;
  readonly category?: string;
  readonly limit?: number;
  readonly only?: readonly string[];
  readonly snapshotDir?: string;
  readonly revert?: string;
  readonly reportJson?: string;
}

export function parsePlacePhotoArgs(argv: readonly string[]): PlacePhotoArgs {
  if (!isPlainArray(argv)) {
    throw new Error('CLI arguments must be an array.');
  }
  const unsafeArgvKey = hasUnsafeOwnKey(argv);
  if (unsafeArgvKey === OWN_PROP_THREW || unsafeArgvKey) {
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

  if (rawLength > 0) {
    let ownKeys: string[];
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

  const tokens: string[] = [];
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
    appendArrayElement(tokens, item);
  }

  const flags = new Set<string>();
  const values = new Map<string, string>();
  const valued = new Set([
    '--expect',
    '--category',
    '--limit',
    '--only',
    '--snapshot-dir',
    '--revert',
    '--report-json',
  ]);

  for (let i = 0; i < tokens.length; i += 1) {
    const arg = tokens[i]!;
    if (arg.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(arg) || hasLoneSurrogate(arg)) {
      throw new Error('CLI argument contains invalid characters or exceeds length bounds.');
    }
    if (arg === '--apply') {
      if (flags.has(arg)) throw new Error(`${arg} is repeated`);
      flags.add(arg);
    } else if (valued.has(arg)) {
      const value = tokens[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      const maxLength = arg === '--only' ? MAX_ONLY_ARG_LENGTH : MAX_CLI_ARG_LENGTH;
      if (value.length > maxLength || /\p{Cc}/u.test(value) || hasLoneSurrogate(value)) {
        throw new Error(
          `${arg} has a value that is too long or holds a control character or lone surrogate`
        );
      }
      if (values.has(arg)) throw new Error(`${arg} is repeated`);
      values.set(arg, value);
      i += 1;
    } else {
      throw new Error(`unknown or malformed argument ${JSON.stringify(arg)}`);
    }
  }

  const apply = flags.has('--apply');
  let expect: number | undefined;
  const expectRaw = values.get('--expect');
  if (expectRaw !== undefined) {
    const parsedExpect = Number(expectRaw);
    if (
      !/^\d+$/.test(expectRaw.trim()) ||
      Object.is(parsedExpect, -0) ||
      !Number.isSafeInteger(parsedExpect)
    ) {
      throw new Error(`--expect needs a whole number, got ${JSON.stringify(expectRaw)}`);
    }
    expect = parsedExpect;
  }

  let limit: number | undefined;
  const limitRaw = values.get('--limit');
  if (limitRaw !== undefined) {
    const parsedLimit = Number(limitRaw);
    if (
      !/^\d+$/.test(limitRaw.trim()) ||
      Object.is(parsedLimit, -0) ||
      !Number.isSafeInteger(parsedLimit) ||
      parsedLimit < 1
    ) {
      throw new Error(`--limit needs a positive integer, got ${JSON.stringify(limitRaw)}`);
    }
    limit = parsedLimit;
  }

  let category: string | undefined;
  const categoryRaw = values.get('--category');
  if (categoryRaw !== undefined) {
    const trimmed = categoryRaw.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,120}$/.test(trimmed)) {
      throw new Error(`--category needs a valid category slug, got ${JSON.stringify(categoryRaw)}`);
    }
    category = trimmed;
  }

  const snapshotDirRaw = values.get('--snapshot-dir');
  const snapshotDir =
    snapshotDirRaw !== undefined
      ? validateSafePathArg(snapshotDirRaw, '--snapshot-dir')
      : undefined;
  const revertRaw = values.get('--revert');
  const revert = revertRaw !== undefined ? validateSafePathArg(revertRaw, '--revert') : undefined;
  const reportJsonRaw = values.get('--report-json');
  const reportJson =
    reportJsonRaw !== undefined ? validateSafePathArg(reportJsonRaw, '--report-json') : undefined;

  if (apply && expect === undefined) throw new Error('--apply needs --expect <masters>');
  if (!apply && expect !== undefined) throw new Error('--expect only goes with --apply');
  if (!apply && snapshotDir !== undefined) {
    throw new Error('--snapshot-dir only goes with --apply');
  }

  if (revert !== undefined) {
    if (snapshotDir !== undefined) {
      throw new Error('--revert reads a snapshot: it takes no --snapshot-dir');
    }
    if (values.has('--only')) {
      throw new Error('--revert reads a snapshot: it takes no --only');
    }
    if (category !== undefined) {
      throw new Error('--revert reads a snapshot: it takes no --category');
    }
    if (limit !== undefined) {
      throw new Error('--revert reads a snapshot: it takes no --limit');
    }
  }
  if (reportJson !== undefined && (apply || revert !== undefined)) {
    throw new Error('--report-json only goes with a dry run of the plan');
  }

  const only = values.has('--only') ? parseOnlyList(values.get('--only')!, 'slugs') : undefined;

  return {
    apply,
    ...(expect !== undefined ? { expect } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(only !== undefined ? { only } : {}),
    ...(snapshotDir !== undefined ? { snapshotDir } : {}),
    ...(revert !== undefined ? { revert } : {}),
    ...(reportJson !== undefined ? { reportJson } : {}),
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Store types                                                                                */
/* ------------------------------------------------------------------------------------------ */

export interface PlaceMasterRow {
  readonly id: string;
  readonly slug: string;
  readonly model_key: string;
  readonly name: string;
  readonly category_id: string | null;
  readonly category_slug: string | null;
  readonly item_id: string | null;
  readonly images: readonly string[];
  readonly thumbnail: string | null;
  readonly metadata: Record<string, unknown>;
  readonly updated_at: string;
  readonly website: string | null;
  readonly province_code: string | null;
  readonly address: string | null;
  readonly geo_lat: number | null;
  readonly geo_lng: number | null;
}

export interface PlaceItemRow {
  readonly id: string;
  readonly images: readonly string[];
  readonly thumbnail: string | null;
}

export interface PlacePhotoWrite {
  readonly masterId: string;
  readonly itemId: string | null;
  readonly slug: string;
  readonly modelKey: string;
  readonly name: string;
  readonly categorySlug: string | null;
  readonly photoUrl: string;
  readonly source: PlacePhotoSource;
  readonly imageSource: Record<string, unknown>;
  readonly previous: {
    readonly master: {
      readonly images: readonly string[];
      readonly thumbnail: string | null;
      readonly metadata: Record<string, unknown>;
      readonly updated_at: string;
    };
    readonly item: { readonly images: readonly string[]; readonly thumbnail: string | null } | null;
  };
}

export interface PlacePhotoRestoreOutcome {
  readonly master: number;
  readonly item: number;
  readonly itemOnlyRestore?: boolean;
  readonly partialWarning?: string;
}

export interface PlacePhotoStore {
  listPlaces(categorySlug?: string): Promise<PlaceMasterRow[]>;
  listItems(ids: readonly string[]): Promise<Map<string, PlaceItemRow>>;
  writePhoto(w: PlacePhotoWrite): Promise<{ master: number; item: number }>;
  restorePhoto(w: PlacePhotoWrite): Promise<PlacePhotoRestoreOutcome>;
}

/* ------------------------------------------------------------------------------------------ */
/* Province -> city/province search label                                                     */
/* ------------------------------------------------------------------------------------------ */

const PROVINCE_SEARCH_LABELS: Readonly<Record<string, string>> = Object.assign(
  Object.create(null) as Record<string, string>,
  {
    hcm: 'Ho Chi Minh City',
    hanoi: 'Hanoi',
    danang: 'Da Nang',
    haiphong: 'Hai Phong',
    cantho: 'Can Tho',
    dongnai: 'Dong Nai',
    lamdong: 'Da Lat',
    khanhhoa: 'Nha Trang',
    laocai: 'Sa Pa',
    quangnam: 'Hoi An',
    binhduong: 'Binh Duong',
    kiengiang: 'Phu Quoc',
    bariavungtau: 'Vung Tau',
    'hung-yen': 'Hung Yen',
    thuathienhue: 'Hue',
    hue: 'Hue',
    quangninh: 'Ha Long',
    binhthuan: 'Phan Thiet',
    ninhthuan: 'Ninh Thuan',
    nghean: 'Nghe An',
    thanhhoa: 'Thanh Hoa',
  }
);

export function cityLabelForPlace(
  provinceCode: string | null,
  address: string | null
): string | null {
  const code = effectiveProvinceCode(provinceCode, address);
  if (!code || code === UNRESOLVED_PLACE_PROVINCE) return null;
  const normalized = code.toLowerCase();
  if (Object.hasOwn(PROVINCE_SEARCH_LABELS, normalized)) {
    return PROVINCE_SEARCH_LABELS[normalized]!;
  }
  return code.replace(/[-_]+/g, ' ').trim() || null;
}

/* ------------------------------------------------------------------------------------------ */
/* Planning                                                                                   */
/* ------------------------------------------------------------------------------------------ */

export type PlacePhotoOutcome = 'photo' | 'has-image' | 'no-photo';

export interface PlacePhotoReportRow {
  readonly slug: string;
  readonly modelKey: string;
  readonly name: string;
  readonly categorySlug: string | null;
  readonly website: string | null;
  readonly outcome: PlacePhotoOutcome;
  readonly photo?: PickedPlacePhoto;
  readonly rejected: PlacePhotoPickResult['rejected'];
}

export interface PlacePhotoPlan {
  readonly writes: readonly PlacePhotoWrite[];
  readonly reports: readonly PlacePhotoReportRow[];
  readonly totalPlaces: number;
  readonly hasImageCount: number;
  readonly evaluatedCount: number;
  readonly noPhotoCount: number;
  readonly bySource: Readonly<Record<PlacePhotoSource, number>>;
}

export interface PlacePhotoPlanDeps {
  readonly resolvePhoto: (place: PlaceMasterRow) => Promise<PlacePhotoPickResult>;
  readonly now?: () => Date;
  readonly concurrency?: number;
}

function hasPicture(row: { images: readonly string[]; thumbnail: string | null }): boolean {
  return (row.thumbnail ?? '').trim() !== '' || row.images.some(i => (i ?? '').trim() !== '');
}

function officialWebsiteOf(place: PlaceMasterRow): string | null {
  const direct = (place.website ?? '').trim();
  if (direct) return direct;
  const sourceUrl = isPlainRecord(place.metadata)
    ? readOwnPropStrict(place.metadata, 'source_url')
    : undefined;
  if (typeof sourceUrl === 'string' && sourceUrl.trim() !== '') {
    return sourceUrl.trim();
  }
  return null;
}

function normalizeConcurrency(limit: unknown): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1) {
    return FETCH_CONCURRENCY;
  }
  const truncated = Math.floor(limit);
  if (truncated < 1) return FETCH_CONCURRENCY;
  return Math.min(MAX_FETCH_CONCURRENCY, truncated);
}

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const dense: T[] = [];
  for (let i = 0; i < items.length; i += 1) {
    if (Object.hasOwn(items, String(i))) {
      dense.push(items[i]!);
    }
  }
  if (dense.length === 0) return [];
  const concurrency = normalizeConcurrency(limit);
  const out: R[] = new Array<R>(dense.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, dense.length) }, async () => {
      while (next < dense.length) {
        const i = next;
        next += 1;
        out[i] = await fn(dense[i]!);
      }
    })
  );
  return out;
}

function buildImageSourceMetadata(
  photo: PickedPlacePhoto,
  pickedAt: string
): Record<string, unknown> {
  if (photo.commons) {
    return {
      kind: 'free_place_photo',
      url: photo.url,
      via: photo.source,
      format: photo.format,
      width: photo.width,
      height: photo.height,
      commons_file: photo.commons.fileTitle,
      commons_page: photo.commons.pageUrl,
      license: photo.commons.license,
      license_url: photo.commons.licenseUrl,
      author: photo.commons.author,
      credit: photo.commons.credit,
      distance_m: photo.commons.distanceMeters,
      picked_at: pickedAt,
    };
  }
  return {
    kind: 'free_place_photo',
    url: photo.url,
    via: photo.source,
    page: photo.pageUrl ?? null,
    same_site: photo.sameSite,
    format: photo.format,
    width: photo.width,
    height: photo.height,
    picked_at: pickedAt,
  };
}

export async function planPlacePhotos(
  store: PlacePhotoStore,
  deps: PlacePhotoPlanDeps,
  options: {
    readonly category?: string;
    readonly only?: readonly string[];
    readonly limit?: number;
  } = {}
): Promise<PlacePhotoPlan> {
  const rawPlaces = await store.listPlaces(options.category);
  const allPlaces: PlaceMasterRow[] = [];
  for (let i = 0; i < rawPlaces.length; i += 1) {
    if (Object.hasOwn(rawPlaces, String(i)) && rawPlaces[i]) {
      allPlaces.push(rawPlaces[i]!);
    }
  }

  let selected = allPlaces;
  if (options.only !== undefined) {
    const known = new Set<string>();
    for (const p of allPlaces) {
      if (p.slug) known.add(p.slug);
      if (p.model_key) known.add(p.model_key);
    }
    assertOnlyKnown(options.only, known, 'published place');
    const onlySet = new Set(options.only);
    selected = allPlaces.filter(p => onlySet.has(p.slug) || onlySet.has(p.model_key));
  }

  const itemIds = [...new Set(selected.map(p => p.item_id).filter((v): v is string => !!v))];
  const items = await store.listItems(itemIds);
  const itemOf = (p: PlaceMasterRow): PlaceItemRow | null =>
    p.item_id ? (items.get(p.item_id) ?? null) : null;
  const masterHasPicture = (p: PlaceMasterRow): boolean => {
    const item = itemOf(p);
    return hasPicture(p) || (item !== null && hasPicture(item));
  };

  const reports: PlacePhotoReportRow[] = [];
  const missing: PlaceMasterRow[] = [];
  let hasImageCount = 0;

  for (const p of selected) {
    if (masterHasPicture(p)) {
      hasImageCount += 1;
      reports.push({
        slug: p.slug,
        modelKey: p.model_key,
        name: p.name,
        categorySlug: p.category_slug,
        website: officialWebsiteOf(p),
        outcome: 'has-image',
        rejected: [],
      });
    } else {
      missing.push(p);
    }
  }

  const toEvaluate = options.limit !== undefined ? missing.slice(0, options.limit) : missing;
  const pickedAt = (deps.now ?? (() => new Date()))().toISOString();

  const evaluated = await mapLimit(
    toEvaluate,
    deps.concurrency ?? FETCH_CONCURRENCY,
    async (place): Promise<{ place: PlaceMasterRow; result: PlacePhotoPickResult }> => ({
      place,
      result: await deps.resolvePhoto(place),
    })
  );

  const writes: PlacePhotoWrite[] = [];
  const bySource: Record<PlacePhotoSource, number> = {
    official_og_image: 0,
    official_twitter_image: 0,
    official_jsonld: 0,
    wikimedia_commons_geosearch: 0,
    wikimedia_commons_search: 0,
  };
  let noPhotoCount = 0;

  for (const { place, result } of evaluated) {
    if (result.photo) {
      bySource[result.photo.source] += 1;
      const item = itemOf(place);
      writes.push({
        masterId: place.id,
        itemId: place.item_id,
        slug: place.slug,
        modelKey: place.model_key,
        name: place.name,
        categorySlug: place.category_slug,
        photoUrl: result.photo.url,
        source: result.photo.source,
        imageSource: buildImageSourceMetadata(result.photo, pickedAt),
        previous: {
          master: {
            images: [...place.images],
            thumbnail: place.thumbnail,
            metadata: place.metadata,
            updated_at: place.updated_at,
          },
          item: item ? { images: [...item.images], thumbnail: item.thumbnail } : null,
        },
      });
      reports.push({
        slug: place.slug,
        modelKey: place.model_key,
        name: place.name,
        categorySlug: place.category_slug,
        website: officialWebsiteOf(place),
        outcome: 'photo',
        photo: result.photo,
        rejected: result.rejected,
      });
    } else {
      noPhotoCount += 1;
      reports.push({
        slug: place.slug,
        modelKey: place.model_key,
        name: place.name,
        categorySlug: place.category_slug,
        website: officialWebsiteOf(place),
        outcome: 'no-photo',
        rejected: result.rejected,
      });
    }
  }

  return {
    writes,
    reports,
    totalPlaces: selected.length,
    hasImageCount,
    evaluatedCount: toEvaluate.length,
    noPhotoCount,
    bySource,
  };
}

export function placePhotoPinHint(plan: PlacePhotoPlan): string | null {
  return onlyHint(plan.writes.map(w => w.slug || w.modelKey));
}

export function formatPlacePhotoPlan(plan: PlacePhotoPlan): string {
  const lines: string[] = [];
  lines.push(`masters to change: ${plan.writes.length}`);
  lines.push(
    `places: ${plan.totalPlaces} total, ${plan.hasImageCount} already have a picture (left alone), ${plan.evaluatedCount} evaluated, ${plan.writes.length} matched, ${plan.noPhotoCount} no photo found`
  );
  const sourceEntries = (Object.entries(plan.bySource) as Array<[PlacePhotoSource, number]>).filter(
    ([, n]) => n > 0
  );
  lines.push(`photo sources: ${sourceEntries.map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`);
  lines.push('samples:');
  for (const w of plan.writes.slice(0, MAX_SAMPLES)) {
    const license =
      typeof w.imageSource.license === 'string' ? `, license ${w.imageSource.license}` : '';
    lines.push(
      `  ${w.slug || w.modelKey} "${w.name}" <- ${w.photoUrl} (via ${w.source}${license})`
    );
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------------------------------ */
/* Snapshot                                                                                   */
/* ------------------------------------------------------------------------------------------ */

export interface PlacePhotoSnapshot {
  readonly version: 1;
  readonly createdAt: string;
  readonly writes: readonly PlacePhotoWrite[];
}

export type PlacePhotoSnapshotWriter = (snapshot: PlacePhotoSnapshot) => Promise<string>;

export function buildPlacePhotoSnapshot(
  plan: PlacePhotoPlan,
  now: Date = new Date()
): PlacePhotoSnapshot {
  return { version: 1, createdAt: now.toISOString(), writes: plan.writes };
}

export interface PlacePhotoFileIoDeps {
  readonly mkdirFn?: typeof mkdir;
  readonly openFn?: typeof open;
  readonly lstatFn?: typeof lstat;
  readonly realpathFn?: typeof realpath;
  readonly unlinkFn?: typeof unlink;
}

export type PlacePhotoSnapshotReadDeps = Pick<
  PlacePhotoFileIoDeps,
  'openFn' | 'lstatFn' | 'realpathFn'
>;

function parseFileIoDeps(
  deps: PlacePhotoFileIoDeps | undefined,
  owner: string
): {
  readonly mkdirFn: typeof mkdir;
  readonly openFn: typeof open;
  readonly lstatFn: typeof lstat;
  readonly realpathFn: typeof realpath;
  readonly unlinkFn: typeof unlink;
} {
  let mkdirFn = mkdir;
  let openFn = open;
  let lstatFn = lstat;
  let realpathFn = realpath;
  let unlinkFn = unlink;
  if (deps !== undefined) {
    if (!isStrictPlainRecord(deps)) {
      throw new Error(`${owner} deps must be a plain object`);
    }
    mkdirFn =
      readOptionalOwnFunction<typeof mkdir>(deps, 'mkdirFn', `${owner} deps.mkdirFn`) ?? mkdir;
    openFn = readOptionalOwnFunction<typeof open>(deps, 'openFn', `${owner} deps.openFn`) ?? open;
    lstatFn =
      readOptionalOwnFunction<typeof lstat>(deps, 'lstatFn', `${owner} deps.lstatFn`) ?? lstat;
    realpathFn =
      readOptionalOwnFunction<typeof realpath>(deps, 'realpathFn', `${owner} deps.realpathFn`) ??
      realpath;
    unlinkFn =
      readOptionalOwnFunction<typeof unlink>(deps, 'unlinkFn', `${owner} deps.unlinkFn`) ?? unlink;
  }
  return { mkdirFn, openFn, lstatFn, realpathFn, unlinkFn };
}

export function createPlacePhotoSnapshotWriter(
  dir: string = DEFAULT_SNAPSHOT_DIR,
  deps?: PlacePhotoFileIoDeps
): PlacePhotoSnapshotWriter {
  const safeDir = validateSafePathArg(dir, 'snapshotDir');
  const resolvedDir = path.resolve(safeDir);
  const { mkdirFn, openFn, lstatFn, realpathFn, unlinkFn } = parseFileIoDeps(
    deps,
    'createPlacePhotoSnapshotWriter'
  );
  return async snapshot => {
    if (!isStrictPlainRecord(snapshot)) {
      throw new Error('snapshot must be a plain object');
    }
    const rawCreatedAt = readOwnStrictWithDescriptor(snapshot, 'createdAt');
    if (isUnreadableProp(rawCreatedAt)) {
      throw new Error('snapshot createdAt getter threw');
    }
    const createdAt = validateSnapshotCreatedAt(rawCreatedAt);
    const filename = `set-free-place-photos-${createdAt.replace(/[:.]/g, '-')}.json`;
    if (path.basename(filename) !== filename || filename.includes('..') || /[\\/]/.test(filename)) {
      throw new Error(
        `snapshot createdAt produces an unsafe filename: ${JSON.stringify(createdAt)}`
      );
    }
    const file = path.resolve(resolvedDir, filename);
    const rel = path.relative(resolvedDir, file);
    if (
      !rel ||
      rel === '.' ||
      rel === '..' ||
      rel !== filename ||
      rel.startsWith(`..${path.sep}`) ||
      rel.includes(path.sep) ||
      rel.includes('/') ||
      rel.includes('\\') ||
      path.isAbsolute(rel) ||
      path.dirname(file) !== resolvedDir
    ) {
      throw new Error(`snapshot path escapes snapshot directory: ${filename}`);
    }

    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(snapshot, null, 2);
    } catch (err) {
      throw new Error(`snapshot could not be serialized: ${formatErrorMessage(err)}`);
    }
    if (typeof serialized !== 'string') {
      throw new Error('snapshot could not be serialized');
    }
    const text = `${serialized}\n`;
    const byteLength = Buffer.byteLength(text, 'utf8');
    if (byteLength > MAX_SNAPSHOT_BYTES) {
      throw new Error(
        `snapshot exceeds maximum allowed size (${byteLength} bytes > ${MAX_SNAPSHOT_BYTES} bytes)`
      );
    }
    if (hasLoneSurrogate(text) || hasJsonEscapedLoneSurrogate(text)) {
      throw new Error('snapshot contains lone UTF-16 surrogates');
    }

    await assertNoSymlinkPath(resolvedDir, lstatFn, realpathFn, 'snapshot directory');
    await mkdirFn(resolvedDir, { recursive: true, mode: 0o700 });
    await assertNoSymlinkPath(resolvedDir, lstatFn, realpathFn, 'snapshot directory');

    const dirStat = await lstatFn(resolvedDir);
    const allowedRootSymlink =
      dirStat.isSymbolicLink() && (await isAllowedSystemRootSymlink(resolvedDir, 0, realpathFn));
    if (!allowedRootSymlink && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) {
      throw new UnsafeFileError('snapshot directory must be a real directory, not a symbolic link');
    }
    const realDir = await realpathFn(resolvedDir);
    const resolvedRealFile = path.resolve(realDir, filename);
    if (
      path.dirname(resolvedRealFile) !== realDir ||
      path.basename(resolvedRealFile) !== filename
    ) {
      throw new Error(`snapshot path escapes snapshot directory: ${filename}`);
    }

    let existingStat: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      existingStat = await lstatFn(file);
    } catch (err) {
      if (!isErrnoCode(err, 'ENOENT')) {
        throw err;
      }
    }
    if (existingStat !== null) {
      if (existingStat.isSymbolicLink()) {
        throw new UnsafeFileError(`snapshot ${file} must not be a symbolic link`);
      }
      if (!existingStat.isFile()) {
        throw new UnsafeFileError(`snapshot ${file} is not a regular file`);
      }
    }

    const createdIdentity = await writeRegularFileExclusiveNoFollow(
      file,
      text,
      'snapshot',
      openFn,
      {
        expectedRealDir: realDir,
        lstatFn,
        realpathFn,
        unlinkFn,
      }
    );

    try {
      const fileStat = await lstatFn(file);
      if (fileStat.isSymbolicLink()) {
        throw new UnsafeFileError(`snapshot ${file} must not be a symbolic link`);
      }
      if (!fileStat.isFile()) {
        throw new UnsafeFileError(`snapshot ${file} is not a regular file`);
      }
      const currentIdentity = readFileIdentity(fileStat);
      if (
        createdIdentity !== null &&
        (currentIdentity === null || !sameFileIdentity(createdIdentity, currentIdentity))
      ) {
        throw new UnsafeFileError(`snapshot ${file} was replaced before verification`);
      }
      const realFile = await realpathFn(file);
      if (path.dirname(realFile) !== realDir || path.basename(realFile) !== filename) {
        throw new UnsafeFileError(`snapshot path escapes snapshot directory: ${filename}`);
      }
      const back = await readRegularFileUtf8NoFollow(
        file,
        MAX_SNAPSHOT_BYTES,
        'snapshot',
        openFn,
        createdIdentity
      );
      if (back !== text) {
        throw new Error(`snapshot ${file} does not read back as written`);
      }
    } catch (verifyErr) {
      if (!(verifyErr instanceof UnsafeFileError)) {
        await cleanupRegularFileInDir(
          file,
          realDir,
          'snapshot',
          lstatFn,
          realpathFn,
          unlinkFn,
          createdIdentity
        );
      }
      throw verifyErr;
    }

    return file;
  };
}

/**
 * Reads and validates a `--revert` snapshot file via symlink-free parent validation, `lstat`
 * regular-file check, `open()` with `O_RDONLY | O_NOFOLLOW | (O_NONBLOCK ?? 0)`, `fstat`
 * regular-file/size validation, bounded chunked read (`<= MAX_SNAPSHOT_BYTES`), and lone-surrogate
 * rejection before `JSON.parse` and `parsePlacePhotoSnapshot`.
 */
export async function readPlacePhotoSnapshotFile(
  filePath: string,
  deps?: PlacePhotoSnapshotReadDeps
): Promise<PlacePhotoSnapshot> {
  const safePath = validateSafePathArg(filePath, '--revert');
  const { openFn, lstatFn, realpathFn } = parseFileIoDeps(deps, 'readPlacePhotoSnapshotFile');
  const resolvedPath = path.resolve(safePath);
  await assertNoSymlinkPath(path.dirname(resolvedPath), lstatFn, realpathFn, 'snapshot directory');

  const st = await lstatFn(resolvedPath);
  if (st.isSymbolicLink()) {
    throw new UnsafeFileError(`snapshot file must not be a symbolic link: ${safePath}`);
  }
  if (!st.isFile()) {
    throw new UnsafeFileError(`snapshot file is not a regular file: ${safePath}`);
  }
  if (!Number.isSafeInteger(st.size) || st.size < 0 || Object.is(st.size, -0)) {
    throw new Error(`snapshot file has invalid file size (${st.size} bytes)`);
  }
  if (st.size > MAX_SNAPSHOT_BYTES) {
    throw new Error(
      `snapshot file exceeds maximum allowed size (${st.size} bytes > ${MAX_SNAPSHOT_BYTES} bytes)`
    );
  }

  const text = await readRegularFileUtf8NoFollow(
    resolvedPath,
    MAX_SNAPSHOT_BYTES,
    'snapshot file',
    openFn
  );
  if (hasLoneSurrogate(text) || hasJsonEscapedLoneSurrogate(text)) {
    throw new Error('snapshot file contains lone UTF-16 surrogates');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`snapshot file is not valid JSON: ${formatErrorMessage(err)}`);
  }
  return parsePlacePhotoSnapshot(parsed);
}

/**
 * Writes a `--report-json` dry-run report file via symlink-free parent validation, `lstat` target
 * validation, exclusive `open()` with `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | (O_NONBLOCK ?? 0)`,
 * `0o600` permissions, `fstat` regular-file verification, and strict `MAX_SNAPSHOT_BYTES` cap.
 */
export async function writePlacePhotoReportFile(
  filePath: string,
  reports: readonly PlacePhotoReportRow[],
  deps?: PlacePhotoFileIoDeps
): Promise<string> {
  const safePath = validateSafePathArg(filePath, '--report-json');
  if (/[\\/]$/.test(safePath)) {
    throw new Error(`--report-json must point to a file path: ${safePath}`);
  }
  const { mkdirFn, openFn, lstatFn, realpathFn, unlinkFn } = parseFileIoDeps(
    deps,
    'writePlacePhotoReportFile'
  );
  if (!isDenseArray(reports)) {
    throw new Error('report rows must be a dense array');
  }

  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(reports, null, 2);
  } catch (err) {
    throw new Error(`report could not be serialized: ${formatErrorMessage(err)}`);
  }
  if (typeof serialized !== 'string') {
    throw new Error('report could not be serialized');
  }
  const text = `${serialized}\n`;
  const byteLength = Buffer.byteLength(text, 'utf8');
  if (byteLength > MAX_SNAPSHOT_BYTES) {
    throw new Error(
      `report exceeds maximum allowed size (${byteLength} bytes > ${MAX_SNAPSHOT_BYTES} bytes)`
    );
  }
  if (hasLoneSurrogate(text) || hasJsonEscapedLoneSurrogate(text)) {
    throw new Error('report contains lone UTF-16 surrogates');
  }

  const resolvedPath = path.resolve(safePath);
  const parentDir = path.dirname(resolvedPath);
  const fileName = path.basename(resolvedPath);
  if (!fileName || fileName === '.' || fileName === '..') {
    throw new Error(`--report-json must point to a file path: ${safePath}`);
  }

  await assertNoSymlinkPath(parentDir, lstatFn, realpathFn, 'report directory');
  await mkdirFn(parentDir, { recursive: true, mode: 0o700 });
  await assertNoSymlinkPath(parentDir, lstatFn, realpathFn, 'report directory');

  const dirStat = await lstatFn(parentDir);
  const allowedRootSymlink =
    dirStat.isSymbolicLink() && (await isAllowedSystemRootSymlink(parentDir, 0, realpathFn));
  if (!allowedRootSymlink && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) {
    throw new UnsafeFileError('report directory must be a real directory, not a symbolic link');
  }
  const realParent = await realpathFn(parentDir);

  let existingStat: Awaited<ReturnType<typeof lstat>> | null = null;
  try {
    existingStat = await lstatFn(resolvedPath);
  } catch (err) {
    if (!isErrnoCode(err, 'ENOENT')) {
      throw err;
    }
  }
  if (existingStat !== null) {
    if (existingStat.isSymbolicLink()) {
      throw new UnsafeFileError(`report file must not be a symbolic link: ${safePath}`);
    }
    if (!existingStat.isFile()) {
      throw new UnsafeFileError(`report file is not a regular file: ${safePath}`);
    }
  }

  const createdIdentity = await writeRegularFileExclusiveNoFollow(
    resolvedPath,
    text,
    'report file',
    openFn,
    {
      expectedRealDir: realParent,
      lstatFn,
      realpathFn,
      unlinkFn,
    }
  );

  const fileStat = await lstatFn(resolvedPath);
  if (fileStat.isSymbolicLink()) {
    throw new UnsafeFileError(`report file must not be a symbolic link: ${safePath}`);
  }
  if (!fileStat.isFile()) {
    throw new UnsafeFileError(`report file is not a regular file: ${safePath}`);
  }
  const currentIdentity = readFileIdentity(fileStat);
  if (
    createdIdentity !== null &&
    (currentIdentity === null || !sameFileIdentity(createdIdentity, currentIdentity))
  ) {
    throw new UnsafeFileError(`report file was replaced before verification: ${safePath}`);
  }
  const realFile = await realpathFn(resolvedPath);
  if (path.dirname(realFile) !== realParent || path.basename(realFile) !== fileName) {
    throw new UnsafeFileError(`report file path escapes report directory: ${safePath}`);
  }

  return resolvedPath;
}

const VALID_SOURCES: ReadonlySet<string> = new Set<PlacePhotoSource>([
  'official_og_image',
  'official_twitter_image',
  'official_jsonld',
  'wikimedia_commons_geosearch',
  'wikimedia_commons_search',
]);

function isRestorableSourceUrl(value: unknown): boolean {
  return value === null || (typeof value === 'string' && /^https:\/\/[^\s]+$/.test(value));
}

function isRestorablePicture(value: unknown): boolean {
  return typeof value === 'string' && (value.trim() === '' || /^https:\/\/[^\s]+$/.test(value));
}

export function parsePlacePhotoSnapshot(raw: unknown): PlacePhotoSnapshot {
  const fail = (why: string): never => {
    throw new Error(`not a place-photo snapshot: ${why}`);
  };
  if (!isPlainRecord(raw)) return fail('not an object');
  if (readOwnPropStrict(raw, 'version') !== 1) return fail('version is not 1');
  const rawCreatedAt = readOwnPropStrict(raw, 'createdAt');
  if (rawCreatedAt === OWN_PROP_THREW) return fail('createdAt');
  let createdAt: string;
  try {
    createdAt = validateSnapshotCreatedAt(rawCreatedAt);
  } catch (err) {
    return fail(safeErrorMessage(err));
  }
  const rawWrites = readOwnPropStrict(raw, 'writes');
  if (rawWrites === OWN_PROP_THREW || !isDenseArray(rawWrites)) return fail('writes');

  const writes: PlacePhotoWrite[] = [];
  for (let i = 0; i < rawWrites.length; i += 1) {
    const w = readOwnPropStrict(rawWrites, String(i));
    if (w === OWN_PROP_THREW || !isPlainRecord(w)) return fail(`write ${i}`);

    const readRequiredStr = (key: string): string => {
      const val = readOwnPropStrict(w, key);
      if (val === OWN_PROP_THREW || typeof val !== 'string' || !val) {
        return fail(`write ${i} ${key}`);
      }
      return val;
    };

    const masterId = readRequiredStr('masterId');
    const modelKey = readRequiredStr('modelKey');
    const name = readRequiredStr('name');
    const photoUrl = readRequiredStr('photoUrl');
    const source = readRequiredStr('source');

    const slug = readOwnPropStrict(w, 'slug');
    if (slug === OWN_PROP_THREW || typeof slug !== 'string') return fail(`write ${i} slug`);

    const itemId = readOwnPropStrict(w, 'itemId');
    if (itemId === OWN_PROP_THREW || (itemId !== null && typeof itemId !== 'string')) {
      return fail(`write ${i} itemId`);
    }

    const categorySlug = readOwnPropStrict(w, 'categorySlug');
    if (
      categorySlug === OWN_PROP_THREW ||
      (categorySlug !== null && typeof categorySlug !== 'string')
    ) {
      return fail(`write ${i} categorySlug`);
    }

    if (!VALID_SOURCES.has(source)) return fail(`write ${i} source`);
    if (!/^https:\/\/[^\s]+$/.test(photoUrl)) {
      return fail(`write ${i} photoUrl is not https`);
    }

    const rawImageSource = readOwnPropStrict(w, 'imageSource');
    if (
      rawImageSource === OWN_PROP_THREW ||
      !isPlainRecord(rawImageSource) ||
      readOwnPropStrict(rawImageSource, 'kind') !== 'free_place_photo'
    ) {
      return fail(`write ${i} imageSource`);
    }
    let cleanImageSource: Record<string, unknown>;
    try {
      cleanImageSource = stripUnsafeRecordKeys(rawImageSource);
    } catch {
      return fail(`write ${i} imageSource`);
    }

    const prev = readOwnPropStrict(w, 'previous');
    if (prev === OWN_PROP_THREW || !isPlainRecord(prev)) return fail(`write ${i} previous`);
    const pm = readOwnPropStrict(prev, 'master');
    if (pm === OWN_PROP_THREW || !isPlainRecord(pm)) return fail(`write ${i} previous`);

    const pmImages = readOwnPropStrict(pm, 'images');
    if (pmImages === OWN_PROP_THREW || !isDenseArray(pmImages)) {
      return fail(`write ${i} previous images must be https URLs`);
    }
    const cleanMasterImages: string[] = [];
    for (let j = 0; j < pmImages.length; j += 1) {
      const img = readOwnPropStrict(pmImages, String(j));
      if (img === OWN_PROP_THREW || !isRestorablePicture(img)) {
        return fail(`write ${i} previous images must be https URLs`);
      }
      cleanMasterImages.push(img as string);
    }

    const pmThumbnail = readOwnPropStrict(pm, 'thumbnail');
    if (
      pmThumbnail === OWN_PROP_THREW ||
      (pmThumbnail !== null && !isRestorablePicture(pmThumbnail))
    ) {
      return fail(`write ${i} previous thumbnail must be an https URL`);
    }

    const pmMetadata = readOwnPropStrict(pm, 'metadata');
    if (pmMetadata === OWN_PROP_THREW || !isPlainRecord(pmMetadata)) {
      return fail(`write ${i} metadata`);
    }
    const hasImageSource = hasOwnStrict(pmMetadata, 'image_source');
    if (hasImageSource === OWN_PROP_THREW) return fail(`write ${i} metadata`);
    if (hasImageSource) {
      const src = readOwnPropStrict(pmMetadata, 'image_source');
      if (src === OWN_PROP_THREW) return fail(`write ${i} metadata`);
      if (src !== null) {
        if (!isPlainRecord(src)) {
          return fail(`write ${i} previous metadata.image_source url must be https`);
        }
        const hasSrcUrl = hasOwnStrict(src, 'url');
        if (hasSrcUrl === OWN_PROP_THREW) {
          return fail(`write ${i} previous metadata.image_source url must be https`);
        }
        if (hasSrcUrl) {
          const srcUrl = readOwnPropStrict(src, 'url');
          if (srcUrl === OWN_PROP_THREW || !isRestorableSourceUrl(srcUrl)) {
            return fail(`write ${i} previous metadata.image_source url must be https`);
          }
        }
      }
    }
    let cleanMetadata: Record<string, unknown>;
    try {
      cleanMetadata = stripUnsafeRecordKeys(pmMetadata);
    } catch {
      return fail(`write ${i} metadata`);
    }

    const pmUpdatedAt = readOwnPropStrict(pm, 'updated_at');
    if (pmUpdatedAt === OWN_PROP_THREW || typeof pmUpdatedAt !== 'string') {
      return fail(`write ${i} updated_at`);
    }

    const prevItem = readOwnPropStrict(prev, 'item');
    if (prevItem === OWN_PROP_THREW) {
      return fail(`write ${i} previous item pictures must be https URLs`);
    }
    let cleanPrevItem: {
      readonly images: readonly string[];
      readonly thumbnail: string | null;
    } | null = null;
    if (prevItem !== null) {
      if (!isPlainRecord(prevItem)) {
        return fail(`write ${i} previous item pictures must be https URLs`);
      }
      const piImages = readOwnPropStrict(prevItem, 'images');
      if (piImages === OWN_PROP_THREW || !isDenseArray(piImages)) {
        return fail(`write ${i} previous item pictures must be https URLs`);
      }
      const cleanItemImages: string[] = [];
      for (let j = 0; j < piImages.length; j += 1) {
        const img = readOwnPropStrict(piImages, String(j));
        if (img === OWN_PROP_THREW || !isRestorablePicture(img)) {
          return fail(`write ${i} previous item pictures must be https URLs`);
        }
        cleanItemImages.push(img as string);
      }
      const piThumbnail = readOwnPropStrict(prevItem, 'thumbnail');
      if (
        piThumbnail === OWN_PROP_THREW ||
        (piThumbnail !== null && !isRestorablePicture(piThumbnail))
      ) {
        return fail(`write ${i} previous item pictures must be https URLs`);
      }
      cleanPrevItem = {
        images: cleanItemImages,
        thumbnail: piThumbnail as string | null,
      };
    }

    writes.push({
      masterId,
      itemId: itemId as string | null,
      slug,
      modelKey,
      name,
      categorySlug: categorySlug as string | null,
      photoUrl,
      source: source as PlacePhotoSource,
      imageSource: cleanImageSource,
      previous: {
        master: {
          images: cleanMasterImages,
          thumbnail: pmThumbnail as string | null,
          metadata: cleanMetadata,
          updated_at: pmUpdatedAt,
        },
        item: cleanPrevItem,
      },
    });
  }

  return { version: 1, createdAt, writes };
}

/* ------------------------------------------------------------------------------------------ */
/* Run & Revert                                                                               */
/* ------------------------------------------------------------------------------------------ */

export interface PlacePhotoResult {
  readonly dryRun: boolean;
  readonly plan: PlacePhotoPlan;
  readonly written: number;
  readonly skipped: readonly string[];
  readonly snapshotPath?: string;
}

export interface PlacePhotoRunDeps extends PlacePhotoPlanDeps {
  readonly writeSnapshot?: PlacePhotoSnapshotWriter;
  readonly announce?: (line: string) => void;
  readonly extraSecrets?: readonly (string | undefined)[];
}

function validateOnlyArrayArg(raw: unknown, callerName: string): string[] {
  if (!isPlainArray(raw)) {
    throw new Error(`${callerName} requires args.only to be an array: nothing written`);
  }
  const unsafeKey = hasUnsafeOwnKey(raw);
  if (unsafeKey === OWN_PROP_THREW || unsafeKey) {
    throw new Error(`${callerName} args.only contains an unsafe property key: nothing written`);
  }
  let len: unknown;
  try {
    len = raw.length;
  } catch {
    throw new Error(`${callerName} args.only length could not be read: nothing written`);
  }
  if (
    typeof len !== 'number' ||
    Object.is(len, -0) ||
    !Number.isSafeInteger(len) ||
    len < 1 ||
    len > MAX_ONLY_ITEMS
  ) {
    throw new Error(
      `${callerName} args.only must contain between 1 and ${MAX_ONLY_ITEMS} items: nothing written`
    );
  }
  const out: string[] = [];
  for (let i = 0; i < len; i += 1) {
    const indexKey = String(i);
    let hasIndex = false;
    let desc: PropertyDescriptor | undefined;
    try {
      hasIndex = objectHasOwn(raw, indexKey);
      if (hasIndex) {
        desc = Object.getOwnPropertyDescriptor(raw, indexKey);
      }
    } catch {
      throw new Error(`${callerName} args.only[${i}] could not be read: nothing written`);
    }
    if (!hasIndex || !desc || desc.enumerable !== true) {
      throw new Error(`${callerName} args.only must not contain sparse holes: nothing written`);
    }
    if (
      (objectHasOwn(desc, 'get') || objectHasOwn(desc, 'set')) &&
      typeof desc.get !== 'function'
    ) {
      throw new Error(`${callerName} args.only[${i}] is a write-only accessor: nothing written`);
    }
    let item: unknown;
    try {
      item = raw[i];
    } catch {
      throw new Error(`${callerName} args.only[${i}] could not be read: nothing written`);
    }
    if (
      typeof item !== 'string' ||
      item.trim() === '' ||
      item.length > MAX_CLI_ARG_LENGTH ||
      /\p{Cc}/u.test(item) ||
      hasLoneSurrogate(item)
    ) {
      throw new Error(`${callerName} args.only[${i}] must be a valid string: nothing written`);
    }
    appendArrayElement(out, item);
  }
  return out;
}

function validatePlacePhotoRunArgs(rawArgs: unknown, callerName: string): PlacePhotoArgs {
  if (!isStrictPlainRecord(rawArgs)) {
    throw new Error(`${callerName} requires a plain args object: nothing written`);
  }
  const rawRevert = readOwnStrictWithDescriptor(rawArgs, 'revert');
  if (isUnreadableProp(rawRevert)) {
    throw new Error(`${callerName} received unreadable args.revert: nothing written`);
  }
  if (rawRevert !== undefined) {
    throw new Error(
      `${callerName} does not run --revert: use readPlacePhotoSnapshotFile and runPlacePhotoRevert instead (nothing written)`
    );
  }

  const rawApply = readOwnStrictWithDescriptor(rawArgs, 'apply');
  if (isUnreadableProp(rawApply) || typeof rawApply !== 'boolean') {
    throw new Error(`${callerName} requires args.apply to be a boolean: nothing written`);
  }
  const apply = rawApply;

  const rawExpect = readOwnStrictWithDescriptor(rawArgs, 'expect');
  if (isUnreadableProp(rawExpect)) {
    throw new Error(`${callerName} received unreadable args.expect: nothing written`);
  }
  let expect: number | undefined;
  if (rawExpect !== undefined) {
    if (
      typeof rawExpect !== 'number' ||
      Object.is(rawExpect, -0) ||
      !Number.isSafeInteger(rawExpect) ||
      rawExpect < 0
    ) {
      throw new Error(
        `${callerName} requires args.expect to be a non-negative safe integer: nothing written`
      );
    }
    expect = rawExpect;
  }
  if (apply && expect === undefined) {
    throw new Error('apply needs expect: nothing written');
  }
  if (!apply && expect !== undefined) {
    throw new Error(`${callerName} args.expect only goes with args.apply: nothing written`);
  }

  const rawCategory = readOwnStrictWithDescriptor(rawArgs, 'category');
  if (isUnreadableProp(rawCategory)) {
    throw new Error(`${callerName} received unreadable args.category: nothing written`);
  }
  let category: string | undefined;
  if (rawCategory !== undefined) {
    if (
      typeof rawCategory !== 'string' ||
      rawCategory.length > MAX_CLI_ARG_LENGTH ||
      /\p{Cc}/u.test(rawCategory) ||
      hasLoneSurrogate(rawCategory)
    ) {
      throw new Error(`${callerName} requires args.category to be a valid slug: nothing written`);
    }
    const trimmed = rawCategory.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,120}$/.test(trimmed)) {
      throw new Error(`${callerName} requires args.category to be a valid slug: nothing written`);
    }
    category = trimmed;
  }

  const rawLimit = readOwnStrictWithDescriptor(rawArgs, 'limit');
  if (isUnreadableProp(rawLimit)) {
    throw new Error(`${callerName} received unreadable args.limit: nothing written`);
  }
  let limit: number | undefined;
  if (rawLimit !== undefined) {
    if (
      typeof rawLimit !== 'number' ||
      Object.is(rawLimit, -0) ||
      !Number.isSafeInteger(rawLimit) ||
      rawLimit < 1
    ) {
      throw new Error(
        `${callerName} requires args.limit to be a positive safe integer: nothing written`
      );
    }
    limit = rawLimit;
  }

  const rawOnly = readOwnStrictWithDescriptor(rawArgs, 'only');
  if (isUnreadableProp(rawOnly)) {
    throw new Error(`${callerName} received unreadable args.only: nothing written`);
  }
  const only = rawOnly !== undefined ? validateOnlyArrayArg(rawOnly, callerName) : undefined;

  const rawSnapshotDir = readOwnStrictWithDescriptor(rawArgs, 'snapshotDir');
  if (isUnreadableProp(rawSnapshotDir)) {
    throw new Error(`${callerName} received unreadable args.snapshotDir: nothing written`);
  }
  let snapshotDir: string | undefined;
  if (rawSnapshotDir !== undefined) {
    if (!apply) {
      throw new Error(`${callerName} args.snapshotDir only goes with args.apply: nothing written`);
    }
    snapshotDir = validateSafePathArg(rawSnapshotDir, '--snapshot-dir');
  }

  const rawReportJson = readOwnStrictWithDescriptor(rawArgs, 'reportJson');
  if (isUnreadableProp(rawReportJson)) {
    throw new Error(`${callerName} received unreadable args.reportJson: nothing written`);
  }
  let reportJson: string | undefined;
  if (rawReportJson !== undefined) {
    if (apply) {
      throw new Error(`${callerName} args.reportJson only goes with a dry run: nothing written`);
    }
    reportJson = validateSafePathArg(rawReportJson, '--report-json');
  }

  return {
    apply,
    ...(expect !== undefined ? { expect } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(only !== undefined ? { only } : {}),
    ...(snapshotDir !== undefined ? { snapshotDir } : {}),
    ...(reportJson !== undefined ? { reportJson } : {}),
  };
}

export async function runPlacePhotos(
  store: PlacePhotoStore,
  args: PlacePhotoArgs,
  deps: PlacePhotoRunDeps
): Promise<PlacePhotoResult> {
  const safeArgs = validatePlacePhotoRunArgs(args, 'runPlacePhotos');
  if (!isStrictPlainRecord(deps)) {
    throw new Error('runPlacePhotos requires a plain deps object: nothing written');
  }
  const resolvePhoto = readOptionalOwnFunction<PlacePhotoPlanDeps['resolvePhoto']>(
    deps,
    'resolvePhoto',
    'deps.resolvePhoto'
  );
  if (!resolvePhoto) {
    throw new Error('runPlacePhotos requires deps.resolvePhoto: nothing written');
  }
  const now = readOptionalOwnFunction<NonNullable<PlacePhotoPlanDeps['now']>>(
    deps,
    'now',
    'deps.now'
  );
  const writeSnapshot = readOptionalOwnFunction<PlacePhotoSnapshotWriter>(
    deps,
    'writeSnapshot',
    'deps.writeSnapshot'
  );
  const announce = readOptionalOwnFunction<NonNullable<PlacePhotoRunDeps['announce']>>(
    deps,
    'announce',
    'deps.announce'
  );
  const rawConcurrency = readOwnStrictWithDescriptor(deps, 'concurrency');
  if (isUnreadableProp(rawConcurrency)) {
    throw new Error('runPlacePhotos received unreadable deps.concurrency: nothing written');
  }
  const rawExtraSecrets = readOwnStrictWithDescriptor(deps, 'extraSecrets');
  if (isUnreadableProp(rawExtraSecrets)) {
    throw new Error('runPlacePhotos received unreadable deps.extraSecrets: nothing written');
  }
  const runExtraSecrets = validateExtraSecretsArg(rawExtraSecrets, 'deps.extraSecrets');
  const planDeps: PlacePhotoPlanDeps = {
    resolvePhoto,
    ...(now !== undefined ? { now } : {}),
    ...(typeof rawConcurrency === 'number' ? { concurrency: rawConcurrency } : {}),
  };

  let plan: PlacePhotoPlan;
  try {
    plan = await planPlacePhotos(store, planDeps, {
      ...(safeArgs.category !== undefined ? { category: safeArgs.category } : {}),
      ...(safeArgs.only !== undefined ? { only: safeArgs.only } : {}),
      ...(safeArgs.limit !== undefined ? { limit: safeArgs.limit } : {}),
    });
  } catch (err) {
    throw new Error(formatErrorWithSecrets(err, runExtraSecrets, 500));
  }
  if (!safeArgs.apply) return { dryRun: true, plan, written: 0, skipped: [] };
  if (safeArgs.expect === undefined) throw new Error('apply needs expect: nothing written');
  if (safeArgs.expect !== plan.writes.length) {
    throw new Error(
      `--expect ${safeArgs.expect} does not match the plan (${plan.writes.length} master(s)): nothing written`
    );
  }
  let snapshotPath: string | undefined;
  if (plan.writes.length > 0) {
    if (!writeSnapshot) throw new Error('apply needs a snapshot writer: nothing written');
    try {
      const snapshot = buildPlacePhotoSnapshot(plan);
      parsePlacePhotoSnapshot(JSON.parse(JSON.stringify(snapshot)));
      snapshotPath = await writeSnapshot(snapshot);
    } catch (err) {
      const prefix = 'snapshot could not be written, nothing changed: ';
      const detail = formatErrorWithSecrets(
        err,
        runExtraSecrets,
        Math.max(32, 500 - prefix.length)
      );
      throw new Error(`${prefix}${detail}`);
    }
    announce?.(`snapshot: ${snapshotPath}`);
  }
  let written = 0;
  const skipped: string[] = [];
  for (const w of plan.writes) {
    let changed: { master: number; item: number };
    try {
      changed = await store.writePhoto(w);
    } catch (err) {
      const label = formatBoundedPlaceLabel(w.slug || w.modelKey, runExtraSecrets);
      const safeSnapshot = formatBoundedSnapshotPath(snapshotPath, runExtraSecrets);
      const prefix = `(written so far: ${written}; snapshot ${safeSnapshot}) write failed at ${label}: `;
      const detail = formatBoundedWriteErrorDetail(
        err,
        runExtraSecrets,
        Math.max(32, 500 - prefix.length)
      );
      throw new Error(`${prefix}${detail}`);
    }
    if (changed.master === 1) written += 1;
    else skipped.push(`${w.slug || w.modelKey} (the row changed since the plan)`);
  }
  return { dryRun: false, plan, written, skipped, ...(snapshotPath ? { snapshotPath } : {}) };
}

export interface PlacePhotoRevertResult {
  readonly dryRun: boolean;
  readonly restored: number;
  readonly itemOnlyRestored: number;
  readonly skipped: readonly string[];
  readonly warnings: readonly string[];
}

export interface PlacePhotoRevertOptions {
  readonly extraSecrets?: readonly (string | undefined)[];
}

export async function runPlacePhotoRevert(
  store: PlacePhotoStore,
  snapshot: PlacePhotoSnapshot,
  args: PlacePhotoArgs,
  options?: PlacePhotoRevertOptions
): Promise<PlacePhotoRevertResult> {
  if (!isStrictPlainRecord(args)) {
    throw new Error('runPlacePhotoRevert requires a plain args object: nothing written');
  }
  let runExtraSecrets: readonly (string | undefined)[] = [];
  if (options !== undefined) {
    if (!isStrictPlainRecord(options)) {
      throw new Error('runPlacePhotoRevert options must be a plain object: nothing written');
    }
    const rawExtraSecrets = readOwnStrictWithDescriptor(options, 'extraSecrets');
    if (isUnreadableProp(rawExtraSecrets)) {
      throw new Error(
        'runPlacePhotoRevert received unreadable options.extraSecrets: nothing written'
      );
    }
    runExtraSecrets = validateExtraSecretsArg(rawExtraSecrets, 'options.extraSecrets');
  }
  const rawApply = readOwnStrictWithDescriptor(args, 'apply');
  if (isUnreadableProp(rawApply) || typeof rawApply !== 'boolean') {
    throw new Error('runPlacePhotoRevert requires args.apply to be a boolean: nothing written');
  }
  const rawExpect = readOwnStrictWithDescriptor(args, 'expect');
  if (isUnreadableProp(rawExpect)) {
    throw new Error('runPlacePhotoRevert received unreadable args.expect: nothing written');
  }
  if (
    rawExpect !== undefined &&
    (typeof rawExpect !== 'number' ||
      Object.is(rawExpect, -0) ||
      !Number.isSafeInteger(rawExpect) ||
      rawExpect < 0)
  ) {
    throw new Error(
      'runPlacePhotoRevert requires args.expect to be a non-negative safe integer: nothing written'
    );
  }
  if (!rawApply && rawExpect !== undefined) {
    throw new Error('runPlacePhotoRevert args.expect only goes with args.apply: nothing written');
  }
  for (const forbidden of ['category', 'limit', 'only', 'snapshotDir', 'reportJson'] as const) {
    const val = readOwnStrictWithDescriptor(args, forbidden);
    if (isUnreadableProp(val)) {
      throw new Error(`runPlacePhotoRevert received unreadable args.${forbidden}: nothing written`);
    }
    if (val !== undefined) {
      throw new Error(`runPlacePhotoRevert does not accept args.${forbidden}: nothing written`);
    }
  }
  const rawRevert = readOwnStrictWithDescriptor(args, 'revert');
  if (isUnreadableProp(rawRevert)) {
    throw new Error('runPlacePhotoRevert received unreadable args.revert: nothing written');
  }
  if (rawRevert !== undefined) {
    validateSafePathArg(rawRevert, '--revert');
  }
  const safeSnapshot = parsePlacePhotoSnapshot(snapshot);
  if (!rawApply) {
    return { dryRun: true, restored: 0, itemOnlyRestored: 0, skipped: [], warnings: [] };
  }
  if (rawExpect !== safeSnapshot.writes.length) {
    throw new Error(
      `--expect ${rawExpect ?? 'missing'} does not match the snapshot (${safeSnapshot.writes.length} master(s)): nothing written`
    );
  }
  let restored = 0;
  let itemOnlyRestored = 0;
  const skipped: string[] = [];
  const warnings: string[] = [];
  for (const w of safeSnapshot.writes) {
    const label = w.slug || w.modelKey;
    let changed: PlacePhotoRestoreOutcome;
    try {
      changed = await store.restorePhoto(w);
    } catch (err) {
      const safeLabel = formatBoundedPlaceLabel(label, runExtraSecrets);
      const prefix = `(restored so far: ${restored}; item-only restored so far: ${itemOnlyRestored}) revert failed at ${safeLabel}: `;
      const detail = formatErrorWithSecrets(
        err,
        runExtraSecrets,
        Math.max(32, 500 - prefix.length)
      );
      throw new Error(`${prefix}${detail}`);
    }
    if (changed.master === 1) {
      restored += 1;
    } else if (changed.itemOnlyRestore && changed.item > 0) {
      itemOnlyRestored += 1;
    } else if (changed.partialWarning) {
      const msg = `${label} (${changed.partialWarning})`;
      warnings.push(msg);
      skipped.push(msg);
    } else if (changed.item > 0) {
      const msg = `${label} (partial revert: linked item was restored, but master was not reverted)`;
      warnings.push(msg);
      skipped.push(msg);
    } else {
      skipped.push(`${label} (no longer holds the photo this job wrote)`);
    }
  }
  return { dryRun: false, restored, itemOnlyRestored, skipped, warnings };
}

export function formatPlacePhotoRevert(snapshot: PlacePhotoSnapshot): string {
  const lines = [
    `revert of ${snapshot.createdAt}: ${snapshot.writes.length} master(s) would be put back where they still hold the photo this job wrote (nothing written)`,
  ];
  for (const w of snapshot.writes.slice(0, 50)) {
    lines.push(
      `  ${w.slug || w.modelKey}: ${w.photoUrl} -> ${w.previous.master.thumbnail ?? 'no picture'}`
    );
  }
  if (snapshot.writes.length > 50) lines.push(`  ... and ${snapshot.writes.length - 50} more`);
  return lines.join('\n');
}

/* ------------------------------------------------------------------------------------------ */
/* Supabase store                                                                             */
/* ------------------------------------------------------------------------------------------ */

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

const asStrings = (v: unknown): string[] => {
  if (!safeIsArray(v)) return [];
  let len: unknown;
  try {
    len = v.length;
  } catch {
    return [];
  }
  if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) return [];
  const out: string[] = [];
  for (let i = 0; i < len; i += 1) {
    if (hasOwnStrict(v, String(i)) !== true) continue;
    const item = readOwnPropStrict(v, String(i));
    if (typeof item === 'string') out.push(item);
  }
  return out;
};
const asFiniteNumber = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
};

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isDenseArray(value: unknown): value is readonly unknown[] {
  if (!safeIsArray(value)) return false;
  let len: unknown;
  try {
    len = value.length;
  } catch {
    return false;
  }
  if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) return false;
  for (let i = 0; i < len; i += 1) {
    if (hasOwnStrict(value, String(i)) !== true) return false;
  }
  return true;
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

function hasOwnStrict(record: object, key: string): boolean | typeof OWN_PROP_THREW {
  try {
    return Object.hasOwn(record, key);
  } catch {
    return OWN_PROP_THREW;
  }
}

function readOwnPropStrict(record: object, key: string): unknown {
  try {
    return Object.hasOwn(record, key) ? (record as Record<string, unknown>)[key] : undefined;
  } catch {
    return OWN_PROP_THREW;
  }
}

function sanitizeNestedValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (depth >= MAX_SANITIZE_DEPTH) {
    throw new Error(`metadata nested too deeply (max depth ${MAX_SANITIZE_DEPTH})`);
  }
  if (seen.has(value)) {
    throw new Error('metadata contains circular reference');
  }
  if (safeIsArray(value)) {
    seen.add(value);
    try {
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i += 1) {
        if (hasOwnStrict(value, String(i)) !== true) continue;
        const item = readOwnPropStrict(value, String(i));
        if (item === OWN_PROP_THREW) {
          throw new Error(`unreadable array index ${i}`);
        }
        out.push(sanitizeNestedValue(item, depth + 1, seen));
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  if (isPlainRecord(value)) {
    return stripUnsafeRecordKeys(value, depth, seen);
  }
  return value;
}

function stripUnsafeRecordKeys(
  record: Record<string, unknown>,
  depth = 0,
  seen: WeakSet<object> = new WeakSet()
): Record<string, unknown> {
  if (depth >= MAX_SANITIZE_DEPTH) {
    throw new Error(`metadata nested too deeply (max depth ${MAX_SANITIZE_DEPTH})`);
  }
  if (seen.has(record)) {
    throw new Error('metadata contains circular reference');
  }
  const clean: Record<string, unknown> = {};
  seen.add(record);
  try {
    const keys = Object.keys(record);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      if (isUnsafeObjectKey(key)) continue;
      const val = readOwnPropStrict(record, key);
      if (val === OWN_PROP_THREW) {
        throw new Error(`unreadable property ${JSON.stringify(key)}`);
      }
      Object.defineProperty(clean, key, {
        value: sanitizeNestedValue(val, depth + 1, seen),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  } finally {
    seen.delete(record);
  }
  return clean;
}

function requireRowId(row: Record<string, unknown>, field: string, action: string): string {
  const raw = readOwnPropStrict(row, field);
  if (raw === OWN_PROP_THREW) {
    throw new Error(`${action}: row ${field} getter threw`);
  }
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error(`${action}: row missing valid string ${field}`);
  }
  return raw;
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
    const value = readOwnPropStrict(row, key);
    if (value === OWN_PROP_THREW) {
      return null;
    }
    copy[key] = value;
  }
  return copy;
}

function formatActionError(action: string | undefined, detail: string): string {
  return action ? `${action}: ${detail}` : detail;
}

function formatPlacePhotoDbError(
  rawError: unknown,
  extraSecrets?: readonly (string | undefined)[]
): string {
  if (rawError === OWN_PROP_THREW) {
    return 'PostgREST response error getter threw';
  }
  const combinedSecrets = mergeWithProcessEnvSecrets(extraSecrets);
  if (typeof rawError === 'string') {
    const redacted = redactSecretPatterns(rawError, combinedSecrets);
    const clean = truncateUtf16Safe(redacted, 500).trimEnd();
    return clean || 'no error detail returned by the API';
  }
  if (typeof rawError === 'object' && rawError !== null && !safeIsArray(rawError)) {
    try {
      const described = describeDbError(rawError as Parameters<typeof describeDbError>[0]);
      if (described !== 'no error detail returned by the API') {
        const redacted = redactSecretPatterns(described, combinedSecrets);
        const clean = truncateUtf16Safe(redacted, 500).trimEnd();
        return clean || 'no error detail returned by the API';
      }
      if (rawError instanceof Error && typeof rawError.message === 'string') {
        const redacted = redactSecretPatterns(rawError.message, combinedSecrets);
        const clean = truncateUtf16Safe(redacted, 500).trimEnd();
        if (clean) return clean;
      }
      return described;
    } catch {
      return 'no error detail returned by the API';
    }
  }
  return 'no error detail returned by the API';
}

type PlacePhotoPostgrestStatusResult =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false; readonly problem: string };

function validatePlacePhotoPostgrestStatus(
  envelope: Record<string, unknown>
): PlacePhotoPostgrestStatusResult {
  const hasStatus = hasOwnStrict(envelope, 'status');
  if (hasStatus === OWN_PROP_THREW) {
    return { ok: false, problem: 'PostgREST response status getter threw' };
  }
  if (!hasStatus) return { ok: true, status: undefined };
  const status = readOwnPropStrict(envelope, 'status');
  if (status === undefined) return { ok: true, status: undefined };
  if (status === OWN_PROP_THREW) {
    return { ok: false, problem: 'PostgREST response status getter threw' };
  }
  if (typeof status !== 'number' || !Number.isInteger(status) || Object.is(status, -0)) {
    const described = Object.is(status, -0)
      ? '-0'
      : typeof status === 'number'
        ? String(status)
        : typeof status;
    return { ok: false, problem: `PostgREST returned invalid HTTP status (${described})` };
  }
  if (status === 0 || status < 200 || status === 204 || status === 205 || status >= 300) {
    return { ok: false, problem: `PostgREST returned HTTP status ${status}` };
  }
  return { ok: true, status };
}

function validatePlacePhotoPostgrestEnvelope(
  raw: unknown,
  action?: string,
  extraSecrets?: readonly (string | undefined)[]
): { readonly data: unknown; readonly status: number | undefined } {
  if (!isPlainRecord(raw)) {
    throw new Error(formatActionError(action, 'PostgREST returned a malformed response envelope'));
  }
  const hasData = hasOwnStrict(raw, 'data');
  const hasError = hasOwnStrict(raw, 'error');
  if (hasData === OWN_PROP_THREW || hasError === OWN_PROP_THREW) {
    throw new Error(
      formatActionError(action, 'PostgREST returned an unreadable response envelope')
    );
  }
  const rawError = hasError ? readOwnPropStrict(raw, 'error') : undefined;
  if (rawError !== null && rawError !== undefined) {
    throw new Error(formatActionError(action, formatPlacePhotoDbError(rawError, extraSecrets)));
  }
  const statusResult = validatePlacePhotoPostgrestStatus(raw);
  if (!statusResult.ok) {
    throw new Error(formatActionError(action, statusResult.problem));
  }
  if (!hasData && !hasError) {
    throw new Error(formatActionError(action, 'PostgREST returned an empty response envelope'));
  }
  const data = hasData ? readOwnPropStrict(raw, 'data') : undefined;
  if (data === OWN_PROP_THREW) {
    throw new Error(formatActionError(action, 'PostgREST response data getter threw'));
  }
  if (!hasData || data === undefined) {
    throw new Error(formatActionError(action, 'PostgREST returned a response without data'));
  }
  return { data, status: statusResult.status };
}

/**
 * Validates a PostgREST array-returning envelope (DOS/Rate#5205): fails closed on non-plain
 * envelopes, throwing getters / revoked proxies, missing data/error, non-null errors,
 * invalid/0/1xx/204/205/3xx/4xx/5xx HTTP statuses, non-array `data`, and malformed/throwing rows.
 */
function readPlacePhotoPostgrestArray(
  raw: unknown,
  action?: string,
  extraSecrets?: readonly (string | undefined)[]
): Record<string, unknown>[] {
  const { data } = validatePlacePhotoPostgrestEnvelope(raw, action, extraSecrets);
  if (!safeIsArray(data)) {
    throw new Error(formatActionError(action, 'PostgREST returned non-array data'));
  }
  let len: unknown;
  try {
    len = data.length;
  } catch {
    throw new Error(formatActionError(action, 'PostgREST returned unreadable array data'));
  }
  if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) {
    throw new Error(formatActionError(action, 'PostgREST returned unreadable array data'));
  }
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < len; i += 1) {
    const indexKey = String(i);
    const present = hasOwnStrict(data, indexKey);
    if (present === OWN_PROP_THREW) {
      throw new Error(
        formatActionError(action, `PostgREST returned an unreadable row at index ${i}`)
      );
    }
    if (!present) {
      throw new Error(
        formatActionError(action, `PostgREST returned a malformed row at index ${i}`)
      );
    }
    const row = readOwnPropStrict(data, indexKey);
    if (row === OWN_PROP_THREW) {
      throw new Error(
        formatActionError(action, `PostgREST returned an unreadable row at index ${i}`)
      );
    }
    if (!isPlainRecord(row)) {
      throw new Error(
        formatActionError(action, `PostgREST returned a malformed row at index ${i}`)
      );
    }
    const safeRow = snapshotPlainRow(row);
    if (!safeRow) {
      throw new Error(
        formatActionError(action, `PostgREST returned an unreadable row at index ${i}`)
      );
    }
    rows.push(safeRow);
  }
  return rows;
}

/**
 * Validates a PostgREST `.maybeSingle()` envelope (DOS/Rate#5205): allows `data === null` or a
 * plain record with readable own properties, while failing closed on non-plain envelopes/payloads,
 * throwing getters / revoked proxies, non-null errors, and invalid/0/1xx/204/205/3xx/4xx/5xx
 * HTTP statuses.
 */
function readPlacePhotoPostgrestMaybeSingle(
  raw: unknown,
  action?: string,
  extraSecrets?: readonly (string | undefined)[]
): Record<string, unknown> | null {
  const { data } = validatePlacePhotoPostgrestEnvelope(raw, action, extraSecrets);
  if (data === null) {
    return null;
  }
  if (!isPlainRecord(data)) {
    throw new Error(formatActionError(action, 'PostgREST returned non-object maybeSingle data'));
  }
  const safeRow = snapshotPlainRow(data);
  if (!safeRow) {
    throw new Error(formatActionError(action, 'PostgREST returned an unreadable maybeSingle row'));
  }
  return safeRow;
}

export function createSupabasePlacePhotoStore(
  supabase: RateSupabaseClient,
  extraSecrets?: readonly (string | undefined)[]
): PlacePhotoStore {
  const storeSecrets = validateExtraSecretsArg(
    extraSecrets,
    'createSupabasePlacePhotoStore extraSecrets'
  );
  const readArray = (raw: unknown, action?: string): Record<string, unknown>[] =>
    readPlacePhotoPostgrestArray(raw, action, storeSecrets);
  const readMaybeSingle = (raw: unknown, action?: string): Record<string, unknown> | null =>
    readPlacePhotoPostgrestMaybeSingle(raw, action, storeSecrets);

  return {
    async listPlaces(categorySlug?: string) {
      const categorySlugById = new Map<string, string>();
      const categoryIdBySlug = new Map<string, string>();
      for (let pageIndex = 0; ; pageIndex += 1) {
        if (pageIndex >= MAX_PLACE_PHOTO_PAGES) {
          throw new Error(
            `read categories: exceeded maximum pagination limit (${MAX_PLACE_PHOTO_PAGES} pages)`
          );
        }
        const from = pageIndex * PAGE_SIZE;
        const raw = await supabase
          .from('categories')
          .select('id, slug')
          .order('id')
          .range(from, from + PAGE_SIZE - 1);
        const page = readArray(raw, 'read categories');
        for (const c of page) {
          const id = requireRowId(c, 'id', 'read categories');
          const rawSlug = readOwnPropStrict(c, 'slug');
          if (rawSlug === OWN_PROP_THREW) {
            throw new Error('read categories: row slug getter threw');
          }
          const slug = typeof rawSlug === 'string' ? rawSlug.toLowerCase() : '';
          categorySlugById.set(id, slug);
          if (slug) categoryIdBySlug.set(slug, id);
        }
        if (page.length < PAGE_SIZE) break;
      }

      let filterCategoryId: string | undefined;
      if (categorySlug !== undefined) {
        filterCategoryId = categoryIdBySlug.get(categorySlug.toLowerCase());
        if (!filterCategoryId) {
          throw new Error(`--category names no category: ${categorySlug}`);
        }
      }

      const rows: PlaceMasterRow[] = [];
      for (let pageIndex = 0; ; pageIndex += 1) {
        if (pageIndex >= MAX_PLACE_PHOTO_PAGES) {
          throw new Error(
            `read master_products: exceeded maximum pagination limit (${MAX_PLACE_PHOTO_PAGES} pages)`
          );
        }
        const from = pageIndex * PAGE_SIZE;
        let query = supabase
          .from('master_products')
          .select(
            'id, slug, model_key, name, category_id, item_id, images, thumbnail, metadata, updated_at'
          )
          .eq('entity_type', 'place')
          .eq('status', 'published')
          .order('id')
          .range(from, from + PAGE_SIZE - 1);
        if (filterCategoryId !== undefined) {
          query = query.eq('category_id', filterCategoryId);
        }
        const raw = await query;
        const page = readArray(raw, 'read master_products');
        for (const r of page) {
          const id = requireRowId(r, 'id', 'read master_products');
          const rawSlug = readOwnPropStrict(r, 'slug');
          const rawModelKey = readOwnPropStrict(r, 'model_key');
          const rawName = readOwnPropStrict(r, 'name');
          const rawCategoryId = readOwnPropStrict(r, 'category_id');
          const categoryId = typeof rawCategoryId === 'string' ? rawCategoryId : null;
          const rawItemId = readOwnPropStrict(r, 'item_id');
          const rawThumbnail = readOwnPropStrict(r, 'thumbnail');
          const rawMetadata = readOwnPropStrict(r, 'metadata');
          const rawUpdatedAt = readOwnPropStrict(r, 'updated_at');
          rows.push({
            id,
            slug: typeof rawSlug === 'string' ? rawSlug : '',
            model_key: typeof rawModelKey === 'string' ? rawModelKey : '',
            name: typeof rawName === 'string' ? rawName : '',
            category_id: categoryId,
            category_slug: categoryId ? (categorySlugById.get(categoryId) ?? null) : null,
            item_id: typeof rawItemId === 'string' ? rawItemId : null,
            images: asStrings(readOwnPropStrict(r, 'images')),
            thumbnail: typeof rawThumbnail === 'string' ? rawThumbnail : null,
            metadata: isPlainRecord(rawMetadata) ? stripUnsafeRecordKeys(rawMetadata) : {},
            updated_at: typeof rawUpdatedAt === 'string' ? rawUpdatedAt : '',
            website: null,
            province_code: null,
            address: null,
            geo_lat: null,
            geo_lng: null,
          });
        }
        if (page.length < PAGE_SIZE) break;
      }

      const details = new Map<
        string,
        {
          website: string | null;
          province_code: string | null;
          address: string | null;
          geo_lat: number | null;
          geo_lng: number | null;
        }
      >();
      for (const part of chunks(
        rows.map(r => r.id),
        IN_CHUNK
      )) {
        const raw = await supabase
          .from('place_details')
          .select('master_id, website, province_code, address, geo_lat, geo_lng')
          .in('master_id', part);
        const detailRows = readArray(raw, 'read place_details');
        for (const d of detailRows) {
          const masterId = requireRowId(d, 'master_id', 'read place_details');
          const rawWebsite = readOwnPropStrict(d, 'website');
          const rawProvinceCode = readOwnPropStrict(d, 'province_code');
          const rawAddress = readOwnPropStrict(d, 'address');
          details.set(masterId, {
            website: typeof rawWebsite === 'string' ? rawWebsite : null,
            province_code: typeof rawProvinceCode === 'string' ? rawProvinceCode : null,
            address: typeof rawAddress === 'string' ? rawAddress : null,
            geo_lat: asFiniteNumber(readOwnPropStrict(d, 'geo_lat')),
            geo_lng: asFiniteNumber(readOwnPropStrict(d, 'geo_lng')),
          });
        }
      }

      return rows.map(r => {
        const d = details.get(r.id);
        return d ? { ...r, ...d } : r;
      });
    },

    async listItems(ids) {
      const out = new Map<string, PlaceItemRow>();
      for (const part of chunks(ids, IN_CHUNK)) {
        const raw = await supabase.from('items').select('id, images, thumbnail').in('id', part);
        const itemRows = readArray(raw, 'read items');
        for (const r of itemRows) {
          const id = requireRowId(r, 'id', 'read items');
          const rawThumbnail = readOwnPropStrict(r, 'thumbnail');
          out.set(id, {
            id,
            images: asStrings(readOwnPropStrict(r, 'images')),
            thumbnail: typeof rawThumbnail === 'string' ? rawThumbnail : null,
          });
        }
      }
      return out;
    },

    async writePhoto(w) {
      const metadata = {
        ...stripUnsafeRecordKeys(
          isPlainRecord(w.previous.master.metadata) ? w.previous.master.metadata : {}
        ),
        image_source: stripUnsafeRecordKeys(isPlainRecord(w.imageSource) ? w.imageSource : {}),
      };

      // Update the linked Item BEFORE the master so that an item write failure can never
      // leave master_products updated without its linked item. If the subsequent master CAS
      // misses or errors, roll back the item thumbnail write.
      let item = 0;
      let itemRollback: {
        readonly images: readonly string[];
        readonly thumbnail: string | null;
      } | null = null;
      const prevItemThumb = w.previous.item?.thumbnail ?? null;
      if (w.itemId && w.previous.item && (prevItemThumb ?? '').trim() === '') {
        const curRaw = await supabase
          .from('items')
          .select('images, thumbnail')
          .eq('id', w.itemId)
          .maybeSingle();
        const row = readMaybeSingle(curRaw, 'read items');
        const rawThumb = row ? readOwnPropStrict(row, 'thumbnail') : undefined;
        const rawImages = row ? readOwnPropStrict(row, 'images') : undefined;
        const curThumb = typeof rawThumb === 'string' ? rawThumb : null;
        const curImages = asStrings(rawImages);
        if (row && (curThumb ?? '').trim() === '' && curImages.every(x => x.trim() === '')) {
          let itemQuery = supabase
            .from('items')
            .update({ images: [w.photoUrl], thumbnail: w.photoUrl })
            .eq('id', w.itemId);
          itemQuery =
            curThumb === null
              ? itemQuery.is('thumbnail', null)
              : itemQuery.eq('thumbnail', curThumb);
          const itemRaw = await itemQuery.select('id');
          item = readArray(itemRaw, 'write items').length;
          if (item === 1) {
            itemRollback = { images: curImages, thumbnail: curThumb };
          }
        }
      }

      const rollbackItemIfNeeded = async (): Promise<string | null> => {
        if (item !== 1 || !w.itemId || !itemRollback) return null;
        try {
          const rbRaw = await supabase
            .from('items')
            .update({ images: [...itemRollback.images], thumbnail: itemRollback.thumbnail })
            .eq('id', w.itemId)
            .eq('thumbnail', w.photoUrl)
            .select('id');
          readArray(rbRaw);
          item = 0;
          return null;
        } catch (err) {
          return extractErrorText(err);
        }
      };

      let masterQuery = supabase
        .from('master_products')
        .update({
          images: [w.photoUrl],
          thumbnail: w.photoUrl,
          metadata,
          updated_at: new Date().toISOString(),
        })
        .eq('id', w.masterId)
        .eq('updated_at', w.previous.master.updated_at);
      masterQuery =
        w.previous.master.thumbnail === null
          ? masterQuery.is('thumbnail', null)
          : masterQuery.eq('thumbnail', w.previous.master.thumbnail);

      const formatMasterErrorWithNote = (masterMsg: string, note: string): string => {
        const prefix = 'write master_products: ';
        const safeMaster = formatErrorWithSecrets(masterMsg, storeSecrets, 220);
        const safeNote = formatErrorWithSecrets(note, storeSecrets, 200);
        const maxTotal = 260;
        const suffix = ` (${safeNote})`;
        if (prefix.length + safeMaster.length + suffix.length <= maxTotal) {
          return `${prefix}${safeMaster}${suffix}`;
        }
        const masterBudget = Math.max(40, maxTotal - prefix.length - suffix.length - 3);
        const boundedMaster =
          safeMaster.length <= masterBudget
            ? safeMaster
            : `${truncateUtf16Safe(safeMaster, masterBudget).trimEnd()}...`;
        return `${prefix}${boundedMaster}${suffix}`;
      };

      const handleMasterWriteError = async (masterMsg: string): Promise<never> => {
        if (item !== 1 || !w.itemId || !itemRollback) {
          throw new Error(
            `write master_products: ${formatErrorWithSecrets(masterMsg, storeSecrets, 450)}`
          );
        }
        // Re-read the master before rolling back the item: a transport timeout or reset
        // after commit must not roll back the item while leaving the master updated.
        let masterHoldsJobPhoto = false;
        try {
          const rereadRaw = await supabase
            .from('master_products')
            .select('thumbnail, metadata')
            .eq('id', w.masterId)
            .maybeSingle();
          const row = readMaybeSingle(rereadRaw);
          if (row) {
            const rereadThumb = readOwnPropStrict(row, 'thumbnail');
            const rawMeta = readOwnPropStrict(row, 'metadata');
            if (rereadThumb === OWN_PROP_THREW || rawMeta === OWN_PROP_THREW) {
              throw new Error('PostgREST returned an unreadable master row');
            }
            const metaRec = isPlainRecord(rawMeta) ? rawMeta : null;
            const rawSrc = metaRec ? readOwnPropStrict(metaRec, 'image_source') : undefined;
            if (rawSrc === OWN_PROP_THREW) {
              throw new Error('PostgREST returned an unreadable master metadata');
            }
            const src = isPlainRecord(rawSrc) ? rawSrc : null;
            const srcKind = src ? readOwnPropStrict(src, 'kind') : undefined;
            const srcUrl = src ? readOwnPropStrict(src, 'url') : undefined;
            if (srcKind === OWN_PROP_THREW || srcUrl === OWN_PROP_THREW) {
              throw new Error('PostgREST returned an unreadable image_source metadata');
            }
            masterHoldsJobPhoto =
              rereadThumb === w.photoUrl && srcKind === 'free_place_photo' && srcUrl === w.photoUrl;
          }
        } catch (err) {
          const readErr = formatErrorWithSecrets(err, storeSecrets, 120);
          throw new Error(
            formatMasterErrorWithNote(
              masterMsg,
              `master state unknown because post-error read failed: ${readErr}; item left in place`
            )
          );
        }
        if (masterHoldsJobPhoto) {
          throw new Error(
            formatMasterErrorWithNote(
              masterMsg,
              'post-error check shows master holds the job photo; item left in place'
            )
          );
        }
        const rbErr = await rollbackItemIfNeeded();
        if (rbErr) {
          const safeRbErr = formatErrorWithSecrets(rbErr, storeSecrets, 120);
          throw new Error(
            formatMasterErrorWithNote(masterMsg, `item rollback failed: ${safeRbErr}`)
          );
        }
        throw new Error(
          `write master_products: ${formatErrorWithSecrets(masterMsg, storeSecrets, 450)}`
        );
      };

      let masterRows: Record<string, unknown>[];
      try {
        const masterRaw = await masterQuery.select('id');
        masterRows = readArray(masterRaw);
      } catch (err) {
        return await handleMasterWriteError(extractErrorText(err));
      }
      const master = masterRows.length;
      if (master !== 1) {
        const rbErr = await rollbackItemIfNeeded();
        if (rbErr) {
          throw new Error(
            `rollback items after master CAS miss: ${formatErrorWithSecrets(rbErr, storeSecrets, 400)}`
          );
        }
      }
      return { master, item };
    },

    async restorePhoto(w) {
      type MasterRevertRow = {
        metadata?: Record<string, unknown> | null;
        updated_at?: string;
        thumbnail?: string | null;
        item_id?: string | null;
      };
      const readMaster = async (): Promise<MasterRevertRow | null> => {
        const curRaw = await supabase
          .from('master_products')
          .select('metadata, updated_at, thumbnail, item_id')
          .eq('id', w.masterId)
          .maybeSingle();
        return readMaybeSingle(curRaw, 'read master_products') as MasterRevertRow | null;
      };
      const holdsJobPhoto = (
        r: MasterRevertRow | null
      ): r is MasterRevertRow & { updated_at: string } => {
        if (!r) return false;
        const thumb = readOwnPropStrict(r, 'thumbnail');
        const updatedAt = readOwnPropStrict(r, 'updated_at');
        if (thumb !== w.photoUrl || typeof updatedAt !== 'string') return false;
        const rawMeta = readOwnPropStrict(r, 'metadata');
        const metaRec = isPlainRecord(rawMeta) ? rawMeta : null;
        const rawSrc = metaRec ? readOwnPropStrict(metaRec, 'image_source') : undefined;
        const source = isPlainRecord(rawSrc) ? rawSrc : null;
        return (
          source !== null &&
          readOwnPropStrict(source, 'kind') === 'free_place_photo' &&
          readOwnPropStrict(source, 'url') === w.photoUrl
        );
      };

      const prev = w.previous.master;
      const initialRow = await readMaster();
      const initialThumb = initialRow ? readOwnPropStrict(initialRow, 'thumbnail') : undefined;
      const initialItemId = initialRow ? readOwnPropStrict(initialRow, 'item_id') : undefined;
      if (!holdsJobPhoto(initialRow)) {
        // Recover an orphaned item-first write (e.g. crash, lost item-update response,
        // or failed rollback) when the master is still in its pre-job state.
        if (
          initialRow &&
          initialThumb === prev.thumbnail &&
          w.itemId &&
          w.previous.item &&
          initialItemId === w.itemId
        ) {
          const itemRaw = await supabase
            .from('items')
            .update({ images: [...w.previous.item.images], thumbnail: w.previous.item.thumbnail })
            .eq('id', w.itemId)
            .eq('thumbnail', w.photoUrl)
            .select('id');
          const itemRestored = readArray(itemRaw, 'restore items').length;
          if (itemRestored === 1) {
            return { master: 0, item: 1, itemOnlyRestore: true };
          }
        }
        return { master: 0, item: 0 };
      }

      // Restore the linked Item BEFORE the master so that if the item restore errors,
      // the master still holds w.photoUrl and rerunning --revert can safely retry both.
      let item = 0;
      if (w.itemId && w.previous.item && initialItemId === w.itemId) {
        const itemRaw = await supabase
          .from('items')
          .update({ images: [...w.previous.item.images], thumbnail: w.previous.item.thumbnail })
          .eq('id', w.itemId)
          .eq('thumbnail', w.photoUrl)
          .select('id');
        item = readArray(itemRaw, 'restore items').length;
      }

      const MAX_MASTER_REVERT_ATTEMPTS = 3;
      let currentRow: MasterRevertRow & { updated_at: string } = initialRow;
      let master = 0;
      let masterStillHoldsPhoto = true;

      for (let attempt = 0; attempt < MAX_MASTER_REVERT_ATTEMPTS; attempt += 1) {
        const rawMeta = readOwnPropStrict(currentRow, 'metadata');
        const metadata: Record<string, unknown> = isPlainRecord(rawMeta)
          ? stripUnsafeRecordKeys(rawMeta)
          : {};
        if (isPlainRecord(prev.metadata) && Object.hasOwn(prev.metadata, 'image_source')) {
          const prevSrc = readOwnPropStrict(prev.metadata, 'image_source');
          if (prevSrc !== OWN_PROP_THREW) {
            metadata.image_source = isPlainRecord(prevSrc)
              ? stripUnsafeRecordKeys(prevSrc)
              : prevSrc;
          }
        } else {
          delete metadata.image_source;
        }
        const currentUpdatedAt = readOwnPropStrict(currentRow, 'updated_at');
        let masterUpdate = supabase
          .from('master_products')
          .update({
            images: [...prev.images],
            thumbnail: prev.thumbnail,
            metadata,
            updated_at: new Date().toISOString(),
          })
          .eq('id', w.masterId)
          .eq('updated_at', typeof currentUpdatedAt === 'string' ? currentUpdatedAt : '')
          .eq('thumbnail', w.photoUrl);
        const currentItemId = readOwnPropStrict(currentRow, 'item_id');
        if (typeof currentItemId === 'string') {
          masterUpdate = masterUpdate.eq('item_id', currentItemId);
        }
        const masterRaw = await masterUpdate.select('id');
        master = readArray(masterRaw, 'restore master_products').length;
        if (master === 1) {
          masterStillHoldsPhoto = false;
          break;
        }
        const reread = await readMaster();
        if (!holdsJobPhoto(reread)) {
          masterStillHoldsPhoto = false;
          break;
        }
        currentRow = reread;
      }

      if (master === 1) return { master, item };
      if (masterStillHoldsPhoto) {
        return {
          master: 0,
          item,
          partialWarning:
            item === 1
              ? 'partial revert: linked item was restored, but master CAS missed after retries (master still holds the job photo due to concurrent updates; rerun --revert)'
              : 'partial revert: master CAS missed after retries (master still holds the job photo due to concurrent updates; rerun --revert)',
        };
      }
      if (item === 1) {
        return {
          master: 0,
          item,
          partialWarning:
            'partial revert: linked item was restored, but master no longer holds the photo this job wrote',
        };
      }
      return { master: 0, item: 0 };
    },
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Network deps (SSRF-safe official site + Wikimedia Commons API)                             */
/* ------------------------------------------------------------------------------------------ */

async function fetchCommonsJson(
  params: Record<string, string>,
  fetchBodyFn: (
    rawUrl: string,
    options: FetchBodyOptions
  ) => Promise<FetchedBody | null> = fetchBody
): Promise<Record<string, unknown> | null> {
  const url = new URL(COMMONS_API_BASE);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set('format', 'json');
  const body = await fetchBodyFn(url.toString(), {
    maxBytes: MAX_COMMONS_API_BYTES,
    accept: 'application/json',
  });
  if (!body) return null;
  try {
    const parsed = JSON.parse(new TextDecoder('utf-8').decode(body.bytes)) as unknown;
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function parseCommonsPages(data: Record<string, unknown> | null): WikimediaImageInfo[] {
  if (!isPlainRecord(data)) return [];
  const rawQuery = readOwnPropStrict(data, 'query');
  if (!isPlainRecord(rawQuery)) return [];
  const rawPages = readOwnPropStrict(rawQuery, 'pages');
  if (!isPlainRecord(rawPages)) return [];
  const scored: Array<{ index: number; info: WikimediaImageInfo }> = [];

  const nonNegativeInt = (v: unknown): number =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? (Object.is(v, -0) ? 0 : v) : 0;

  for (const pageKey of Object.keys(rawPages)) {
    if (isUnsafeObjectKey(pageKey)) continue;
    const page = readOwnPropStrict(rawPages, pageKey);
    if (!isPlainRecord(page)) continue;
    const rawPageId = readOwnPropStrict(page, 'pageid');
    const pageId = typeof rawPageId === 'number' && Number.isFinite(rawPageId) ? rawPageId : NaN;
    const rawTitle = readOwnPropStrict(page, 'title');
    const title = typeof rawTitle === 'string' ? rawTitle : '';
    const rawImageInfo = readOwnPropStrict(page, 'imageinfo');
    if (!isDenseArray(rawImageInfo) || rawImageInfo.length === 0) continue;
    const first = readOwnPropStrict(rawImageInfo, '0');
    if (!isPlainRecord(first)) continue;
    const rawUrl = readOwnPropStrict(first, 'url');
    const url = typeof rawUrl === 'string' ? rawUrl : '';
    if (!Number.isFinite(pageId) || !title || !url) continue;

    const rawExt = readOwnPropStrict(first, 'extmetadata');
    const ext = isPlainRecord(rawExt) ? rawExt : null;
    const metaVal = (key: string): string | null => {
      if (!ext || isUnsafeObjectKey(key) || !Object.hasOwn(ext, key)) return null;
      const entry = readOwnPropStrict(ext, key);
      if (!isPlainRecord(entry) || !Object.hasOwn(entry, 'value')) return null;
      const value = readOwnPropStrict(entry, 'value');
      return typeof value === 'string' ? value : null;
    };
    const nonFreeRaw = (metaVal('NonFree') ?? '').toLowerCase();
    const rawIndex = readOwnPropStrict(page, 'index');
    const index =
      typeof rawIndex === 'number' && Number.isFinite(rawIndex)
        ? rawIndex
        : Number.MAX_SAFE_INTEGER;
    const rawThumbUrl = readOwnPropStrict(first, 'thumburl');
    const rawMime = readOwnPropStrict(first, 'mime');

    scored.push({
      index,
      info: {
        pageId,
        title,
        url,
        thumbUrl: typeof rawThumbUrl === 'string' ? rawThumbUrl : null,
        width: nonNegativeInt(readOwnPropStrict(first, 'width')),
        height: nonNegativeInt(readOwnPropStrict(first, 'height')),
        mime: typeof rawMime === 'string' ? rawMime : '',
        licenseShortName: metaVal('LicenseShortName') ?? metaVal('License'),
        licenseUrl: metaVal('LicenseUrl'),
        nonFree: nonFreeRaw === 'true' || nonFreeRaw === '1',
        artist: metaVal('Artist'),
        credit: metaVal('Credit'),
        objectName: metaVal('ObjectName'),
        description: metaVal('ImageDescription'),
      },
    });
  }
  scored.sort((a, b) => a.index - b.index || a.info.pageId - b.info.pageId);
  return scored.map(s => s.info);
}

export function createNetworkPlacePhotoDeps(
  overrides: {
    readonly fetchBodyImpl?: (
      rawUrl: string,
      options: FetchBodyOptions
    ) => Promise<FetchedBody | null>;
    readonly allowAttributionLicenses?: boolean;
  } = {}
): PlacePhotoDeps {
  const fetchBodyFn = overrides.fetchBodyImpl ?? fetchBody;
  return {
    allowAttributionLicenses: overrides.allowAttributionLicenses ?? false,
    fetchPage: url => fetchPage(url),
    fetchImage: async url => {
      const got = await fetchBodyFn(url, {
        maxBytes: MAX_PHOTO_BYTES,
        accept: 'image/webp,image/png,image/jpeg,image/*;q=0.8',
      });
      return got ? { url: got.url, contentType: got.contentType, bytes: got.bytes } : null;
    },
    searchCommonsGeo: async (lat, lng, radiusMeters): Promise<WikimediaGeoHit[]> => {
      if (
        typeof lat !== 'number' ||
        typeof lng !== 'number' ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < -90 ||
        lat > 90 ||
        lng < -180 ||
        lng > 180
      ) {
        return [];
      }
      const safeRadius =
        typeof radiusMeters === 'number' && Number.isFinite(radiusMeters)
          ? Math.min(DEFAULT_COMMONS_GEO_RADIUS_M, Math.max(10, Math.round(radiusMeters)))
          : DEFAULT_COMMONS_GEO_RADIUS_M;
      const json = await fetchCommonsJson(
        {
          action: 'query',
          list: 'geosearch',
          gscoord: `${lat}|${lng}`,
          gsradius: String(safeRadius),
          gsnamespace: '6',
          gslimit: '10',
        },
        fetchBodyFn
      );
      const rawQuery = isPlainRecord(json) ? readOwnPropStrict(json, 'query') : undefined;
      const rawList = isPlainRecord(rawQuery)
        ? readOwnPropStrict(rawQuery, 'geosearch')
        : undefined;
      const list = isDenseArray(rawList) ? rawList : [];
      const hits: WikimediaGeoHit[] = [];
      for (let i = 0; i < list.length; i += 1) {
        const rec = readOwnPropStrict(list, String(i));
        if (!isPlainRecord(rec)) continue;
        const pageId = readOwnPropStrict(rec, 'pageid');
        const title = readOwnPropStrict(rec, 'title');
        const dist = readOwnPropStrict(rec, 'dist');
        if (
          typeof pageId === 'number' &&
          Number.isFinite(pageId) &&
          typeof title === 'string' &&
          typeof dist === 'number' &&
          Number.isFinite(dist)
        ) {
          hits.push({ pageId, title, distMeters: dist });
        }
      }
      return hits;
    },
    fetchCommonsImageInfo: async pageIds => {
      if (pageIds.length === 0) return [];
      const json = await fetchCommonsJson(
        {
          action: 'query',
          pageids: pageIds.slice(0, 20).join('|'),
          prop: 'imageinfo',
          iiprop: 'url|size|mime|extmetadata',
          iiurlwidth: '1200',
        },
        fetchBodyFn
      );
      return parseCommonsPages(json);
    },
    searchCommonsText: async query => {
      const json = await fetchCommonsJson(
        {
          action: 'query',
          generator: 'search',
          gsrnamespace: '6',
          gsrsearch: query,
          gsrlimit: '10',
          prop: 'imageinfo',
          iiprop: 'url|size|mime|extmetadata',
          iiurlwidth: '1200',
        },
        fetchBodyFn
      );
      return parseCommonsPages(json);
    },
  };
}

export interface SetFreePlacePhotosOptions {
  readonly env?: Record<string, string | undefined>;
  readonly createClient?: (
    env: Record<string, string | undefined>
  ) => Promise<RateSupabaseClient> | RateSupabaseClient;
  readonly resolvePhoto?: (place: PlaceMasterRow) => Promise<PlacePhotoPickResult>;
  readonly writeSnapshot?: PlacePhotoSnapshotWriter;
  readonly announce?: (line: string) => void;
}

async function createValidatedSupabaseClient(
  env: unknown,
  createClientFn?: (
    validatedEnv: Record<string, string | undefined>
  ) => Promise<RateSupabaseClient> | RateSupabaseClient
): Promise<{ readonly client: RateSupabaseClient; readonly runSecrets: readonly string[] }> {
  const safeEnv = validateEnvObject(env);

  // TOCTOU-safe single-read validation: read each env key at most once.
  const supabaseUrlVal = readEnvVarStrict(safeEnv, 'SUPABASE_URL');
  const rawUrl = supabaseUrlVal || readEnvVarStrict(safeEnv, 'NEXT_PUBLIC_SUPABASE_URL');

  const secretKeyPrimary = readEnvVarStrict(safeEnv, 'SUPABASE_SECRET_KEY', {
    asciiPrintable: true,
  });
  let secretKeyFallback = '';
  let readFallbackKey = false;
  if (!secretKeyPrimary) {
    readFallbackKey = true;
    secretKeyFallback = readEnvVarStrict(safeEnv, 'SUPABASE_KEY', { asciiPrintable: true });
  }
  const secretKey = secretKeyPrimary || secretKeyFallback;

  const runSecrets: string[] = [];
  if (secretKey) appendArrayElement(runSecrets, secretKey);
  for (const key of ENV_SECRET_KEYS) {
    if (key === 'SUPABASE_SECRET_KEY') continue;
    if (key === 'SUPABASE_KEY' && readFallbackKey) continue;
    const extraVal = readOwnStrictWithDescriptor(safeEnv, key);
    if (typeof extraVal === 'string' && extraVal.trim().length >= 6) {
      appendArrayElement(runSecrets, extraVal);
    }
  }

  if (!rawUrl || !secretKey) {
    throw new Error(MISSING_ENV_ERROR);
  }

  let safeUrl: string;
  try {
    const target = resolveBackfillSupabaseTarget(rawUrl);
    if (!isPlainRecord(target)) {
      throw new Error('Missing or malformed SUPABASE_URL in environment.');
    }
    const urlVal = readOwnStrictWithDescriptor(target, 'url');
    if (
      typeof urlVal !== 'string' ||
      urlVal.trim() === '' ||
      urlVal.length > MAX_ENV_CREDENTIAL_LENGTH ||
      /\p{Cc}/u.test(urlVal) ||
      hasLoneSurrogate(urlVal)
    ) {
      throw new Error('Missing or malformed SUPABASE_URL in environment.');
    }
    safeUrl = urlVal;
  } catch (err) {
    throw new Error(redactSecrets(err, runSecrets));
  }

  const validatedEnv: Record<string, string | undefined> = {
    SUPABASE_URL: safeUrl,
    SUPABASE_SECRET_KEY: secretKey,
  };
  const factory = createClientFn ?? createRateSupabaseClientFromEnv;
  let client: RateSupabaseClient;
  try {
    client = await factory(validatedEnv);
  } catch (err) {
    throw new Error(redactSecrets(err, runSecrets));
  }
  if (!resolveObjectMethod(client, 'from')) {
    throw new Error('Supabase client method "from" is not available');
  }
  return { client, runSecrets };
}

export async function setFreePlacePhotos(
  args: PlacePhotoArgs,
  options?: SetFreePlacePhotosOptions
): Promise<PlacePhotoResult> {
  const safeArgs = validatePlacePhotoRunArgs(args, 'setFreePlacePhotos');

  let rawEnv: unknown = typeof process !== 'undefined' ? process.env : undefined;
  let createClientFn: SetFreePlacePhotosOptions['createClient'];
  let resolvePhotoFn: SetFreePlacePhotosOptions['resolvePhoto'];
  let writeSnapshotFn: SetFreePlacePhotosOptions['writeSnapshot'];
  let announceFn: SetFreePlacePhotosOptions['announce'];

  if (options !== undefined) {
    if (!isStrictPlainRecord(options)) {
      throw new Error('setFreePlacePhotos options must be a plain object.');
    }
    const optEnv = readOwnStrictWithDescriptor(options, 'env');
    if (isUnreadableProp(optEnv)) {
      throw new Error('setFreePlacePhotos options.env could not be read.');
    }
    if (optEnv !== undefined) {
      rawEnv = optEnv;
    }
    createClientFn = readOptionalOwnFunction<
      NonNullable<SetFreePlacePhotosOptions['createClient']>
    >(options, 'createClient', 'options.createClient');
    resolvePhotoFn = readOptionalOwnFunction<
      NonNullable<SetFreePlacePhotosOptions['resolvePhoto']>
    >(options, 'resolvePhoto', 'options.resolvePhoto');
    writeSnapshotFn = readOptionalOwnFunction<
      NonNullable<SetFreePlacePhotosOptions['writeSnapshot']>
    >(options, 'writeSnapshot', 'options.writeSnapshot');
    announceFn = readOptionalOwnFunction<NonNullable<SetFreePlacePhotosOptions['announce']>>(
      options,
      'announce',
      'options.announce'
    );
  }

  const { client, runSecrets } = await createValidatedSupabaseClient(rawEnv, createClientFn);
  const store = createSupabasePlacePhotoStore(client, runSecrets);
  const networkDeps = resolvePhotoFn ? null : createNetworkPlacePhotoDeps();

  try {
    return await runPlacePhotos(store, safeArgs, {
      resolvePhoto:
        resolvePhotoFn ??
        (place =>
          resolvePlacePhoto(
            {
              name: place.name,
              website: officialWebsiteOf(place),
              geoLat: place.geo_lat,
              geoLng: place.geo_lng,
              cityOrProvince: cityLabelForPlace(place.province_code, place.address),
            },
            networkDeps!
          )),
      writeSnapshot:
        writeSnapshotFn ??
        createPlacePhotoSnapshotWriter(safeArgs.snapshotDir ?? DEFAULT_SNAPSHOT_DIR),
      announce: announceFn ?? (line => process.stdout.write(`${line}\n`)),
      extraSecrets: runSecrets,
    });
  } catch (err) {
    throw new Error(redactSecrets(err, runSecrets));
  }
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

export function isDirectExecution(...args: [argv?: unknown, metaUrl?: unknown]): boolean {
  const argv =
    args.length >= 1 ? args[0] : typeof process !== 'undefined' ? process.argv : undefined;
  const metaUrl = args.length >= 2 ? args[1] : import.meta.url;
  const entryArg = readEntryArgv1(argv);
  if (entryArg === null) return false;
  if (
    typeof metaUrl !== 'string' ||
    !metaUrl.startsWith('file://') ||
    metaUrl.length > MAX_MODULE_URL_LENGTH ||
    /\p{Cc}/u.test(metaUrl) ||
    hasLoneSurrogate(metaUrl)
  ) {
    return false;
  }
  try {
    const modulePath = fileURLToPath(metaUrl);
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

export function resolveDotenvPaths(metaUrl: unknown = import.meta.url): readonly string[] {
  if (
    typeof metaUrl !== 'string' ||
    !metaUrl.startsWith('file://') ||
    metaUrl.length > MAX_MODULE_URL_LENGTH ||
    /\p{Cc}/u.test(metaUrl) ||
    hasLoneSurrogate(metaUrl)
  ) {
    return [];
  }
  try {
    let modulePath = fileURLToPath(metaUrl);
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
  metaUrl: unknown = import.meta.url
): void {
  if (typeof configFn !== 'function') return;
  for (const envPath of resolveDotenvPaths(metaUrl)) {
    try {
      configFn({ path: envPath, quiet: true });
    } catch {
      // Ignore dotenv errors so already-populated process.env values can still be used.
    }
  }
}

if (isDirectExecution()) {
  void (async () => {
    loadDotenv();
    const rawArgv =
      typeof process !== 'undefined' && isPlainArray(process.argv) ? process.argv : [];
    const args = parsePlacePhotoArgs(rawArgv.slice(2));
    if (args.revert !== undefined) {
      const snapshot = await readPlacePhotoSnapshotFile(args.revert);
      if (!args.apply) {
        process.stdout.write(`${formatPlacePhotoRevert(snapshot)}\n`);
        return;
      }
      const { client, runSecrets } = await createValidatedSupabaseClient(process.env);
      const store = createSupabasePlacePhotoStore(client, runSecrets);
      let result: PlacePhotoRevertResult;
      try {
        result = await runPlacePhotoRevert(store, snapshot, args, { extraSecrets: runSecrets });
      } catch (err) {
        throw new Error(redactSecrets(err, runSecrets));
      }
      process.stdout.write(
        `reverted: ${result.restored} master(s)${result.itemOnlyRestored ? `, ${result.itemOnlyRestored} item-only` : ''}${result.skipped.length ? `; skipped ${result.skipped.join('; ')}` : ''}\n`
      );
      if (result.warnings.length > 0) {
        logger.warn(
          'place_photos.partial_revert',
          `Partial revert warnings (${result.warnings.length}): ${result.warnings.join('; ')}`
        );
      }
      return;
    }
    const result = await setFreePlacePhotos(args);
    if (args.reportJson !== undefined) {
      await writePlacePhotoReportFile(args.reportJson, result.plan.reports);
    }
    process.stdout.write(`${formatPlacePhotoPlan(result.plan)}\n`);
    if (result.dryRun) {
      process.stdout.write(
        `dry run: nothing written; to apply: --apply --expect ${result.plan.writes.length}\n`
      );
      const pin = placePhotoPinHint(result.plan);
      if (pin !== null) process.stdout.write(`To pin this plan: ${pin}\n`);
    } else {
      process.stdout.write(
        `applied: ${result.written} master(s) changed${result.skipped.length ? `; skipped ${result.skipped.join('; ')}` : ''}\n`
      );
    }
  })().catch((err: unknown) => {
    try {
      const env = typeof process !== 'undefined' ? process.env : undefined;
      logger.error('place_photos.fatal', `Place photo run failed: ${formatErrorMessage(err, env)}`);
    } catch {
      // Never allow fatal error logging failure to trigger an unhandled rejection.
    }
    process.exitCode = 1;
  });
}
