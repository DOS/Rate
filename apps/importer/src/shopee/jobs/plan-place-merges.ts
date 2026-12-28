/**
 * Plans the merge of duplicate place masters (DOS/Rate#2533). READ-ONLY: it never writes.
 *
 * One place that the crawl keyed twice (the province resolved differently, `vn` against a real
 * province) is two published masters with the same normalised name and address. This job finds
 * them, picks the survivor (a resolved province first, then the oldest) and prints the
 * `old_key=new_key` pairs for `rekey-previous-slugs.ts`, which does the merge with its own
 * safety: it adds the duplicate's slug to the survivor's `previous_slugs` (the old URL answers
 * 308), moves listings and alerts, archives the duplicate (never deletes) and refreshes stats.
 * Groups that are not provably one place (two resolved provinces, two geohashes, two Overture
 * source ids, coordinates over 50 m apart) are listed as
 * skipped and never paired. Places at different addresses, such as two branches of a chain,
 * never share an identity.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm exec tsx src/shopee/jobs/plan-place-merges.ts
 * then, after review:
 *   pnpm exec tsx src/shopee/jobs/rekey-previous-slugs.ts --place-duplicates --pairs <printed pairs>            (dry run)
 *   pnpm exec tsx src/shopee/jobs/rekey-previous-slugs.ts --place-duplicates --pairs <printed pairs> --apply --expect <n>
 *
 * Unknown arguments fail. The rekey job takes at most 100 pairs per run.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger } from '../logger.js';
import {
  planPlaceDuplicateMerges,
  type PlaceDuplicateGroup,
  type PlaceIdentityRow,
  type PlaceMergePair,
  type PlaceMergePlan,
  type SkippedPlaceGroup,
} from '../place-identity.js';
import { readPublishedPlaceIdentityRows } from '../place-identity-db.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';
import { MODEL_KEY_PATTERN, validateRekeyPairs } from './rekey-previous-slugs.js';

const defaultLogger = createImporterLogger('PlanPlaceMergesJob');

export const MAX_PAIRS_PER_RUN = 100;
export const MAX_PLACE_ROWS = 50_000;
export const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
export const MAX_FETCH_TIMEOUT_MS = 120_000;

const MAX_CLI_ARGS = 64;
const MAX_CLI_ARG_LENGTH = 1024;
const MAX_PLAN_ITEMS = 500_000;
const NULL_BODY_HTTP_STATUSES: ReadonlySet<number> = new Set([101, 204, 205, 304]);
const MAX_KEY_LENGTH = 200;
const MAX_FIELD_LENGTH = 4096;
const MAX_PATH_LENGTH = 4096;
const MAX_MODULE_URL_LENGTH = 4096;
const MAX_SUPABASE_URL_LENGTH = 2048;
const MAX_SUPABASE_KEY_LENGTH = 4096;
const MAX_ENV_CREDENTIAL_LENGTH = 4096;
const MAX_PROTO_DEPTH = 32;
export const MAX_EXTRA_SECRETS = 64;
export const MAX_REDACT_SCAN_LENGTH = 256 * 1024;
export const MAX_REDACT_OUTPUT_LENGTH = 1000;

const ENV_SECRET_KEYS = [
  'SUPABASE_SECRET_KEY',
  'SUPABASE_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_PUBLISHABLE_KEY',
  'SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
] as const;

const ENV_SNAPSHOT_KEYS = ['SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL', ...ENV_SECRET_KEYS] as const;

const PLAN_ENV_SNAPSHOTS = new WeakSet<object>();

const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const OWN_PROP_WRITE_ONLY = Symbol('OWN_PROP_WRITE_ONLY');

const PRINTABLE_ASCII_RE = /^[\x21-\x7E]+$/;
const BASE64URL_SEGMENT_RE = /^[A-Za-z0-9_-]+={0,2}$/;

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

export interface PlacePlanReport extends PlaceMergePlan {
  scanned: number;
  /** Pairs whose keys the re-key job accepts, in chunks of at most 100. */
  rekeyArgs: string[];
  /** Pairs the re-key job would refuse (a key that is not brand:model:variant). */
  unkeyable: Array<{ oldKey: string; newKey: string }>;
}

export interface RekeyKeyPair {
  readonly oldKey: string;
  readonly newKey: string;
}

export interface PlanPlaceMergesLogger {
  info(event: string, message: string, meta?: Record<string, unknown>): unknown;
  warn(event: string, message: string, meta?: Record<string, unknown>): unknown;
  error?(event: string, message: string, meta?: Record<string, unknown>): unknown;
}

export interface PlanPlaceMergesOptions {
  readonly readRows?: (supabase: RateSupabaseClient) => Promise<PlaceIdentityRow[]>;
  readonly planMerges?: (rows: readonly PlaceIdentityRow[]) => PlaceMergePlan;
  readonly logger?: PlanPlaceMergesLogger;
}

export interface PlanPlaceMergesEnvConfig {
  readonly url: string;
  readonly host: string;
  readonly key: string;
}

export type SupabaseClientFactory = (
  url: string,
  key: string,
  options: {
    auth: {
      persistSession: false;
      autoRefreshToken: false;
      detectSessionInUrl: false;
    };
    global: {
      fetch: typeof fetch;
    };
  }
) => unknown;

export interface CreateRateSupabaseClientOptions {
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

/* -------------------------------------------------------------------------- */
/* Guards, UTF-16 Helpers & Secret Redaction                                   */
/* -------------------------------------------------------------------------- */

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function isWellFormedUtf16(value: string): boolean {
  const maybe = value as string & { isWellFormed?: () => boolean };
  if (typeof maybe.isWellFormed === 'function') {
    return maybe.isWellFormed();
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function toWellFormedUtf16(value: string): string {
  const maybe = value as string & { toWellFormed?: () => string };
  if (typeof maybe.toWellFormed === 'function') {
    return maybe.toWellFormed();
  }
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value.slice(i, i + 2);
        i += 1;
      } else {
        out += '\uFFFD';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\uFFFD';
    } else {
      out += value[i]!;
    }
  }
  return out;
}

function sliceWellFormedUtf16(value: string, maxUnits: number): string {
  const safe = toWellFormedUtf16(value);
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

function stripAnsiEscapes(value: string): string {
  const esc = String.fromCharCode(0x1b);
  if (!value.includes(esc)) return value;
  let out = '';
  let i = 0;
  while (i < value.length) {
    if (value.charCodeAt(i) === 0x1b) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : -1;
      if (next === 0x5b) {
        // CSI sequence: ESC [ <param/intermediate 0x20..0x3f> <final 0x40..0x7e>
        let j = i + 2;
        while (j < value.length) {
          const c = value.charCodeAt(j);
          if (c >= 0x40 && c <= 0x7e) {
            j += 1;
            break;
          }
          if (c < 0x20 || c > 0x3f) {
            break;
          }
          j += 1;
        }
        i = j;
        continue;
      }
      if (next === 0x5d) {
        // OSC sequence: ESC ] ... (BEL 0x07 or ST ESC \)
        let j = i + 2;
        while (j < value.length) {
          const c = value.charCodeAt(j);
          if (c === 0x07) {
            j += 1;
            break;
          }
          if (c === 0x1b && j + 1 < value.length && value.charCodeAt(j + 1) === 0x5c) {
            j += 2;
            break;
          }
          j += 1;
        }
        i = j;
        continue;
      }
      i += 1;
      continue;
    }
    out += value[i]!;
    i += 1;
  }
  return out;
}

function safeJsonStringify(value: unknown): string {
  try {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? 'undefined' : encoded;
  } catch {
    return '"(unserializable)"';
  }
}

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeIsAbortSignal(value: unknown): value is AbortSignal {
  try {
    return typeof AbortSignal !== 'undefined' && value instanceof AbortSignal;
  } catch {
    return false;
  }
}

function defineOwnDataProp(
  target: object,
  key: string | number,
  value: unknown,
  enumerable = true
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.configurable = true;
  desc.enumerable = enumerable;
  desc.writable = true;
  Object.defineProperty(target, key, desc);
}

function appendArrayElement<T>(arr: T[], value: T): void {
  defineOwnDataProp(arr, arr.length, value, true);
}

function hasOwnStrict(obj: object, key: string): boolean | typeof OWN_PROP_THREW {
  try {
    return Object.hasOwn(obj, key);
  } catch {
    return OWN_PROP_THREW;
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

function isPlainEnvelope(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false;
  }
  try {
    Reflect.ownKeys(value);
    return !Object.hasOwn(value, '__proto__');
  } catch {
    return false;
  }
}

function isPlainArray(value: unknown): value is unknown[] {
  if (!safeIsArray(value)) {
    return false;
  }
  try {
    if (Object.getPrototypeOf(value) !== Array.prototype) {
      return false;
    }
    Reflect.ownKeys(value);
    return !Object.hasOwn(value, '__proto__');
  } catch {
    return false;
  }
}

function isProcessEnvOrPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  if (typeof process !== 'undefined' && value === process.env) {
    try {
      Reflect.ownKeys(value);
      return true;
    } catch {
      return false;
    }
  }
  return isPlainEnvelope(value);
}

function readOwnPropStrict(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    if (!Object.hasOwn(obj, key)) {
      return undefined;
    }
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc) {
      return OWN_PROP_THREW;
    }
    if (('get' in desc || 'set' in desc) && typeof desc.get !== 'function') {
      return OWN_PROP_WRITE_ONLY;
    }
    return (obj as Record<string, unknown>)[key];
  } catch {
    return OWN_PROP_THREW;
  }
}

function resolveMethod(obj: unknown, name: string): ((...a: unknown[]) => unknown) | null {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(name)) {
    return null;
  }
  try {
    let cur: object | null = obj;
    while (cur && cur !== Object.prototype) {
      if (Object.hasOwn(cur, name)) {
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

function readOptionalOwnFunction<T extends (...args: never[]) => unknown>(
  obj: Record<string, unknown>,
  key: string,
  label: string
): T | undefined {
  const present = hasOwnStrict(obj, key);
  if (present === OWN_PROP_THREW) {
    throw new Error(`${label} could not be inspected.`);
  }
  if (!present) {
    return undefined;
  }
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(obj, key);
  } catch {
    throw new Error(`${label} could not be read.`);
  }
  if (!desc || !Object.hasOwn(desc, 'value')) {
    throw new Error(`${label} must be a plain data property.`);
  }
  if (desc.value === undefined) {
    return undefined;
  }
  if (typeof desc.value !== 'function') {
    throw new Error(`${label} must be a function.`);
  }
  return desc.value as unknown as T;
}

function readOwnArrayElementStrict(arr: readonly unknown[], index: number): unknown {
  const indexKey = String(index);
  try {
    if (!Object.hasOwn(arr, indexKey)) {
      return undefined;
    }
    const desc = Object.getOwnPropertyDescriptor(arr, indexKey);
    if (!desc) {
      return OWN_PROP_THREW;
    }
    if (
      (Object.hasOwn(desc, 'get') || Object.hasOwn(desc, 'set')) &&
      typeof desc.get !== 'function'
    ) {
      return OWN_PROP_WRITE_ONLY;
    }
    return (arr as Record<number, unknown>)[index];
  } catch {
    return OWN_PROP_THREW;
  }
}

function stripLoneSurrogates(value: string): string {
  if (isWellFormedUtf16(value)) return value;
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

function normalizeForRedaction(
  text: string,
  maxNormalizedUnits: number
): { readonly text: string; readonly truncated: boolean } {
  let out = '';
  let prevWasControl = false;
  let started = false;
  let truncated = false;

  for (let i = 0; i < text.length;) {
    if (out.length >= maxNormalizedUnits) {
      truncated = true;
      break;
    }
    const code = text.charCodeAt(i);

    if (code === 0x1b) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : -1;
      if (next === 0x5b) {
        let j = i + 2;
        while (j < text.length) {
          const c = text.charCodeAt(j);
          if (c >= 0x40 && c <= 0x7e) {
            j += 1;
            break;
          }
          if (c < 0x20 || c > 0x3f) {
            break;
          }
          j += 1;
        }
        i = j;
        continue;
      }
      if (next === 0x5d) {
        let j = i + 2;
        while (j < text.length) {
          const c = text.charCodeAt(j);
          if (c === 0x07) {
            j += 1;
            break;
          }
          if (c === 0x1b && j + 1 < text.length && text.charCodeAt(j + 1) === 0x5c) {
            j += 2;
            break;
          }
          j += 1;
        }
        i = j;
        continue;
      }
      i += 1;
      continue;
    }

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
          i += 2;
          continue;
        }
      }
      i += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      i += 1;
      continue;
    }

    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      prevWasControl = true;
      i += 1;
      continue;
    }

    if (!started && (code === 0x20 || (code > 0x7f && /\s/u.test(text[i]!)))) {
      i += 1;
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
    i += 1;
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
  if (
    code <= 0x20 ||
    code === 0x2f || // '/'
    code === 0x3f || // '?'
    code === 0x23 || // '#'
    code === 0x22 || // '"'
    code === 0x60 || // '`'
    code === 0x3c || // '<'
    code === 0x3e || // '>'
    code === 0x5c || // '\\'
    (code >= 0x7f && code <= 0x9f) ||
    code === 0xa0
  ) {
    return true;
  }
  return code > 0x7f && /\s/u.test(text[index]!);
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
    if (!hasValidUrlSchemeBefore(input, sep, schemeFloor) || afterScheme >= input.length) {
      schemeFloor = afterScheme;
      searchFrom = afterScheme;
      continue;
    }
    schemeFloor = afterScheme;

    let pos = afterScheme;
    let firstColon = -1;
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
    }

    searchFrom = Math.max(afterScheme, pos);
  }
}

/**
 * Linear-time O(n) URL userinfo redactor using `indexOf('://')`.
 * Tracks the last `@` before RFC 3986 authority terminators (`/ ? # " \` < > \`, whitespace,
 * nested `://`) while preserving RFC 3986 sub-delims (`, ; ( ) '`) and `[REDACTED]` markers.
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

  // Run pure KMP from i = 0 for long candidates so periodic near-misses stay strictly O(N + M).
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
  /(?:((?:\b|(?<=\\[nrt]))(?:authorization|apikey|api_key|x-api-key|next_public_supabase_[a-z_]{0,64}key|supabase_[a-z_]{0,64}key|password)(?:\\?["'])?\s*[:=]\s*)(?:(?:bearer|basic|token)\s+)?|(?:\b|(?<=\\[nrt]))(Bearer|Basic)\s+|(?<=[:=])(Token)\s+)/gi;

const SECRET_HEADER_KEY_ANCHORED_RE =
  /^(?:authorization|apikey|api_key|x-api-key|next_public_supabase_[a-z_]{0,64}key|supabase_[a-z_]{0,64}key|password)(?:\\?["'])?\s*[:=]/i;

const QUOTED_SECRET_HEADER_KEY_ANCHORED_RE =
  /^(?:"(?:authorization|apikey|api_key|x-api-key|next_public_supabase_[a-z_]{0,64}key|supabase_[a-z_]{0,64}key|password)"|'(?:authorization|apikey|api_key|x-api-key|next_public_supabase_[a-z_]{0,64}key|supabase_[a-z_]{0,64}key|password)')\s*[:=]/i;

const FORM_SECRET_KEY_ANCHORED_RE =
  /^(?:authorization|apikey|api_key|x-api-key|next_public_supabase_[a-z_]{0,64}key|supabase_[a-z_]{0,64}key|password|access_token|token|secret|key)\s*=/i;

const AUTH_SCHEME_ANCHORED_RE = /^(?:bearer|basic)(?=\s)/i;
const EQUALS_AUTH_SCHEME_ANCHORED_RE = /^(?:bearer|basic|token)(?=\s)/i;

function startsWithSecretHeaderKey(input: string, index: number): boolean {
  if (index >= input.length) return false;
  const ch = input[index]!;
  if (ch === '\\') return false;
  if (ch === '"' || ch === "'") {
    return QUOTED_SECRET_HEADER_KEY_ANCHORED_RE.test(input.slice(index, index + 114));
  }
  return SECRET_HEADER_KEY_ANCHORED_RE.test(input.slice(index, index + 112));
}

function startsWithFormSecretKey(input: string, index: number): boolean {
  if (index >= input.length) return false;
  const ch = input[index]!;
  if (ch === '"' || ch === "'" || ch === '\\') return false;
  return FORM_SECRET_KEY_ANCHORED_RE.test(input.slice(index, index + 112));
}

function startsWithAuthScheme(input: string, index: number, allowToken = false): boolean {
  if (index >= input.length) return false;
  const code = input.charCodeAt(index);
  if (allowToken) {
    if (code !== 0x42 && code !== 0x62 && code !== 0x54 && code !== 0x74) return false;
    return EQUALS_AUTH_SCHEME_ANCHORED_RE.test(input.slice(index, index + 8));
  }
  if (code !== 0x42 && code !== 0x62) return false;
  return AUTH_SCHEME_ANCHORED_RE.test(input.slice(index, index + 8));
}

function advanceEscapedWhitespaceRun(text: string, index: number): number {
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

function isKvUnquotedStopChar(text: string, index: number, stopOnAmpersand: boolean): boolean {
  const code = text.charCodeAt(index);
  if (
    code <= 0x20 ||
    code === 0x2c || // ','
    code === 0x3b || // ';'
    code === 0x7d || // '}'
    code === 0x22 || // '"'
    code === 0x27 || // '\''
    (stopOnAmpersand && code === 0x26) // '&'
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

/**
 * Single-pass O(n) redactor unifying `key[:=]value` and `Bearer|Basic <token>` so whichever
 * construct starts first atomically consumes its entire quoted, JSON-escaped (`\"...\"`),
 * or unquoted value (including triple-backslash escapes, trailing `\`/`\\` at EOF, and
 * non-base64 Basic tokens) without regex backtracking.
 */
function redactAuthAndKvSecrets(input: string): string {
  AUTH_OR_KV_PREFIX_RE.lastIndex = 0;
  let out = '';
  let emitPos = 0;
  let m: RegExpExecArray | null;

  while ((m = AUTH_OR_KV_PREFIX_RE.exec(input)) !== null) {
    const kvPrefix = m[1];
    const authScheme = m[2] ?? m[3];
    const valStart = m.index + m[0].length;
    if (valStart >= input.length) {
      break;
    }
    if (startsWithSecretHeaderKey(input, valStart) || startsWithAuthScheme(input, valStart)) {
      AUTH_OR_KV_PREFIX_RE.lastIndex = valStart;
      continue;
    }

    const firstChar = input[valStart]!;
    let valEnd = valStart;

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
      valEnd = pos;
    } else if (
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
            pos = input.length;
            break;
          }
          if (input[afterBs] === quote) {
            if (bs % 2 === 0) {
              pos = afterBs;
              break;
            }
            if (bs % 4 === 1) {
              pos = afterBs + 1;
              break;
            }
            pos = afterBs + 1;
          } else {
            pos = afterBs;
          }
        } else if (ch === quote) {
          break;
        } else {
          pos += 1;
        }
      }
      valEnd = pos;
    } else if (authScheme !== undefined) {
      let pos = valStart;
      let lastAmpPos = -1;
      while (pos < input.length && !isBearerUnquotedStopChar(input, pos)) {
        const code = input.charCodeAt(pos);
        if (code === 0x26) {
          if (
            startsWithFormSecretKey(input, pos + 1) ||
            startsWithSecretHeaderKey(input, pos + 1) ||
            startsWithAuthScheme(input, pos + 1)
          ) {
            break;
          }
          lastAmpPos = pos;
        } else if ((code === 0x3d || code === 0x3a) && startsWithAuthScheme(input, pos + 1, true)) {
          if (lastAmpPos > valStart) {
            pos = lastAmpPos;
          }
          break;
        } else if (code === 0x5c) {
          const afterEscWs = advanceEscapedWhitespaceRun(input, pos);
          if (afterEscWs > pos) {
            if (
              startsWithSecretHeaderKey(input, afterEscWs) ||
              startsWithAuthScheme(input, afterEscWs) ||
              startsWithFormSecretKey(input, afterEscWs)
            ) {
              break;
            }
            pos = afterEscWs;
            continue;
          }
        }
        pos += 1;
      }
      valEnd = pos;
    } else {
      const isQueryParam =
        m.index > 0 &&
        (input.charCodeAt(m.index - 1) === 0x3f || input.charCodeAt(m.index - 1) === 0x26);
      let pos = valStart;
      let lastAmpPos = -1;
      while (pos < input.length && !isKvUnquotedStopChar(input, pos, isQueryParam)) {
        const code = input.charCodeAt(pos);
        if (code === 0x26 && !isQueryParam) {
          if (
            startsWithFormSecretKey(input, pos + 1) ||
            startsWithSecretHeaderKey(input, pos + 1) ||
            startsWithAuthScheme(input, pos + 1)
          ) {
            break;
          }
          lastAmpPos = pos;
        } else if ((code === 0x3d || code === 0x3a) && startsWithAuthScheme(input, pos + 1, true)) {
          if (lastAmpPos > valStart) {
            pos = lastAmpPos;
          }
          break;
        } else if (code === 0x5c) {
          const afterEscWs = advanceEscapedWhitespaceRun(input, pos);
          if (afterEscWs > pos) {
            if (
              startsWithSecretHeaderKey(input, afterEscWs) ||
              startsWithAuthScheme(input, afterEscWs) ||
              startsWithFormSecretKey(input, afterEscWs)
            ) {
              break;
            }
            pos = afterEscWs;
            continue;
          }
        }
        pos += 1;
      }
      valEnd = pos;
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
  extraSecrets?: readonly (string | undefined)[],
  maxOutputUnits: number = MAX_REDACT_OUTPUT_LENGTH
): string {
  const input = typeof text === 'string' ? text : '';
  const candidates: string[] = [];
  const oversizedPrefixes: string[] = [];
  let maxCandidateLength = 0;

  if (safeIsArray(extraSecrets)) {
    let secretsLen = 0;
    try {
      secretsLen = Math.min(extraSecrets.length, MAX_EXTRA_SECRETS);
    } catch {
      secretsLen = 0;
    }
    for (let i = 0; i < secretsLen; i += 1) {
      const secret = readOwnArrayElementStrict(extraSecrets, i);
      if (typeof secret === 'string') {
        const isOversized = secret.length > MAX_REDACT_SCAN_LENGTH;
        if (isOversized) {
          // Bound oversized secrets to a <= MAX_ENV_CREDENTIAL_LENGTH prefix so the prefix
          // always fits within `dropMargin` regardless of where the secret begins in the scan window.
          const boundedPrefix = normalizeForRedaction(secret, MAX_ENV_CREDENTIAL_LENGTH).text;
          if (boundedPrefix.length >= 6) {
            appendArrayElement(oversizedPrefixes, boundedPrefix);
          }
        } else {
          const sanitizedRaw = stripAnsiEscapes(stripLoneSurrogates(secret)).replace(
            /\p{Cc}+/gu,
            ' '
          );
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
    out = sliceWellFormedUtf16(mapped.text, cutAt).trimEnd();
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
    .replace(
      /\b(?:sb_secret|sb_publishable|sbp|dos_sk|sk_live|sk_test|pk_live|pk_test)_[A-Za-z0-9_-]+/gi,
      '[REDACTED]'
    )
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})(?![A-Za-z0-9_-])/g,
      '[REDACTED]'
    )
    .replace(
      /([?&](?:apikey|api_key|access_token|token|secret|key|password)=)[^&\s"'`,;)}]+/gi,
      '$1[REDACTED]'
    );

  const safeMax =
    typeof maxOutputUnits === 'number' && Number.isInteger(maxOutputUnits) && maxOutputUnits > 0
      ? maxOutputUnits
      : MAX_REDACT_OUTPUT_LENGTH;

  if (normalized.truncated) {
    const suffix = ' [truncated]';
    const budget = Math.max(0, safeMax - suffix.length);
    const trimmed = sliceWellFormedUtf16(redacted, budget).trimEnd();
    return trimmed ? `${trimmed}${suffix}` : sliceWellFormedUtf16('[truncated]', safeMax);
  }
  return sliceWellFormedUtf16(redacted, safeMax).trimEnd();
}

function sanitizeLogField(value: unknown, maxUnits = 256): string {
  if (typeof value !== 'string') return '';
  return redactSecretPatterns(value, undefined, maxUnits);
}

/**
 * Redacts credentials, Bearer/Basic tokens, JWTs, Supabase/API keys, embedded URL credentials,
 * sensitive query/header values, and optional explicit secrets before logging or surfacing
 * fatal errors. Strips ANSI escapes and control characters while preserving well-formed UTF-16.
 */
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
        let cur: object | null = raw as object;
        let writeOnly = false;
        let depth = 0;
        while (cur && cur !== Object.prototype && depth <= MAX_PROTO_DEPTH) {
          if (Object.hasOwn(cur, 'message')) {
            const desc = Object.getOwnPropertyDescriptor(cur, 'message');
            if (
              desc &&
              (Object.hasOwn(desc, 'get') || Object.hasOwn(desc, 'set')) &&
              typeof desc.get !== 'function'
            ) {
              writeOnly = true;
            }
            break;
          }
          cur = Object.getPrototypeOf(cur) as object | null;
          depth += 1;
        }
        msg = writeOnly ? undefined : (raw as Error).message;
      } catch {
        msg = undefined;
      }
      text = typeof msg === 'string' && msg.length > 0 ? msg : 'unknown error';
    } else if (typeof raw === 'object' && raw !== null) {
      const ownMsg = readOwnPropStrict(raw, 'message');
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

  return redactSecretPatterns(text, extraSecrets, MAX_REDACT_OUTPUT_LENGTH) || 'unknown error';
}

export function formatFatalErrorMessage(err: unknown, env?: unknown): string {
  const extraSecrets: Array<string | undefined> = [];
  if (isProcessEnvOrPlainRecord(env)) {
    for (let i = 0; i < ENV_SECRET_KEYS.length; i += 1) {
      const value = readOwnPropStrict(env, ENV_SECRET_KEYS[i]!);
      if (typeof value === 'string') {
        appendArrayElement(extraSecrets, value);
      }
    }
  }
  return redactSecrets(err, extraSecrets);
}

function readDensePlainArray(value: unknown, label: string, maxItems: number): unknown[] {
  if (!isPlainArray(value)) {
    throw new Error(`${label} must be a plain array.`);
  }
  let len: unknown;
  try {
    len = value.length;
  } catch {
    throw new Error(`${label} length could not be read.`);
  }
  if (typeof len !== 'number' || !Number.isInteger(len) || len < 0 || Object.is(len, -0)) {
    throw new Error(`${label} length is invalid.`);
  }
  if (len > maxItems) {
    throw new Error(`${label} exceeds maximum length (${maxItems}).`);
  }
  const out: unknown[] = [];
  for (let i = 0; i < len; i += 1) {
    const present = hasOwnStrict(value, String(i));
    if (present === OWN_PROP_THREW) {
      throw new Error(`${label}[${i}] could not be inspected.`);
    }
    if (!present) {
      throw new Error(`${label} must not contain sparse holes (missing index ${i}).`);
    }
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(value, i);
    } catch {
      throw new Error(`${label}[${i}] descriptor could not be read.`);
    }
    if (!desc || (('get' in desc || 'set' in desc) && typeof desc.get !== 'function')) {
      throw new Error(`${label}[${i}] is a write-only accessor.`);
    }
    let item: unknown;
    try {
      item = (value as Record<number, unknown>)[i];
    } catch {
      throw new Error(`${label}[${i}] getter threw.`);
    }
    appendArrayElement(out, item);
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* CLI Argument Guard                                                          */
/* -------------------------------------------------------------------------- */

export function assertNoArgs(argv: readonly string[]): void {
  if (!isPlainArray(argv)) {
    throw new Error('Arguments must be a plain array.');
  }
  let len: unknown;
  try {
    len = argv.length;
  } catch {
    throw new Error('Arguments length could not be read.');
  }
  if (typeof len !== 'number' || !Number.isInteger(len) || len < 0 || Object.is(len, -0)) {
    throw new Error('Arguments length is invalid.');
  }
  if (len === 0) {
    return;
  }
  if (len > MAX_CLI_ARGS) {
    throw new Error(`Too many arguments (max ${MAX_CLI_ARGS}).`);
  }
  const present = hasOwnStrict(argv, '0');
  if (present === OWN_PROP_THREW) {
    throw new Error('Argument at index 0 could not be inspected.');
  }
  if (!present) {
    throw new Error('Sparse argument at index 0.');
  }
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(argv, 0);
  } catch {
    throw new Error('Argument at index 0 could not be read.');
  }
  if (!desc || (('get' in desc || 'set' in desc) && typeof desc.get !== 'function')) {
    throw new Error('Argument at index 0 is a write-only accessor.');
  }
  let first: unknown;
  try {
    first = (argv as Record<number, unknown>)[0];
  } catch {
    throw new Error('Argument at index 0 getter threw.');
  }
  if (typeof first !== 'string') {
    throw new Error('Argument at index 0 must be a string.');
  }
  const safeDisplay = sanitizeLogField(first, MAX_CLI_ARG_LENGTH);
  throw new Error(`Unknown argument ${JSON.stringify(safeDisplay)}`);
}

/* -------------------------------------------------------------------------- */
/* Row, Plan & Global Re-Key Pair Validation                                   */
/* -------------------------------------------------------------------------- */

function readRequiredStringProp(
  obj: Record<string, unknown>,
  key: string,
  label: string,
  allowEmpty = true
): string {
  const value = readOwnPropStrict(obj, key);
  if (value === OWN_PROP_THREW) {
    throw new Error(`${label}.${key} getter threw.`);
  }
  if (value === OWN_PROP_WRITE_ONLY) {
    throw new Error(`${label}.${key} is a write-only accessor.`);
  }
  if (typeof value !== 'string') {
    throw new Error(`${label}.${key} must be a string.`);
  }
  if (!allowEmpty && value.length === 0) {
    throw new Error(`${label}.${key} must be a non-empty string.`);
  }
  if (value.length > MAX_FIELD_LENGTH) {
    throw new Error(`${label}.${key} exceeds maximum length (${MAX_FIELD_LENGTH}).`);
  }
  return value;
}

function readNullableStringProp(
  obj: Record<string, unknown>,
  key: string,
  label: string
): string | null {
  const value = readOwnPropStrict(obj, key);
  if (value === OWN_PROP_THREW) {
    throw new Error(`${label}.${key} getter threw.`);
  }
  if (value === OWN_PROP_WRITE_ONLY) {
    throw new Error(`${label}.${key} is a write-only accessor.`);
  }
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new Error(`${label}.${key} must be a string or null.`);
  }
  if (value.length > MAX_FIELD_LENGTH) {
    throw new Error(`${label}.${key} exceeds maximum length (${MAX_FIELD_LENGTH}).`);
  }
  return value;
}

function readOptionalCoordinateProp(
  obj: Record<string, unknown>,
  key: 'lat' | 'lng',
  limit: number,
  label: string
): { present: boolean; value: number | null | undefined; outOfRange: boolean } {
  const present = hasOwnStrict(obj, key);
  if (present === OWN_PROP_THREW) {
    throw new Error(`${label}.${key} could not be inspected.`);
  }
  if (!present) {
    return { present: false, value: undefined, outOfRange: false };
  }
  const value = readOwnPropStrict(obj, key);
  if (value === OWN_PROP_THREW) {
    throw new Error(`${label}.${key} getter threw.`);
  }
  if (value === OWN_PROP_WRITE_ONLY) {
    throw new Error(`${label}.${key} is a write-only accessor.`);
  }
  if (value === undefined || value === null) {
    return { present: true, value, outOfRange: false };
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label}.${key} must be a finite coordinate or null.`);
  }
  if (Math.abs(value) > limit) {
    return { present: true, value: null, outOfRange: true };
  }
  return { present: true, value: Object.is(value, -0) ? 0 : value, outOfRange: false };
}

function readOptionalSourceIdProp(
  obj: Record<string, unknown>,
  label: string
): { present: boolean; value: string | null | undefined } {
  const present = hasOwnStrict(obj, 'sourceId');
  if (present === OWN_PROP_THREW) {
    throw new Error(`${label}.sourceId could not be inspected.`);
  }
  if (!present) {
    return { present: false, value: undefined };
  }
  const value = readOwnPropStrict(obj, 'sourceId');
  if (value === OWN_PROP_THREW) {
    throw new Error(`${label}.sourceId getter threw.`);
  }
  if (value === OWN_PROP_WRITE_ONLY) {
    throw new Error(`${label}.sourceId is a write-only accessor.`);
  }
  if (value === undefined || value === null) {
    return { present: true, value };
  }
  if (typeof value !== 'string' || value.length > MAX_FIELD_LENGTH) {
    throw new Error(`${label}.sourceId must be a string or null.`);
  }
  return { present: true, value };
}

function validatePlaceIdentityRow(
  raw: unknown,
  label: string,
  logWarn?: (event: string, message: string, meta?: Record<string, unknown>) => unknown
): PlaceIdentityRow {
  if (!isPlainEnvelope(raw)) {
    throw new Error(`${label} must be a plain object.`);
  }
  const id = readRequiredStringProp(raw, 'id', label, false);
  const modelKey = readRequiredStringProp(raw, 'modelKey', label);
  const slug = readRequiredStringProp(raw, 'slug', label);
  const name = readRequiredStringProp(raw, 'name', label);
  const categoryId = readRequiredStringProp(raw, 'categoryId', label);
  const provinceCode = readRequiredStringProp(raw, 'provinceCode', label);
  const address = readNullableStringProp(raw, 'address', label);
  const geohash7 = readNullableStringProp(raw, 'geohash7', label);
  const createdAt = readRequiredStringProp(raw, 'createdAt', label);
  const lat = readOptionalCoordinateProp(raw, 'lat', 90, label);
  const lng = readOptionalCoordinateProp(raw, 'lng', 180, label);
  const sourceId = readOptionalSourceIdProp(raw, label);

  const coordOutOfRange = lat.outOfRange || lng.outOfRange;
  if (coordOutOfRange && logWarn) {
    logWarn(
      'place_merge.invalid_coordinate',
      `normalised out-of-range coordinates to null for ${sanitizeLogField(slug, 256) || sanitizeLogField(id, 256)}`,
      { id: sanitizeLogField(id, 256) }
    );
  }
  const safeLat = coordOutOfRange ? null : lat.value;
  const safeLng = coordOutOfRange ? null : lng.value;

  const materialized: PlaceIdentityRow = {
    id,
    modelKey,
    slug,
    name,
    categoryId,
    provinceCode,
    address,
    geohash7,
    createdAt,
    ...(lat.present ? { lat: safeLat } : {}),
    ...(lng.present ? { lng: safeLng } : {}),
    ...(sourceId.present ? { sourceId: sourceId.value } : {}),
  };
  return materialized;
}

function validatePlaceMergePlan(
  rawPlan: unknown,
  logWarn?: (event: string, message: string, meta?: Record<string, unknown>) => unknown
): {
  groups: PlaceDuplicateGroup[];
  pairs: PlaceMergePair[];
  skipped: SkippedPlaceGroup[];
} {
  if (!isPlainEnvelope(rawPlan)) {
    throw new Error('planPlaceDuplicateMerges must return a plain object.');
  }

  const rawGroupsProp = readOwnPropStrict(rawPlan, 'groups');
  if (rawGroupsProp === OWN_PROP_THREW || rawGroupsProp === OWN_PROP_WRITE_ONLY) {
    throw new Error('plan.groups could not be read.');
  }
  const rawPairsProp = readOwnPropStrict(rawPlan, 'pairs');
  if (rawPairsProp === OWN_PROP_THREW || rawPairsProp === OWN_PROP_WRITE_ONLY) {
    throw new Error('plan.pairs could not be read.');
  }
  const rawSkippedProp = readOwnPropStrict(rawPlan, 'skipped');
  if (rawSkippedProp === OWN_PROP_THREW || rawSkippedProp === OWN_PROP_WRITE_ONLY) {
    throw new Error('plan.skipped could not be read.');
  }

  const rawGroups = readDensePlainArray(rawGroupsProp, 'plan.groups', MAX_PLAN_ITEMS);
  const rawPairs = readDensePlainArray(rawPairsProp, 'plan.pairs', MAX_PLAN_ITEMS);
  const rawSkipped = readDensePlainArray(rawSkippedProp, 'plan.skipped', MAX_PLAN_ITEMS);

  const groups: PlaceDuplicateGroup[] = [];
  for (let i = 0; i < rawGroups.length; i += 1) {
    const rawGroup = rawGroups[i];
    const label = `plan.groups[${i}]`;
    if (!isPlainEnvelope(rawGroup)) {
      throw new Error(`${label} must be a plain object.`);
    }
    const identity = readRequiredStringProp(rawGroup, 'identity', label);
    const rawSurvivor = readOwnPropStrict(rawGroup, 'survivor');
    if (rawSurvivor === OWN_PROP_THREW || rawSurvivor === OWN_PROP_WRITE_ONLY) {
      throw new Error(`${label}.survivor could not be read.`);
    }
    const survivor = validatePlaceIdentityRow(rawSurvivor, `${label}.survivor`, logWarn);
    const rawDuplicatesProp = readOwnPropStrict(rawGroup, 'duplicates');
    if (rawDuplicatesProp === OWN_PROP_THREW || rawDuplicatesProp === OWN_PROP_WRITE_ONLY) {
      throw new Error(`${label}.duplicates could not be read.`);
    }
    const rawDuplicates = readDensePlainArray(
      rawDuplicatesProp,
      `${label}.duplicates`,
      MAX_PLAN_ITEMS
    );
    const duplicates: PlaceIdentityRow[] = [];
    for (let j = 0; j < rawDuplicates.length; j += 1) {
      appendArrayElement(
        duplicates,
        validatePlaceIdentityRow(rawDuplicates[j], `${label}.duplicates[${j}]`, logWarn)
      );
    }
    appendArrayElement(groups, { identity, survivor, duplicates });
  }

  const pairs: PlaceMergePair[] = [];
  for (let i = 0; i < rawPairs.length; i += 1) {
    const rawPair = rawPairs[i];
    const label = `plan.pairs[${i}]`;
    if (!isPlainEnvelope(rawPair)) {
      throw new Error(`${label} must be a plain object.`);
    }
    const oldKey = readRequiredStringProp(rawPair, 'oldKey', label);
    const newKey = readRequiredStringProp(rawPair, 'newKey', label);
    const oldSlug = readRequiredStringProp(rawPair, 'oldSlug', label);
    const newSlug = readRequiredStringProp(rawPair, 'newSlug', label);
    const categoryId = readRequiredStringProp(rawPair, 'categoryId', label);
    appendArrayElement(pairs, { oldKey, newKey, oldSlug, newSlug, categoryId });
  }

  const skipped: SkippedPlaceGroup[] = [];
  for (let i = 0; i < rawSkipped.length; i += 1) {
    const rawEntry = rawSkipped[i];
    const label = `plan.skipped[${i}]`;
    if (!isPlainEnvelope(rawEntry)) {
      throw new Error(`${label} must be a plain object.`);
    }
    const identity = readRequiredStringProp(rawEntry, 'identity', label);
    const rawSlugsProp = readOwnPropStrict(rawEntry, 'slugs');
    if (rawSlugsProp === OWN_PROP_THREW || rawSlugsProp === OWN_PROP_WRITE_ONLY) {
      throw new Error(`${label}.slugs could not be read.`);
    }
    const rawSlugs = readDensePlainArray(rawSlugsProp, `${label}.slugs`, MAX_PLAN_ITEMS);
    const slugs: string[] = [];
    for (let j = 0; j < rawSlugs.length; j += 1) {
      const slug = rawSlugs[j];
      if (typeof slug !== 'string' || slug.length > MAX_FIELD_LENGTH) {
        throw new Error(`${label}.slugs[${j}] must be a string.`);
      }
      appendArrayElement(slugs, slug);
    }
    const reason = readRequiredStringProp(rawEntry, 'reason', label);
    appendArrayElement(skipped, { identity, slugs, reason });
  }

  return { groups, pairs, skipped };
}

function isUsableModelKey(key: unknown): key is string {
  return (
    typeof key === 'string' &&
    key.length > 0 &&
    key.length <= MAX_KEY_LENGTH &&
    !/\p{Cc}/u.test(key) &&
    isWellFormedUtf16(key) &&
    !isUnsafeObjectKey(key) &&
    MODEL_KEY_PATTERN.test(key)
  );
}

/**
 * Validates all re-key pairs globally before 100-pair chunking so cross-chunk duplicates,
 * conflicting targets for the same old key, cross-chunk chains, and oldKey === newKey
 * self-rekeys are caught across the entire plan.
 */
export function validateGlobalRekeyPairs(
  pairs: readonly RekeyKeyPair[]
): Array<{ oldKey: string; newKey: string }> {
  const safeEntries = readDensePlainArray(pairs, 'rekeyPairs', MAX_PLAN_ITEMS);
  const oldToNew = new Map<string, string>();
  const newKeys = new Set<string>();
  const validated: Array<{ oldKey: string; newKey: string }> = [];

  for (let i = 0; i < safeEntries.length; i += 1) {
    const entry = safeEntries[i];
    if (!isPlainEnvelope(entry)) {
      throw new Error(`not a model_key (brand:model:variant): malformed pair at index ${i}`);
    }
    const rawOld = readOwnPropStrict(entry, 'oldKey');
    const rawNew = readOwnPropStrict(entry, 'newKey');
    if (rawOld === OWN_PROP_THREW || rawOld === OWN_PROP_WRITE_ONLY || !isUsableModelKey(rawOld)) {
      const display =
        rawOld === OWN_PROP_THREW || rawOld === OWN_PROP_WRITE_ONLY
          ? '"(unreadable)"'
          : safeJsonStringify(typeof rawOld === 'string' ? sanitizeLogField(rawOld, 200) : rawOld);
      throw new Error(`not a model_key (brand:model:variant): ${display}`);
    }
    if (rawNew === OWN_PROP_THREW || rawNew === OWN_PROP_WRITE_ONLY || !isUsableModelKey(rawNew)) {
      const display =
        rawNew === OWN_PROP_THREW || rawNew === OWN_PROP_WRITE_ONLY
          ? '"(unreadable)"'
          : safeJsonStringify(typeof rawNew === 'string' ? sanitizeLogField(rawNew, 200) : rawNew);
      throw new Error(`not a model_key (brand:model:variant): ${display}`);
    }
    if (rawOld === rawNew) {
      throw new Error(`old and new key are the same: ${rawOld}`);
    }
    const existingTarget = oldToNew.get(rawOld);
    if (existingTarget !== undefined) {
      if (existingTarget !== rawNew) {
        throw new Error(
          `old key repeated with conflicting target: ${rawOld} (${existingTarget} vs ${rawNew})`
        );
      }
      throw new Error(`old key repeated: ${rawOld}`);
    }
    oldToNew.set(rawOld, rawNew);
    newKeys.add(rawNew);
    appendArrayElement(validated, { oldKey: rawOld, newKey: rawNew });
  }

  for (const oldKey of oldToNew.keys()) {
    if (newKeys.has(oldKey)) {
      throw new Error(`${oldKey} is both an old and a new key (chained re-key)`);
    }
  }

  return validated;
}

function resolvePlanOptions(options: PlanPlaceMergesOptions | undefined): {
  readRows: (supabase: RateSupabaseClient) => Promise<PlaceIdentityRow[]>;
  planMerges: (rows: readonly PlaceIdentityRow[]) => PlaceMergePlan;
  logInfo: (event: string, message: string, meta?: Record<string, unknown>) => unknown;
  logWarn: (event: string, message: string, meta?: Record<string, unknown>) => unknown;
} {
  if (options === undefined) {
    return {
      readRows: readPublishedPlaceIdentityRows,
      planMerges: planPlaceDuplicateMerges,
      logInfo: defaultLogger.info.bind(defaultLogger),
      logWarn: defaultLogger.warn.bind(defaultLogger),
    };
  }
  if (!isPlainEnvelope(options)) {
    throw new Error('planPlaceMergesWith options must be a plain object.');
  }
  const readRows =
    readOptionalOwnFunction<NonNullable<PlanPlaceMergesOptions['readRows']>>(
      options,
      'readRows',
      'options.readRows'
    ) ?? readPublishedPlaceIdentityRows;
  const planMerges =
    readOptionalOwnFunction<NonNullable<PlanPlaceMergesOptions['planMerges']>>(
      options,
      'planMerges',
      'options.planMerges'
    ) ?? planPlaceDuplicateMerges;

  let logInfo: (event: string, message: string, meta?: Record<string, unknown>) => unknown =
    defaultLogger.info.bind(defaultLogger);
  let logWarn: (event: string, message: string, meta?: Record<string, unknown>) => unknown =
    defaultLogger.warn.bind(defaultLogger);

  const hasLogger = hasOwnStrict(options, 'logger');
  if (hasLogger === OWN_PROP_THREW) {
    throw new Error('options.logger could not be inspected.');
  }
  if (hasLogger) {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(options, 'logger');
    } catch {
      throw new Error('options.logger could not be read.');
    }
    if (!desc || !Object.hasOwn(desc, 'value')) {
      throw new Error('options.logger must be a plain data property.');
    }
    if (desc.value !== undefined) {
      const infoFn = resolveMethod(desc.value, 'info');
      const warnFn = resolveMethod(desc.value, 'warn');
      if (!infoFn || !warnFn) {
        throw new Error('options.logger must provide info and warn methods.');
      }
      logInfo = infoFn as (
        event: string,
        message: string,
        meta?: Record<string, unknown>
      ) => unknown;
      logWarn = warnFn as (
        event: string,
        message: string,
        meta?: Record<string, unknown>
      ) => unknown;
    }
  }

  return { readRows, planMerges, logInfo, logWarn };
}

export async function planPlaceMergesWith(
  supabase: RateSupabaseClient,
  options?: PlanPlaceMergesOptions
): Promise<PlacePlanReport> {
  if (!resolveMethod(supabase, 'from')) {
    throw new Error('planPlaceMergesWith requires a valid Supabase client with a .from() method.');
  }
  const { readRows, planMerges, logInfo, logWarn } = resolvePlanOptions(options);

  const rawRows = await readRows(supabase);
  const denseRows = readDensePlainArray(rawRows, 'rows', MAX_PLACE_ROWS);
  const rows: PlaceIdentityRow[] = [];
  for (let i = 0; i < denseRows.length; i += 1) {
    appendArrayElement(rows, validatePlaceIdentityRow(denseRows[i], `rows[${i}]`, logWarn));
  }

  const plan = validatePlaceMergePlan(planMerges(rows), logWarn);

  // Single O(N) partition pass over validated pairs (eliminates O(N^2) usable.includes()).
  const rekeyPairs: Array<{ oldKey: string; newKey: string }> = [];
  const unkeyable: Array<{ oldKey: string; newKey: string }> = [];
  for (let i = 0; i < plan.pairs.length; i += 1) {
    const p = plan.pairs[i]!;
    if (isUsableModelKey(p.oldKey) && isUsableModelKey(p.newKey)) {
      appendArrayElement(rekeyPairs, { oldKey: p.oldKey, newKey: p.newKey });
    } else {
      appendArrayElement(unkeyable, { oldKey: p.oldKey, newKey: p.newKey });
    }
  }

  // Validate ALL pairs globally BEFORE chunking into 100-pair re-key runs.
  const validatedAll = validateGlobalRekeyPairs(rekeyPairs);
  const rekeyArgs: string[] = [];
  for (let i = 0; i < validatedAll.length; i += MAX_PAIRS_PER_RUN) {
    const chunk = validateRekeyPairs(validatedAll.slice(i, i + MAX_PAIRS_PER_RUN));
    appendArrayElement(rekeyArgs, chunk.map(p => `${p.oldKey}=${p.newKey}`).join(','));
  }

  for (let i = 0; i < plan.groups.length; i += 1) {
    const g = plan.groups[i]!;
    const safeSurvivorSlug = sanitizeLogField(g.survivor.slug, 256);
    const safeSurvivorProvince = sanitizeLogField(g.survivor.provinceCode, 64);
    const safeSurvivorId = sanitizeLogField(g.survivor.id, 256);
    const safeDuplicates = g.duplicates
      .map(d => `${sanitizeLogField(d.slug, 256)} (${sanitizeLogField(d.provinceCode, 64)})`)
      .join(', ');
    logInfo(
      'place_merge.group',
      `keep ${safeSurvivorSlug} (${safeSurvivorProvince}); merge ${safeDuplicates}`,
      { survivor: safeSurvivorId }
    );
  }
  for (let i = 0; i < plan.skipped.length; i += 1) {
    const s = plan.skipped[i]!;
    const safeSlugs = s.slugs.map(slug => sanitizeLogField(slug, 256)).join(', ');
    const safeReason = sanitizeLogField(s.reason, 512);
    logWarn('place_merge.skipped', `${safeSlugs}: ${safeReason}`);
  }
  logInfo(
    'place_merge.plan',
    `${plan.groups.length} duplicate group(s), ${plan.pairs.length} master(s) to merge, ${plan.skipped.length} group(s) skipped, ${unkeyable.length} unkeyable, from ${rows.length} published place(s)`,
    {
      groups: plan.groups.length,
      pairs: plan.pairs.length,
      skipped: plan.skipped.length,
      unkeyable: unkeyable.length,
    }
  );
  return { ...plan, scanned: rows.length, rekeyArgs, unkeyable };
}

/* -------------------------------------------------------------------------- */
/* Env, Bounded Fetch & Supabase Client Resolution                             */
/* -------------------------------------------------------------------------- */

function readStrictEnvVar(env: Record<string, unknown>, key: string): string | undefined {
  const present = hasOwnStrict(env, key);
  if (present === OWN_PROP_THREW) {
    throw new Error(`Environment variable ${key} could not be inspected.`);
  }
  if (!present) {
    return undefined;
  }
  const value = readOwnPropStrict(env, key);
  if (value === OWN_PROP_WRITE_ONLY) {
    throw new Error(`Environment variable ${key} is a write-only accessor.`);
  }
  if (value === OWN_PROP_THREW) {
    throw new Error(`Environment variable ${key} getter threw.`);
  }
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new Error(`Environment variable ${key} must be a string.`);
  }
  return value;
}

function isAnonRoleJwt(rawKey: string): boolean {
  const parts = rawKey.split('.');
  if (parts.length !== 3) return false;
  const [header, payload, signature] = parts;
  if (!header || !payload || !signature) return false;
  if (!BASE64URL_SEGMENT_RE.test(header) || !BASE64URL_SEGMENT_RE.test(payload)) {
    return false;
  }
  let decoded: string;
  try {
    decoded = Buffer.from(payload, 'base64url').toString('utf8');
  } catch {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return false;
  }
  if (typeof parsed !== 'object' || parsed === null || safeIsArray(parsed)) {
    return false;
  }
  if (!Object.hasOwn(parsed, 'role')) {
    return false;
  }
  const role = (parsed as Record<string, unknown>).role;
  return typeof role === 'string' && role.trim().toLowerCase() === 'anon';
}

function validateRawSupabaseUrl(
  rawUrl: string | undefined,
  envName: string
): { url: string; host: string } {
  if (rawUrl === undefined || rawUrl === '') {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }
  if (rawUrl.length > MAX_SUPABASE_URL_LENGTH) {
    throw new Error(`${envName} exceeds maximum length (${MAX_SUPABASE_URL_LENGTH}).`);
  }
  if (/\p{Cc}/u.test(rawUrl)) {
    throw new Error(`${envName} contains control characters.`);
  }
  if (!isWellFormedUtf16(rawUrl)) {
    throw new Error(`${envName} contains a lone surrogate.`);
  }
  if (/\s/.test(rawUrl)) {
    throw new Error(`${envName} must not contain whitespace.`);
  }
  return resolveBackfillSupabaseTarget(rawUrl);
}

function validateSupabaseKey(rawKey: string | undefined, envName: string): string {
  if (rawKey === undefined || rawKey === '') {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }
  if (rawKey.length > MAX_SUPABASE_KEY_LENGTH) {
    throw new Error(`${envName} exceeds maximum length (${MAX_SUPABASE_KEY_LENGTH}).`);
  }
  if (/\p{Cc}/u.test(rawKey)) {
    throw new Error(`${envName} contains control characters.`);
  }
  if (!isWellFormedUtf16(rawKey)) {
    throw new Error(`${envName} contains a lone surrogate.`);
  }
  if (/\s/.test(rawKey)) {
    throw new Error(`${envName} must not contain whitespace.`);
  }
  if (!PRINTABLE_ASCII_RE.test(rawKey)) {
    throw new Error(`${envName} must contain only printable ASCII characters.`);
  }
  if (rawKey.toLowerCase().startsWith('sb_publishable_')) {
    throw new Error(`${envName} must be a secret key, not a publishable key.`);
  }
  if (isAnonRoleJwt(rawKey)) {
    throw new Error(`${envName} must be a secret/service_role key, not an anon JWT key.`);
  }
  return rawKey;
}

/**
 * Validates and resolves the Supabase target URL and secret key from an injectable env record.
 * Unlike a default parameter, explicitly passing `undefined` is rejected instead of silently
 * falling back to `process.env`. Only unset (`undefined`) or empty (`""`) primaries fall back;
 * whitespace-only primaries are rejected rather than shadowing or silently falling back.
 */
export function resolvePlanPlaceMergesEnv(
  ...args: [env?: Record<string, string | undefined>]
): PlanPlaceMergesEnvConfig {
  const hasExplicitEnv = args.length >= 1;
  const env = hasExplicitEnv ? args[0] : typeof process !== 'undefined' ? process.env : undefined;
  if (!isProcessEnvOrPlainRecord(env)) {
    throw new Error('Environment record must be a plain object.');
  }

  const primaryUrl = readStrictEnvVar(env, 'SUPABASE_URL');
  const urlEnvName =
    primaryUrl !== undefined && primaryUrl !== '' ? 'SUPABASE_URL' : 'NEXT_PUBLIC_SUPABASE_URL';
  const rawUrl =
    primaryUrl !== undefined && primaryUrl !== ''
      ? primaryUrl
      : readStrictEnvVar(env, 'NEXT_PUBLIC_SUPABASE_URL');

  const primaryKey = readStrictEnvVar(env, 'SUPABASE_SECRET_KEY');
  const keyEnvName =
    primaryKey !== undefined && primaryKey !== '' ? 'SUPABASE_SECRET_KEY' : 'SUPABASE_KEY';
  const rawKey =
    primaryKey !== undefined && primaryKey !== ''
      ? primaryKey
      : readStrictEnvVar(env, 'SUPABASE_KEY');

  const { url, host } = validateRawSupabaseUrl(rawUrl, urlEnvName);
  const key = validateSupabaseKey(rawKey, keyEnvName);
  return { url, host, key };
}

/**
 * Wraps `fetch` with a bounded per-request AbortController timeout whose timer is `.unref()`'d
 * so hung Supabase HTTP requests cannot stall the planner indefinitely or pin the event loop.
 */
export function createBoundedFetch(
  baseFetch: typeof fetch = globalThis.fetch,
  timeoutMs: number = DEFAULT_FETCH_TIMEOUT_MS
): typeof fetch {
  if (typeof baseFetch !== 'function') {
    throw new Error('createBoundedFetch requires a valid fetch function.');
  }
  if (
    typeof timeoutMs !== 'number' ||
    !Number.isInteger(timeoutMs) ||
    Object.is(timeoutMs, -0) ||
    timeoutMs < 1 ||
    timeoutMs > MAX_FETCH_TIMEOUT_MS
  ) {
    throw new Error(
      `createBoundedFetch timeoutMs must be an integer between 1 and ${MAX_FETCH_TIMEOUT_MS}.`
    );
  }

  return async function boundedFetch(
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1]
  ): Promise<Response> {
    if (init !== undefined && (typeof init !== 'object' || init === null || safeIsArray(init))) {
      throw new Error('boundedFetch init must be an object when provided.');
    }

    const controller = new AbortController();
    let callerSignal: AbortSignal | undefined;
    if (init !== undefined) {
      let rawSignal: unknown;
      try {
        rawSignal = init.signal;
      } catch {
        throw new Error('boundedFetch init.signal getter threw.');
      }
      if (rawSignal !== undefined && rawSignal !== null) {
        if (!safeIsAbortSignal(rawSignal)) {
          throw new Error('boundedFetch init.signal must be an AbortSignal.');
        }
        callerSignal = rawSignal;
      }
    }

    let onCallerAbort: (() => void) | undefined;
    if (callerSignal) {
      if (callerSignal.aborted) {
        controller.abort(callerSignal.reason);
      } else {
        onCallerAbort = () => {
          controller.abort(callerSignal.reason);
        };
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      }
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let onAbortDuringBody: (() => void) | undefined;
    const cancelActiveReader = (reason: unknown) => {
      if (activeReader) {
        const reader = activeReader;
        activeReader = null;
        try {
          void reader.cancel(reason).catch(() => {});
        } catch {
          // Ignore cancel errors on already-closed streams.
        }
      }
    };
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (callerSignal && onCallerAbort) {
        callerSignal.removeEventListener('abort', onCallerAbort);
        onCallerAbort = undefined;
      }
      if (onAbortDuringBody) {
        controller.signal.removeEventListener('abort', onAbortDuringBody);
        onAbortDuringBody = undefined;
      }
    };

    const nextInit: RequestInit =
      init !== undefined ? { ...init, signal: controller.signal } : { signal: controller.signal };

    return await new Promise<Response>((resolve, reject) => {
      let settled = false;
      const finish = (response: Response) => {
        if (settled) return;
        settled = true;
        activeReader = null;
        cleanup();
        resolve(response);
      };
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        cancelActiveReader(err);
        cleanup();
        reject(err);
      };

      timer = setTimeout(() => {
        const timeoutErr = new Error(`Supabase HTTP request timed out after ${timeoutMs}ms`);
        controller.abort(timeoutErr);
        fail(timeoutErr);
      }, timeoutMs);
      if (
        typeof timer === 'object' &&
        timer !== null &&
        typeof (timer as NodeJS.Timeout).unref === 'function'
      ) {
        (timer as NodeJS.Timeout).unref();
      }

      const consumeResponse = (response: Response) => {
        if (settled) {
          if (response && typeof response === 'object' && response.body) {
            try {
              void response.body.cancel().catch(() => {});
            } catch {
              // Ignore cleanup error after timeout/abort.
            }
          }
          return;
        }
        if (
          typeof response !== 'object' ||
          response === null ||
          response.body === null ||
          response.body === undefined ||
          typeof response.body.getReader !== 'function'
        ) {
          finish(response);
          return;
        }
        let reader: ReadableStreamDefaultReader<Uint8Array>;
        try {
          reader = response.body.getReader();
        } catch (err) {
          fail(err);
          return;
        }
        activeReader = reader;
        onAbortDuringBody = () => {
          const reason =
            controller.signal.reason instanceof Error
              ? controller.signal.reason
              : new Error('Supabase HTTP request aborted');
          fail(reason);
        };
        if (controller.signal.aborted) {
          onAbortDuringBody();
          return;
        }
        controller.signal.addEventListener('abort', onAbortDuringBody, { once: true });

        void (async () => {
          const chunks: Uint8Array[] = [];
          let totalBytes = 0;
          while (!settled) {
            const step = await reader.read();
            if (step.done) break;
            if (step.value instanceof Uint8Array) {
              totalBytes += step.value.byteLength;
              appendArrayElement(chunks, step.value);
            }
          }
          if (settled) return;
          const merged = new Uint8Array(totalBytes);
          let offset = 0;
          for (let i = 0; i < chunks.length; i += 1) {
            const chunk = chunks[i]!;
            merged.set(chunk, offset);
            offset += chunk.byteLength;
          }
          const status = typeof response.status === 'number' ? response.status : 200;
          const body = NULL_BODY_HTTP_STATUSES.has(status) ? null : merged;
          finish(
            new Response(body, {
              status,
              statusText: typeof response.statusText === 'string' ? response.statusText : '',
              headers: response.headers,
            })
          );
        })().catch(fail);
      };

      try {
        Promise.resolve(baseFetch(input, nextInit)).then(consumeResponse, fail);
      } catch (err) {
        fail(err);
      }
    });
  };
}

/**
 * Reads all Supabase configuration and secret redaction environment variables at most once
 * into a frozen null-prototype snapshot so both `createRateSupabaseClientFromEnv` and
 * `formatFatalErrorMessage` share a consistent, TOCTOU-free view of `env`.
 */
export function snapshotPlanPlaceMergesEnv(
  ...args: [env?: unknown]
): Readonly<Record<string, string | undefined>> {
  const hasExplicitEnv = args.length >= 1;
  const env = hasExplicitEnv ? args[0] : typeof process !== 'undefined' ? process.env : undefined;
  if (typeof env === 'object' && env !== null && PLAN_ENV_SNAPSHOTS.has(env)) {
    return env as Readonly<Record<string, string | undefined>>;
  }
  if (!isProcessEnvOrPlainRecord(env)) {
    throw new Error('Environment record must be a plain object.');
  }
  const snapshot = Object.create(null) as Record<string, string | undefined>;
  for (let i = 0; i < ENV_SNAPSHOT_KEYS.length; i += 1) {
    const key = ENV_SNAPSHOT_KEYS[i]!;
    const present = hasOwnStrict(env, key);
    if (present === OWN_PROP_THREW) {
      throw new Error(`Environment variable ${key} could not be inspected.`);
    }
    if (!present) {
      continue;
    }
    const value = readOwnPropStrict(env, key);
    if (value === OWN_PROP_WRITE_ONLY) {
      throw new Error(`Environment variable ${key} is a write-only accessor.`);
    }
    if (value === OWN_PROP_THREW) {
      throw new Error(`Environment variable ${key} getter threw.`);
    }
    if (value !== undefined) {
      defineOwnDataProp(snapshot, key, value, true);
    }
  }
  Object.freeze(snapshot);
  PLAN_ENV_SNAPSHOTS.add(snapshot);
  return snapshot;
}

function snapshotPlanPlaceMergesEnvBestEffort(
  env: unknown
): Readonly<Record<string, string | undefined>> {
  if (typeof env === 'object' && env !== null && PLAN_ENV_SNAPSHOTS.has(env)) {
    return env as Readonly<Record<string, string | undefined>>;
  }
  const snapshot = Object.create(null) as Record<string, string | undefined>;
  if (isProcessEnvOrPlainRecord(env)) {
    for (let i = 0; i < ENV_SNAPSHOT_KEYS.length; i += 1) {
      const key = ENV_SNAPSHOT_KEYS[i]!;
      const value = readOwnPropStrict(env, key);
      if (typeof value === 'string') {
        defineOwnDataProp(snapshot, key, value, true);
      }
    }
  }
  Object.freeze(snapshot);
  PLAN_ENV_SNAPSHOTS.add(snapshot);
  return snapshot;
}

export async function createRateSupabaseClientFromEnv(
  ...args: [
    env?: Record<string, string | undefined>,
    createClientFn?: SupabaseClientFactory,
    options?: CreateRateSupabaseClientOptions,
  ]
): Promise<RateSupabaseClient> {
  const envSnapshot =
    args.length >= 1 ? snapshotPlanPlaceMergesEnv(args[0]) : snapshotPlanPlaceMergesEnv();
  const { url, key } = resolvePlanPlaceMergesEnv(envSnapshot);
  const createClientFn = args[1];
  const options = args[2];

  if (createClientFn !== undefined && typeof createClientFn !== 'function') {
    throw new Error('createClientFn must be a function.');
  }

  let baseFetch: typeof fetch = globalThis.fetch;
  let timeoutMs: number = DEFAULT_FETCH_TIMEOUT_MS;
  if (options !== undefined) {
    if (!isPlainEnvelope(options)) {
      throw new Error('createRateSupabaseClientFromEnv options must be a plain object.');
    }
    const rawFetch = readOwnPropStrict(options, 'fetch');
    if (rawFetch === OWN_PROP_THREW || rawFetch === OWN_PROP_WRITE_ONLY) {
      throw new Error('Invalid createRateSupabaseClientFromEnv option: fetch');
    }
    if (rawFetch !== undefined) {
      if (typeof rawFetch !== 'function') {
        throw new Error('createRateSupabaseClientFromEnv options.fetch must be a function.');
      }
      baseFetch = rawFetch as typeof fetch;
    }
    const rawTimeout = readOwnPropStrict(options, 'timeoutMs');
    if (rawTimeout === OWN_PROP_THREW || rawTimeout === OWN_PROP_WRITE_ONLY) {
      throw new Error('Invalid createRateSupabaseClientFromEnv option: timeoutMs');
    }
    if (rawTimeout !== undefined) {
      timeoutMs = rawTimeout as number;
    }
  }

  const boundedFetch = createBoundedFetch(baseFetch, timeoutMs);
  const createClient = createClientFn ?? (await import('@supabase/supabase-js')).createClient;
  let client: unknown;
  try {
    client = createClient(url, key, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
      global: {
        fetch: boundedFetch,
      },
    });
  } catch (err) {
    throw new Error(
      `Failed to initialize Supabase client: ${formatFatalErrorMessage(err, envSnapshot)}`
    );
  }
  if (typeof client !== 'object' || client === null || safeIsArray(client)) {
    throw new Error('Supabase client factory returned an invalid client.');
  }
  if (!resolveMethod(client, 'schema')) {
    throw new Error('scopeSupabaseToRate requires a valid SupabaseClient with a .schema() method');
  }
  let scoped: RateSupabaseClient;
  try {
    scoped = scopeSupabaseToRate(client as Parameters<typeof scopeSupabaseToRate>[0]);
  } catch (err) {
    throw new Error(
      `Failed to scope Supabase client: ${formatFatalErrorMessage(err, envSnapshot)}`
    );
  }
  if (
    typeof scoped !== 'object' ||
    scoped === null ||
    safeIsArray(scoped) ||
    !resolveMethod(scoped, 'from')
  ) {
    throw new Error('Supabase client .schema("rate") returned an invalid client.');
  }
  return scoped;
}

/* -------------------------------------------------------------------------- */
/* CLI Entrypoint Guard                                                        */
/* -------------------------------------------------------------------------- */

function readEntryArgv1(argv: unknown): string | null {
  if (!safeIsArray(argv)) return null;
  const present = hasOwnStrict(argv, '1');
  if (present !== true) return null;
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(argv, 1);
  } catch {
    return null;
  }
  if (!desc || (('get' in desc || 'set' in desc) && typeof desc.get !== 'function')) {
    return null;
  }
  let value: unknown;
  try {
    value = (argv as Record<number, unknown>)[1];
  } catch {
    return null;
  }
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_PATH_LENGTH ||
    /\p{Cc}/u.test(value) ||
    !isWellFormedUtf16(value)
  ) {
    return null;
  }
  return value;
}

/**
 * Safely determines whether this module was executed directly as the CLI entrypoint.
 * Handles symlinked paths via `realpathSync` and fails closed (`false`) on invalid,
 * non-string, control-char, lone-surrogate, sparse, write-only, throwing, or broken `argv[1]`.
 */
export function isDirectExecution(...args: [argv?: unknown, moduleUrl?: unknown]): boolean {
  const argv =
    args.length >= 1 ? args[0] : typeof process !== 'undefined' ? process.argv : undefined;
  const moduleUrl = args.length >= 2 ? args[1] : import.meta.url;
  const entryArg = readEntryArgv1(argv);
  if (entryArg === null) return false;
  if (
    typeof moduleUrl !== 'string' ||
    !moduleUrl.startsWith('file://') ||
    moduleUrl.length > MAX_PATH_LENGTH ||
    /\p{Cc}/u.test(moduleUrl) ||
    !isWellFormedUtf16(moduleUrl)
  ) {
    return false;
  }
  try {
    const resolved = path.resolve(entryArg);
    if (pathToFileURL(resolved).href === moduleUrl) {
      return true;
    }
    const realEntry = fs.realpathSync(resolved);
    const realModule = fs.realpathSync(fileURLToPath(moduleUrl));
    return realEntry === realModule;
  } catch {
    return false;
  }
}

/**
 * Emits validated re-key CLI commands directly to stdout (bypassing logger's 8,000-character
 * truncation and `sk-` API-key redaction, which would otherwise silently chop or rewrite valid
 * model keys such as `place:sk-hotel-nha-trang:...`).
 */
export function emitRekeyCommands(
  rekeyArgs: readonly string[],
  writeStdout: (chunk: string) => void = chunk => {
    process.stdout.write(chunk);
  }
): void {
  if (typeof writeStdout !== 'function') {
    throw new Error('emitRekeyCommands requires a valid writeStdout function.');
  }
  const chunks = readDensePlainArray(rekeyArgs, 'rekeyArgs', MAX_PLAN_ITEMS);
  for (let i = 0; i < chunks.length; i += 1) {
    const pairs = chunks[i];
    if (typeof pairs !== 'string' || pairs.length === 0) {
      throw new Error(`rekeyArgs[${i}] must be a non-empty string.`);
    }
    const items = pairs.split(',');
    for (let j = 0; j < items.length; j += 1) {
      const parts = items[j]!.split('=');
      if (parts.length !== 2 || !isUsableModelKey(parts[0]) || !isUsableModelKey(parts[1])) {
        throw new Error(`rekeyArgs[${i}] contains an invalid re-key pair at position ${j}.`);
      }
    }
    writeStdout(
      `chunk ${i + 1}/${chunks.length}: pnpm exec tsx src/shopee/jobs/rekey-previous-slugs.ts --place-duplicates --pairs ${pairs}\n`
    );
  }
}

export function resolveDotenvPaths(moduleUrl: unknown = import.meta.url): readonly string[] {
  if (
    typeof moduleUrl !== 'string' ||
    !moduleUrl.startsWith('file://') ||
    moduleUrl.length > MAX_MODULE_URL_LENGTH ||
    /\p{Cc}/u.test(moduleUrl) ||
    !isWellFormedUtf16(moduleUrl)
  ) {
    return [];
  }
  try {
    let modulePath = fileURLToPath(moduleUrl);
    if (
      modulePath.length === 0 ||
      modulePath.length > MAX_PATH_LENGTH ||
      /\p{Cc}/u.test(modulePath) ||
      !isWellFormedUtf16(modulePath)
    ) {
      return [];
    }
    try {
      modulePath = fs.realpathSync(modulePath);
    } catch {
      // Keep resolved fileURLToPath when testing with non-existent virtual paths.
    }
    if (/\p{Cc}/u.test(modulePath) || !isWellFormedUtf16(modulePath)) {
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
  const envPaths = resolveDotenvPaths(moduleUrl);
  for (let i = 0; i < envPaths.length; i += 1) {
    try {
      configFn({ path: envPaths[i]!, quiet: true });
    } catch {
      // Ignore dotenv errors so already-populated process.env values can still be used.
    }
  }
}

if (isDirectExecution()) {
  let envSnapshot: Readonly<Record<string, string | undefined>> | undefined;
  void (async () => {
    loadDotenv();
    envSnapshot = snapshotPlanPlaceMergesEnv(
      typeof process !== 'undefined' ? process.env : undefined
    );
    const rawArgv = typeof process !== 'undefined' && safeIsArray(process.argv) ? process.argv : [];
    assertNoArgs(rawArgv.slice(2));
    const report = await planPlaceMergesWith(await createRateSupabaseClientFromEnv(envSnapshot));
    emitRekeyCommands(report.rekeyArgs);
  })().catch((err: unknown) => {
    try {
      const env =
        envSnapshot ??
        snapshotPlanPlaceMergesEnvBestEffort(
          typeof process !== 'undefined' ? process.env : undefined
        );
      defaultLogger.error(
        'place_merge.fatal',
        `Place merge plan failed: ${formatFatalErrorMessage(err, env)}`
      );
    } catch {
      // Never allow fatal error logging failure to trigger an unhandled rejection.
    }
    process.exitCode = 1;
  });
}
