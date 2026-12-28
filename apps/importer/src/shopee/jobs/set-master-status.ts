/**
 * Sets the status (and, for a place, the province) of named masters, behind guards (DOS/Rate#3027,
 * the reviewed step of DOS/Rate#2973 part B).
 *
 * Given `--slugs` and `--status draft|archived`, the job takes each master out of publication:
 * `master_products.status` and, with `--province <code>`, the
 * `place_details.province_code` of the same place. It writes nothing else and deletes nothing.
 * A master without an Item is skipped (the same trigger would create one). The master's Item is not written by the job: the database trigger `trg_master_products_sync_item`
 * derives `items.status` from every master that shares the Item, so an Item that another published
 * master still backs stays published. The dry run shows how many other published masters share
 * each Item, and the apply logs the Item status it finds after each master write.
 *
 * - Dry run is the default: one line per slug with the current master and Item status, the current
 *   province and the new values. A slug that does not exist, is not in the expected status
 *   (`--expect-status`, default `published`), or (with `--province`) has no `place_details` row is
 *   listed as skipped with the reason and never written.
 * - `--apply --expect <n>`: n is the number of masters the plan changes; the job stops before any
 *   write unless it matches. Every update repeats the expected-status condition, so a row that
 *   changed since the read stops the run instead of being overwritten.
 * - Before the first write the job writes a JSON snapshot (`<dir>/set-master-status-<timestamp>.json`,
 *   default dir `purge-backup`, `--snapshot-dir` overrides) with the current values and the values to
 *   restore, reads it back and compares it; when it cannot be written and verified nothing is changed.
 *
 * Usage (from apps/importer, with the target database's env loaded; service role key):
 *   pnpm exec tsx src/shopee/jobs/set-master-status.ts --slugs a,b --status draft [--province hcm]
 *   pnpm exec tsx src/shopee/jobs/set-master-status.ts --slugs a,b --status draft [--province hcm] --apply --expect <n>
 *       [--snapshot-dir <dir>]
 *
 * Unknown, repeated or `--flag=value` arguments fail.
 */
import { constants as fsConstants, realpathSync } from 'node:fs';
import { lstat, mkdir, open, realpath, unlink, writeFile, type readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('SetMasterStatusJob');
const MAX_SLUGS = 100;
const IN_CHUNK = 50;
const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CLI_ARG_LENGTH = 4096;
const MAX_PATH_LENGTH = 1024;
const MAX_SNAPSHOT_CREATED_AT_LENGTH = 128;
export const MAX_SNAPSHOT_FILE_BYTES = 16 * 1024 * 1024;
const MAX_SUPABASE_URL_LENGTH = 4096;
const MAX_SUPABASE_KEY_LENGTH = 4096;
const MAX_ENV_CREDENTIAL_LENGTH = 4096;
const MAX_MODULE_URL_LENGTH = 4096;
const MAX_REDACT_INPUT_LENGTH = 16_384;
const MAX_REDACT_SCAN_LENGTH = 256 * 1024;
const DEFAULT_SNAPSHOT_DIR = 'purge-backup';
const ENV_SECRET_KEYS = [
  'SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_URL',
  'SUPABASE_SECRET_KEY',
  'SUPABASE_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_PUBLISHABLE_KEY',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
] as const;
const MISSING_ENV_ERROR = 'Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.';
const MALFORMED_URL_ENV_ERROR = 'Missing or malformed SUPABASE_URL in environment.';
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const OWN_PROP_WRITE_ONLY = Symbol('OWN_PROP_WRITE_ONLY');
const MALFORMED_ENVELOPE = Symbol('MALFORMED_ENVELOPE');
const objectHasOwn = Object.hasOwn;

const SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,199}$/;
const STATUS_PATTERN = /^[a-z_]{3,20}$/;
const PROVINCE_PATTERN = /^[a-z][a-z0-9-]{1,39}$/;
const SNAPSHOT_FILE_PATTERN = /^set-master-status-[0-9T+-]+Z\.json$/;
const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const UNSAFE_OWN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const TARGET_STATUSES = ['draft', 'archived'] as const;
export type TargetStatus = (typeof TARGET_STATUSES)[number];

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

function safeIsValidDate(value: unknown): value is Date {
  try {
    return value instanceof Date && Number.isFinite(value.getTime());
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    Reflect.ownKeys(value);
    return !objectHasOwn(value, '__proto__');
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

function isPlainEnvelope(value: unknown): value is Record<string, unknown> {
  return isPlainRecord(value);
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

function isUnreadableProp(value: unknown): boolean {
  return value === OWN_PROP_THREW || value === OWN_PROP_WRITE_ONLY;
}

function ownProp(obj: unknown, key: string): unknown {
  const value = readOwnPropStrict(obj, key);
  return isUnreadableProp(value) ? undefined : value;
}

function readOwnString(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  if (typeof value !== 'string' || /\p{Cc}/u.test(value) || hasLoneSurrogate(value)) return null;
  return value;
}

function readOptionalOwnFunction<T extends (...args: never[]) => unknown>(
  obj: Record<string, unknown>,
  key: string,
  label: string
): T | undefined {
  const hasOwn = hasOwnStrict(obj, key);
  if (hasOwn === OWN_PROP_THREW) {
    throw new Error(`${label} could not be inspected.`);
  }
  if (!hasOwn) {
    return undefined;
  }
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(obj, key);
  } catch {
    throw new Error(`${label} could not be read.`);
  }
  if (!desc || !objectHasOwn(desc, 'value')) {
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
    if (UNSAFE_OWN_KEYS.has(key)) return null;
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
    while (cur && cur !== Object.prototype) {
      if (objectHasOwn(cur, methodName)) {
        const desc = Object.getOwnPropertyDescriptor(cur, methodName);
        if (desc && 'value' in desc && typeof desc.value === 'function') {
          return (desc.value as (...args: unknown[]) => unknown).bind(obj) as unknown as T;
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
  const fn = resolveObjectMethod<(...a: unknown[]) => unknown>(target, methodName);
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
  const thenFn = resolveObjectMethod<
    (onFulfilled: (v: unknown) => void, onRejected: (err: unknown) => void) => unknown
  >(value, 'then');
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
      if (input.startsWith('[REDACTED]', pos)) {
        pos += '[REDACTED]'.length;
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
 * normalized text in a single merged pass so URL-prefix candidates can never strip `://`
 * before URL userinfo is detected, and overlapping secrets never leak fragments.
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
  /(?:(\b(?:authorization|apikey|api_key|x-api-key|next_public_supabase_[a-z_]{0,64}key|supabase_[a-z_]{0,64}key|password)(?:\\?["'])?\s*[:=]\s*)(?:(?:bearer|basic)\s+)?|\b(Bearer|Basic)\s+)/gi;

const SECRET_HEADER_KEY_ANCHORED_RE =
  /^(?:(?:"(?:authorization|apikey|api_key|x-api-key|next_public_supabase_[a-z_]{0,64}key|supabase_[a-z_]{0,64}key|password)"|'(?:authorization|apikey|api_key|x-api-key|next_public_supabase_[a-z_]{0,64}key|supabase_[a-z_]{0,64}key|password)'|(?:authorization|apikey|api_key|x-api-key|next_public_supabase_[a-z_]{0,64}key|supabase_[a-z_]{0,64}key|password)(?:\\["']|["'])?)\s*[:=]|(?:bearer|basic)\s+)/i;

function startsWithSecretHeaderKey(input: string, index: number): boolean {
  if (index >= input.length) return false;
  return SECRET_HEADER_KEY_ANCHORED_RE.test(input.slice(index, index + 112));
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

/**
 * Single-pass O(n) redactor combining `key[:=]value` and `Bearer|Basic <token>` so whichever
 * construct starts first atomically consumes its entire quoted/escaped value (including
 * nested `\"...\"` JSON-escaped strings and trailing lone/multiple backslashes at EOF).
 */
function redactAuthAndKvSecrets(input: string): string {
  AUTH_OR_KV_PREFIX_RE.lastIndex = 0;
  let out = '';
  let emitPos = 0;
  let m: RegExpExecArray | null;

  while ((m = AUTH_OR_KV_PREFIX_RE.exec(input)) !== null) {
    const kvPrefix = m[1];
    const authScheme = m[2];
    const valStart = m.index + m[0].length;
    if (valStart >= input.length) {
      break;
    }
    if (startsWithSecretHeaderKey(input, valStart)) {
      // Empty/multiline credential header (e.g. "Authorization:\r\nX-Api-Key: secret"):
      // skip so the following header name is not swallowed and its secret is redacted next.
      continue;
    }

    const firstChar = input[valStart]!;
    let valEnd = valStart;

    if (firstChar === '"' || firstChar === "'") {
      // Standard quoted value with backslash escape support and EOF termination.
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
      // JSON-escaped quoted string (e.g. `\"secret\\\"tail\"` or truncated `\"secret\\\\`).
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
              // Even backslashes before quote: outer string closes at afterBs.
              pos = afterBs;
              break;
            }
            if (bs % 4 === 1) {
              // `\"`, `\\\\\"`, ... closes the inner JSON-escaped string.
              pos = afterBs + 1;
              break;
            }
            // `\\\"`, `\\\\\\\"`, ... is an escaped quote inside the inner string.
            pos = afterBs + 1;
          } else {
            pos = afterBs;
          }
        } else if (ch === quote) {
          // Unescaped outer quote terminates the enclosing string.
          break;
        } else {
          pos += 1;
        }
      }
      valEnd = pos;
    } else if (authScheme !== undefined) {
      let pos = valStart;
      while (pos < input.length && !isBearerUnquotedStopChar(input, pos)) {
        pos += 1;
      }
      valEnd = pos;
    } else {
      let pos = valStart;
      while (pos < input.length && !isKvUnquotedStopChar(input, pos)) {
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
            if (trimmed.length > maxCandidateLength) {
              maxCandidateLength = trimmed.length;
            }
            if (sanitizedRaw !== trimmed) {
              appendArrayElement(oversizedPrefixes, sanitizedRaw);
              if (sanitizedRaw.length > maxCandidateLength) {
                maxCandidateLength = sanitizedRaw.length;
              }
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

  const dropMargin = Math.max(MAX_ENV_CREDENTIAL_LENGTH, maxCandidateLength, 64);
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
    out = sliceUtf16WellFormed(mapped.text, cutAt).trimEnd();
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

function collectEnvSecrets(env?: unknown): Array<string | undefined> {
  const extraSecrets: Array<string | undefined> = [];
  if (isEnvRecord(env)) {
    for (let i = 0; i < ENV_SECRET_KEYS.length; i += 1) {
      const key = ENV_SECRET_KEYS[i]!;
      const value = ownProp(env, key);
      if (typeof value === 'string') {
        appendArrayElement(extraSecrets, value);
        if (key === 'SUPABASE_URL' || key === 'NEXT_PUBLIC_SUPABASE_URL') {
          const trimmed = value.trim();
          const withoutTrailingSlash = stripTrailingSlashes(trimmed);
          if (withoutTrailingSlash.length >= 6 && withoutTrailingSlash !== trimmed) {
            appendArrayElement(extraSecrets, withoutTrailingSlash);
          }
        }
      }
    }
  }
  return extraSecrets;
}

export function snapshotStatusEnv(
  env: unknown = typeof process !== 'undefined' ? process.env : undefined
): Readonly<Record<string, string | undefined>> {
  if (!isEnvRecord(env)) {
    throw new Error('CLI env must be a plain object.');
  }
  const snapshot = Object.create(null) as Record<string, string | undefined>;
  for (let i = 0; i < ENV_SECRET_KEYS.length; i += 1) {
    const key = ENV_SECRET_KEYS[i]!;
    const value = readOwnPropStrict(env, key);
    if (value === OWN_PROP_THREW) {
      throw new Error(`Environment variable "${key}" could not be read.`);
    }
    if (value === OWN_PROP_WRITE_ONLY) {
      throw new Error(`Environment variable "${key}" is a write-only accessor.`);
    }
    if (value !== undefined) {
      defineOwnDataProp(snapshot, key, value, true);
    }
  }
  return Object.freeze(snapshot);
}

function snapshotStatusEnvBestEffort(env: unknown): Readonly<Record<string, string | undefined>> {
  const snapshot = Object.create(null) as Record<string, string | undefined>;
  if (isEnvRecord(env)) {
    for (let i = 0; i < ENV_SECRET_KEYS.length; i += 1) {
      const key = ENV_SECRET_KEYS[i]!;
      const value = ownProp(env, key);
      if (typeof value === 'string') {
        defineOwnDataProp(snapshot, key, value, true);
      }
    }
  }
  return Object.freeze(snapshot);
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

export function formatErrorMessage(
  err: unknown,
  env: unknown = typeof process !== 'undefined' ? process.env : undefined
): string {
  return redactSecrets(err, collectEnvSecrets(env));
}

function sanitizeErrorText(value: unknown, maxUnits = 500): string {
  if (typeof value !== 'string') return '';
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const redacted = redactSecretPatterns(value, collectEnvSecrets(env));
  return sliceUtf16WellFormed(redacted, maxUnits).trimEnd();
}

function readSupabaseErrorMessage(rawError: unknown): string | null {
  if (rawError === undefined || rawError === null) return null;
  if (rawError === OWN_PROP_THREW) return 'PostgREST response error getter threw';
  if (rawError === OWN_PROP_WRITE_ONLY) return 'PostgREST response error is a write-only accessor';
  if (typeof rawError === 'string') {
    return sanitizeErrorText(rawError) || 'unknown error';
  }
  if (typeof rawError !== 'object' || safeIsArray(rawError)) {
    return 'unknown error';
  }
  const message = sanitizeErrorText(ownProp(rawError, 'message'));
  const rawCode = ownProp(rawError, 'code');
  const code =
    typeof rawCode === 'string'
      ? sanitizeErrorText(rawCode, 100)
      : typeof rawCode === 'number' && Number.isFinite(rawCode)
        ? String(Object.is(rawCode, -0) ? 0 : rawCode)
        : '';
  const details = sanitizeErrorText(ownProp(rawError, 'details'));
  const hint = sanitizeErrorText(ownProp(rawError, 'hint'));

  const parts: string[] = [];
  if (message) appendArrayElement(parts, message);
  if (code) appendArrayElement(parts, `code ${code}`);
  if (details) appendArrayElement(parts, `details: ${details}`);
  if (hint) appendArrayElement(parts, `hint: ${hint}`);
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
  if (rawStatus === OWN_PROP_THREW) {
    return { ok: false, problem: 'PostgREST response status getter threw' };
  }
  if (rawStatus === OWN_PROP_WRITE_ONLY) {
    return { ok: false, problem: 'PostgREST response status is a write-only accessor' };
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

type SupabaseArrayResponse =
  | { readonly rows: Record<string, unknown>[]; readonly errorMessage: null }
  | { readonly rows: null; readonly errorMessage: string };

function readSupabaseResponse(raw: unknown): SupabaseArrayResponse {
  if (!isPlainEnvelope(raw)) {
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
  const errorMessage = readSupabaseErrorMessage(rawError);
  if (errorMessage !== null) {
    return { rows: null, errorMessage };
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
  if (rawData === OWN_PROP_THREW) {
    return {
      rows: null,
      errorMessage: 'PostgREST response data getter threw',
    };
  }
  if (rawData === OWN_PROP_WRITE_ONLY) {
    return {
      rows: null,
      errorMessage: 'PostgREST response data is a write-only accessor',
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

  if (!safeIsArray(rawData)) {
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
  if (rawLength > MAX_DENSE_ARRAY_ITEMS) {
    return {
      rows: null,
      errorMessage: `PostgREST returned array data exceeding maximum length (${MAX_DENSE_ARRAY_ITEMS})`,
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
    appendArrayElement(rows, safeRow);
  }

  return { rows, errorMessage: null };
}

/* -------------------------------------------------------------------------- */
/* Arguments                                                                   */
/* -------------------------------------------------------------------------- */

export interface SetStatusArgs {
  readonly slugs: readonly string[];
  readonly status: TargetStatus;
  readonly province?: string;
  /** The status every named master must have now; any other is skipped. */
  readonly expectStatus: string;
  readonly apply: boolean;
  readonly expect?: number;
  readonly snapshotDir?: string;
}

function validateSnapshotDir(rawDir: unknown, label = '--snapshot-dir'): string {
  if (typeof rawDir !== 'string') {
    throw new Error(`${label} must be a non-empty path`);
  }
  if (rawDir.trim() === '') {
    throw new Error(`${label} is empty`);
  }
  if (rawDir.length > MAX_PATH_LENGTH || /\p{Cc}/u.test(rawDir) || hasLoneSurrogate(rawDir)) {
    throw new Error(`${label} contains invalid characters or exceeds length bounds`);
  }
  if (rawDir === '..' || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(rawDir)) {
    throw new Error(`${label} must not contain path traversal segments (..)`);
  }
  return rawDir;
}

function readDenseStringArrayStrict(raw: unknown, label: string, maxItems: number): string[] {
  if (!safeIsArray(raw)) {
    throw new Error(`${label} must be an array`);
  }
  let rawLength: unknown;
  try {
    rawLength = raw.length;
  } catch {
    throw new Error(`${label} length could not be read`);
  }
  if (
    typeof rawLength !== 'number' ||
    Object.is(rawLength, -0) ||
    !Number.isSafeInteger(rawLength) ||
    rawLength < 0 ||
    rawLength > maxItems
  ) {
    throw new Error(`${label} exceeds allowed length bounds`);
  }
  const out: string[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    const indexKey = String(i);
    const hasIndex = hasOwnStrict(raw, indexKey);
    if (hasIndex === OWN_PROP_THREW) {
      throw new Error(`${label}[${i}] could not be read`);
    }
    if (!hasIndex) {
      throw new Error(`${label} must not contain sparse holes`);
    }
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(raw, indexKey);
    } catch {
      throw new Error(`${label}[${i}] could not be read`);
    }
    if (
      !desc ||
      ((objectHasOwn(desc, 'get') || objectHasOwn(desc, 'set')) && typeof desc.get !== 'function')
    ) {
      throw new Error(`${label}[${i}] could not be read`);
    }
    let item: unknown;
    try {
      item = raw[i];
    } catch {
      throw new Error(`${label}[${i}] could not be read`);
    }
    if (typeof item !== 'string') {
      throw new Error(`${label}[${i}] must be a string`);
    }
    appendArrayElement(out, item);
  }
  return out;
}

function validateSetStatusArgs(rawArgs: unknown, callerName: string): SetStatusArgs {
  if (!isPlainRecord(rawArgs)) {
    throw new Error(`${callerName} requires a plain args object`);
  }

  const rawApply = readOwnPropStrict(rawArgs, 'apply');
  if (isUnreadableProp(rawApply) || typeof rawApply !== 'boolean') {
    throw new Error(`${callerName} requires args.apply`);
  }
  const apply = rawApply;

  const rawSlugs = readOwnPropStrict(rawArgs, 'slugs');
  if (isUnreadableProp(rawSlugs)) {
    throw new Error(`${callerName} requires args.slugs`);
  }
  const slugItems = readDenseStringArrayStrict(rawSlugs, `${callerName} args.slugs`, MAX_SLUGS);
  if (slugItems.length === 0) {
    throw new Error(`${callerName} args.slugs takes 1 to ${MAX_SLUGS} slugs`);
  }
  const seenSlugs = new Set<string>();
  const slugs: string[] = [];
  for (let i = 0; i < slugItems.length; i += 1) {
    const slug = slugItems[i]!;
    if (/\p{Cc}/u.test(slug) || hasLoneSurrogate(slug) || !SLUG_PATTERN.test(slug)) {
      throw new Error(`${callerName} args.slugs has an invalid slug ${JSON.stringify(slug)}`);
    }
    if (seenSlugs.has(slug)) {
      throw new Error(`${callerName} args.slugs has a repeated slug`);
    }
    seenSlugs.add(slug);
    appendArrayElement(slugs, slug);
  }

  const rawStatus = readOwnPropStrict(rawArgs, 'status');
  if (
    isUnreadableProp(rawStatus) ||
    typeof rawStatus !== 'string' ||
    !(TARGET_STATUSES as readonly string[]).includes(rawStatus)
  ) {
    throw new Error(`${callerName} args.status must be one of ${TARGET_STATUSES.join(', ')}`);
  }
  const status = rawStatus as TargetStatus;

  const rawExpectStatus = readOwnPropStrict(rawArgs, 'expectStatus');
  if (
    isUnreadableProp(rawExpectStatus) ||
    typeof rawExpectStatus !== 'string' ||
    /\p{Cc}/u.test(rawExpectStatus) ||
    hasLoneSurrogate(rawExpectStatus) ||
    !STATUS_PATTERN.test(rawExpectStatus)
  ) {
    throw new Error(`${callerName} args.expectStatus is not a valid status`);
  }
  if (rawExpectStatus === status) {
    throw new Error(`${callerName} args.expectStatus equals args.status: nothing to change`);
  }
  const expectStatus = rawExpectStatus;

  const rawProvince = readOwnPropStrict(rawArgs, 'province');
  if (isUnreadableProp(rawProvince)) {
    throw new Error(`${callerName} args.province could not be read`);
  }
  let province: string | undefined;
  if (rawProvince !== undefined) {
    if (
      typeof rawProvince !== 'string' ||
      /\p{Cc}/u.test(rawProvince) ||
      hasLoneSurrogate(rawProvince) ||
      !PROVINCE_PATTERN.test(rawProvince)
    ) {
      throw new Error(`${callerName} args.province is not a valid province code`);
    }
    if (rawProvince === 'vn') {
      throw new Error(
        `${callerName} args.province vn is the unresolved placeholder, not a province to set`
      );
    }
    province = rawProvince;
  }

  const rawExpect = readOwnPropStrict(rawArgs, 'expect');
  if (isUnreadableProp(rawExpect)) {
    throw new Error(`${callerName} args.expect could not be read`);
  }
  let expect: number | undefined;
  if (rawExpect !== undefined) {
    if (
      typeof rawExpect !== 'number' ||
      Object.is(rawExpect, -0) ||
      !Number.isSafeInteger(rawExpect) ||
      rawExpect < 0
    ) {
      throw new Error(`${callerName} args.expect must be a non-negative safe integer`);
    }
    expect = rawExpect;
  }
  if (apply && expect === undefined) {
    throw new Error(`${callerName} requires args.expect when args.apply is true`);
  }

  const rawSnapshotDir = readOwnPropStrict(rawArgs, 'snapshotDir');
  if (isUnreadableProp(rawSnapshotDir)) {
    throw new Error(`${callerName} args.snapshotDir could not be read`);
  }
  let snapshotDir: string | undefined;
  if (rawSnapshotDir !== undefined) {
    if (!apply) {
      throw new Error(`${callerName} args.snapshotDir only goes with args.apply`);
    }
    snapshotDir = validateSnapshotDir(rawSnapshotDir, 'args.snapshotDir');
  }

  return {
    slugs,
    status,
    ...(province !== undefined ? { province } : {}),
    expectStatus,
    apply,
    ...(expect !== undefined ? { expect } : {}),
    ...(snapshotDir !== undefined ? { snapshotDir } : {}),
  };
}

export function parseSetStatusArgs(argv: readonly string[]): SetStatusArgs {
  if (!safeIsArray(argv)) throw new Error('CLI arguments must be an array.');
  let rawLength = 0;
  try {
    rawLength = argv.length;
  } catch {
    throw new Error('CLI arguments length could not be read.');
  }
  if (
    typeof rawLength !== 'number' ||
    Object.is(rawLength, -0) ||
    !Number.isInteger(rawLength) ||
    rawLength < 0 ||
    rawLength > 64
  ) {
    throw new Error('CLI arguments exceed allowed length bounds.');
  }
  const args: string[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    const indexKey = String(i);
    const hasIndex = hasOwnStrict(argv, indexKey);
    if (hasIndex === OWN_PROP_THREW) {
      throw new Error('CLI argument could not be read.');
    }
    if (!hasIndex) {
      throw new Error('CLI arguments must not contain sparse holes.');
    }
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(argv, indexKey);
    } catch {
      throw new Error('CLI argument could not be read.');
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
    if (typeof item !== 'string') throw new Error('CLI argument must be a string.');
    if (item.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(item) || hasLoneSurrogate(item)) {
      throw new Error('CLI argument contains invalid characters or exceeds length bounds.');
    }
    appendArrayElement(args, item);
  }

  let apply = false;
  let slugsRaw: string | undefined;
  let statusRaw: string | undefined;
  let provinceRaw: string | undefined;
  let expectStatusRaw: string | undefined;
  let expectRaw: string | undefined;
  let snapshotDir: string | undefined;
  const takeValue = (flag: string, i: number): string => {
    const next = args[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`${flag} needs a value`);
    return next;
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--apply') {
      if (apply) throw new Error('--apply is repeated');
      apply = true;
    } else if (arg === '--slugs') {
      if (slugsRaw !== undefined) throw new Error('--slugs is repeated');
      slugsRaw = takeValue(arg, i);
      i += 1;
    } else if (arg === '--status') {
      if (statusRaw !== undefined) throw new Error('--status is repeated');
      statusRaw = takeValue(arg, i);
      i += 1;
    } else if (arg === '--province') {
      if (provinceRaw !== undefined) throw new Error('--province is repeated');
      provinceRaw = takeValue(arg, i);
      i += 1;
    } else if (arg === '--expect-status') {
      if (expectStatusRaw !== undefined) throw new Error('--expect-status is repeated');
      expectStatusRaw = takeValue(arg, i);
      i += 1;
    } else if (arg === '--expect') {
      if (expectRaw !== undefined) throw new Error('--expect is repeated');
      expectRaw = takeValue(arg, i);
      i += 1;
    } else if (arg === '--snapshot-dir') {
      if (snapshotDir !== undefined) throw new Error('--snapshot-dir is repeated');
      snapshotDir = takeValue(arg, i);
      i += 1;
    } else {
      throw new Error(`Unknown argument ${JSON.stringify(arg)}`);
    }
  }

  if (slugsRaw === undefined) throw new Error('--slugs is required');
  const rawSlugParts = slugsRaw.split(',');
  if (rawSlugParts.length === 0 || rawSlugParts.length > MAX_SLUGS) {
    throw new Error(`--slugs takes 1 to ${MAX_SLUGS} slugs`);
  }
  const slugs: string[] = [];
  const seenSlugs = new Set<string>();
  for (let i = 0; i < rawSlugParts.length; i += 1) {
    const slug = rawSlugParts[i]!.trim();
    if (!SLUG_PATTERN.test(slug)) {
      throw new Error(`--slugs has an invalid slug ${JSON.stringify(slug)}`);
    }
    if (seenSlugs.has(slug)) {
      throw new Error('--slugs has a repeated slug');
    }
    seenSlugs.add(slug);
    appendArrayElement(slugs, slug);
  }

  if (statusRaw === undefined) throw new Error('--status is required');
  if (!(TARGET_STATUSES as readonly string[]).includes(statusRaw)) {
    throw new Error(
      `--status must be one of ${TARGET_STATUSES.join(', ')}, got ${JSON.stringify(statusRaw)}`
    );
  }
  const status = statusRaw as TargetStatus;

  const expectStatus = expectStatusRaw ?? 'published';
  if (!STATUS_PATTERN.test(expectStatus)) {
    throw new Error(`--expect-status is not a status: ${JSON.stringify(expectStatus)}`);
  }
  if (expectStatus === status)
    throw new Error('--expect-status equals --status: nothing to change');

  if (provinceRaw !== undefined && !PROVINCE_PATTERN.test(provinceRaw)) {
    throw new Error(`--province is not a province code: ${JSON.stringify(provinceRaw)}`);
  }
  if (provinceRaw === 'vn') {
    throw new Error('--province vn is the unresolved placeholder, not a province to set');
  }

  let expect: number | undefined;
  if (expectRaw !== undefined) {
    if (!/^\d+$/.test(expectRaw)) {
      throw new Error(`--expect must be a whole number, got ${JSON.stringify(expectRaw)}`);
    }
    const parsed = Number(expectRaw);
    if (!Number.isSafeInteger(parsed)) {
      throw new Error(`--expect must be a safe whole number, got ${JSON.stringify(expectRaw)}`);
    }
    expect = parsed;
  }
  if (apply && expect === undefined) throw new Error('--apply needs --expect');
  if (snapshotDir !== undefined && !apply) throw new Error('--snapshot-dir only goes with --apply');
  if (snapshotDir !== undefined) {
    snapshotDir = validateSnapshotDir(snapshotDir, '--snapshot-dir');
  }

  return {
    slugs,
    status,
    ...(provinceRaw !== undefined ? { province: provinceRaw } : {}),
    expectStatus,
    apply,
    ...(expect !== undefined ? { expect } : {}),
    ...(snapshotDir !== undefined ? { snapshotDir } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Plan                                                                        */
/* -------------------------------------------------------------------------- */

export interface StatusPlanRow {
  readonly slug: string;
  readonly masterId: string;
  readonly itemId: string | null;
  readonly masterStatus: string;
  /** The Item's status; null when the master has no Item row. */
  readonly itemStatus: string | null;
  /** Other masters (not in this plan) that share the Item and are published; they keep it published. */
  readonly itemOtherPublished: number;
  /** Current `place_details.province_code`; null when the master has no place_details row. */
  readonly provinceCode: string | null;
  readonly newStatus: TargetStatus;
  /** The province to write; null when none is requested or it is already that value. */
  readonly newProvince: string | null;
}

export interface StatusSkip {
  readonly slug: string;
  readonly reason: string;
}

export interface StatusPlan {
  readonly rows: StatusPlanRow[];
  readonly skipped: StatusSkip[];
}

async function readChunked(
  supabase: unknown,
  label: string,
  table: string,
  select: string,
  column: string,
  values: readonly string[]
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < values.length; i += IN_CHUNK) {
    const chunk: string[] = [];
    const end = Math.min(i + IN_CHUNK, values.length);
    for (let j = i; j < end; j += 1) {
      appendArrayElement(chunk, values[j]!);
    }
    const q1 = callClientMethod(supabase, 'from', table);
    const q2 = callClientMethod(q1, 'select', select);
    const q3 = callClientMethod(q2, 'in', column, chunk);
    const { raw } = await awaitQueryResult(q3);
    const { rows, errorMessage } = readSupabaseResponse(raw);
    if (errorMessage !== null) throw new Error(`Failed to read ${label}: ${errorMessage}`);
    for (let j = 0; j < rows.length; j += 1) {
      appendArrayElement(out, rows[j]!);
    }
  }
  return out;
}

/** Reads the named masters, their Items and (with a province) their place rows. Reads only. */
export async function planStatusChanges(
  supabase: RateSupabaseClient,
  args: SetStatusArgs
): Promise<StatusPlan> {
  const validArgs = validateSetStatusArgs(args, 'planStatusChanges');

  // A typo would be written to every place in the run: only a code some place already uses is
  // accepted, and the plan lists the current province of each place next to it.
  if (validArgs.province !== undefined) {
    const known = await readChunked(
      supabase,
      'place_details (province check)',
      'place_details',
      'master_id, province_code',
      'province_code',
      [validArgs.province]
    );
    if (known.length === 0) {
      throw new Error(
        `--province ${validArgs.province} is not used by any place_details row: check the code (nothing written)`
      );
    }
  }

  const masters = await readChunked(
    supabase,
    'master_products',
    'master_products',
    'id, slug, status, item_id',
    'slug',
    validArgs.slugs
  );
  const bySlug = new Map<string, Record<string, unknown>[]>();
  const seenItemIds = new Set<string>();
  const itemIds: string[] = [];
  const masterIds: string[] = [];
  for (let i = 0; i < masters.length; i += 1) {
    const m = masters[i]!;
    const slug = readOwnString(m, 'slug');
    if (slug !== null) {
      let list = bySlug.get(slug);
      if (!list) {
        list = [];
        bySlug.set(slug, list);
      }
      appendArrayElement(list, m);
    }
    const itemId = readOwnString(m, 'item_id');
    if (itemId !== null && itemId !== '' && !seenItemIds.has(itemId)) {
      seenItemIds.add(itemId);
      appendArrayElement(itemIds, itemId);
    }
    const masterId = readOwnString(m, 'id');
    if (masterId !== null && masterId !== '') {
      appendArrayElement(masterIds, masterId);
    }
  }

  const itemStatus = new Map<string, string>();
  if (itemIds.length > 0) {
    const items = await readChunked(supabase, 'items', 'items', 'id, status', 'id', itemIds);
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i]!;
      const id = readOwnString(it, 'id');
      const status = readOwnString(it, 'status');
      if (id !== null && status !== null) itemStatus.set(id, status);
    }
  }

  // Published masters per Item: the Item follows all of them (DB trigger).
  const publishedByItem = new Map<string, string[]>();
  if (itemIds.length > 0) {
    const siblings = await readChunked(
      supabase,
      'master_products (items shared)',
      'master_products',
      'id, item_id, status',
      'item_id',
      itemIds
    );
    for (let i = 0; i < siblings.length; i += 1) {
      const sib = siblings[i]!;
      const id = readOwnString(sib, 'id');
      const itemId = readOwnString(sib, 'item_id');
      if (id === null || itemId === null) continue;
      if (readOwnString(sib, 'status') === 'published') {
        let pubList = publishedByItem.get(itemId);
        if (!pubList) {
          pubList = [];
          publishedByItem.set(itemId, pubList);
        }
        appendArrayElement(pubList, id);
      }
    }
  }

  const province = new Map<string, string>();
  if (masterIds.length > 0) {
    const details = await readChunked(
      supabase,
      'place_details',
      'place_details',
      'master_id, province_code',
      'master_id',
      masterIds
    );
    for (let i = 0; i < details.length; i += 1) {
      const d = details[i]!;
      const id = readOwnString(d, 'master_id');
      const code = readOwnString(d, 'province_code');
      if (id !== null && code !== null) province.set(id, code);
    }
  }

  const rows: StatusPlanRow[] = [];
  const skipped: StatusSkip[] = [];
  const changing = new Set<string>();
  for (let i = 0; i < validArgs.slugs.length; i += 1) {
    const slug = validArgs.slugs[i]!;
    const found = bySlug.get(slug) ?? [];
    if (found.length === 0) {
      appendArrayElement(skipped, { slug, reason: 'no master with this slug' });
      continue;
    }
    if (found.length > 1) {
      appendArrayElement(skipped, { slug, reason: `${found.length} masters share this slug` });
      continue;
    }
    const m = found[0]!;
    const masterId = readOwnString(m, 'id');
    const masterStatus = readOwnString(m, 'status');
    if (masterId === null || masterId === '' || masterStatus === null) {
      appendArrayElement(skipped, { slug, reason: 'the master row is unreadable' });
      continue;
    }
    if (masterStatus !== validArgs.expectStatus) {
      appendArrayElement(skipped, {
        slug,
        reason: `status is ${masterStatus}, expected ${validArgs.expectStatus}`,
      });
      continue;
    }
    const rawItemId = readOwnString(m, 'item_id');
    if (rawItemId === null || rawItemId === '') {
      // The status trigger would insert a new Item for a master without one.
      appendArrayElement(skipped, {
        slug,
        reason: 'no Item (item_id is null): the status trigger would create one',
      });
      continue;
    }
    const provinceCode = province.get(masterId) ?? null;
    let newProvince: string | null = null;
    if (validArgs.province !== undefined) {
      if (provinceCode === null) {
        appendArrayElement(skipped, {
          slug,
          reason: 'no place_details row, so no province to set',
        });
        continue;
      }
      newProvince = provinceCode === validArgs.province ? null : validArgs.province;
    }
    changing.add(masterId);
    appendArrayElement(rows, {
      slug,
      masterId,
      itemId: rawItemId,
      masterStatus,
      itemStatus: itemStatus.get(rawItemId) ?? null,
      itemOtherPublished: 0,
      provinceCode,
      newStatus: validArgs.status,
      newProvince,
    });
  }
  // Published masters on the same Item that this run does not change keep the Item published.
  const finalRows: StatusPlanRow[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]!;
    let otherPublished = 0;
    if (r.itemId !== null) {
      const pubIds = publishedByItem.get(r.itemId) ?? [];
      for (let j = 0; j < pubIds.length; j += 1) {
        if (!changing.has(pubIds[j]!)) {
          otherPublished += 1;
        }
      }
    }
    appendArrayElement(finalRows, {
      ...r,
      itemOtherPublished: otherPublished,
    });
  }
  return {
    rows: finalRows,
    skipped,
  };
}

/* -------------------------------------------------------------------------- */
/* Snapshot                                                                    */
/* -------------------------------------------------------------------------- */

export interface StatusSnapshotRow {
  readonly slug: string;
  readonly masterId: string;
  readonly itemId: string | null;
  readonly masterStatus: string;
  readonly itemStatus: string | null;
  readonly provinceCode: string | null;
  /** What a rollback writes back: the master status and province before this run. The Item is
   *  not written by the job (the DB trigger moves it), so it has no restore value. */
  readonly restore: {
    readonly masterStatus: string;
    readonly provinceCode: string | null;
  };
}

export interface StatusSnapshot {
  readonly job: 'set-master-status';
  readonly createdAt: string;
  readonly newStatus: TargetStatus;
  readonly newProvince: string | null;
  readonly expectStatus: string;
  readonly rows: readonly StatusSnapshotRow[];
}

export type SnapshotWriter = (snapshot: StatusSnapshot) => Promise<string>;

export function buildStatusSnapshot(
  plan: StatusPlan,
  args: SetStatusArgs,
  now: Date = new Date()
): StatusSnapshot {
  if (!safeIsValidDate(now)) {
    throw new Error('Snapshot timestamp must be a valid Date');
  }
  const validArgs = validateSetStatusArgs(args, 'buildStatusSnapshot');
  if (!isPlainRecord(plan) || !safeIsArray(readOwnPropStrict(plan, 'rows'))) {
    throw new Error('buildStatusSnapshot requires a valid status plan');
  }
  const rows: StatusSnapshotRow[] = [];
  for (let i = 0; i < plan.rows.length; i += 1) {
    const r = plan.rows[i]!;
    appendArrayElement(rows, {
      slug: r.slug,
      masterId: r.masterId,
      itemId: r.itemId,
      masterStatus: r.masterStatus,
      itemStatus: r.itemStatus,
      provinceCode: r.provinceCode,
      restore: {
        masterStatus: r.masterStatus,
        provinceCode: r.provinceCode,
      },
    });
  }
  return {
    job: 'set-master-status',
    createdAt: now.toISOString(),
    newStatus: validArgs.status,
    newProvince: validArgs.province ?? null,
    expectStatus: validArgs.expectStatus,
    rows,
  };
}

export function snapshotFileName(now: Date): string {
  if (!safeIsValidDate(now)) {
    throw new Error('Snapshot timestamp must be a valid Date');
  }
  const fileName = `set-master-status-${now.toISOString().replace(/[:.]/g, '-')}.json`;
  if (
    !SNAPSHOT_FILE_PATTERN.test(fileName) ||
    path.basename(fileName) !== fileName ||
    /[\\/]/.test(fileName) ||
    fileName.includes('..') ||
    /\p{Cc}/u.test(fileName) ||
    hasLoneSurrogate(fileName)
  ) {
    throw new Error('Snapshot timestamp produces an invalid filename');
  }
  return fileName;
}

export interface FileSnapshotWriterDeps {
  readonly mkdirFn?: typeof mkdir;
  readonly writeFileFn?: typeof writeFile;
  readonly writeOpenFn?: typeof open;
  readonly openFn?: typeof open;
  readonly readFileFn?: typeof readFile;
  readonly unlinkFn?: typeof unlink;
  readonly lstatFn?: typeof lstat;
  readonly realpathFn?: typeof realpath;
}

class UnsafeSnapshotFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeSnapshotFileError';
  }
}

interface CreatedFileIdentity {
  readonly dev: number | bigint;
  readonly ino: number | bigint;
}

function readFileIdentity(st: unknown): CreatedFileIdentity | null {
  if (typeof st !== 'object' || st === null) return null;
  const dev = readOwnPropStrict(st, 'dev');
  const ino = readOwnPropStrict(st, 'ino');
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

function hasSingleLink(st: unknown): boolean {
  if (typeof st !== 'object' || st === null) return false;
  const nlink = readOwnPropStrict(st, 'nlink');
  if (typeof nlink === 'bigint') {
    return nlink >= 0n && nlink <= 1n;
  }
  if (typeof nlink === 'number') {
    return Number.isSafeInteger(nlink) && nlink >= 0 && nlink <= 1 && !Object.is(nlink, -0);
  }
  return false;
}

function validateSnapshotCreatedAt(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('Snapshot createdAt must be a valid ISO timestamp string');
  }
  if (
    value.trim() === '' ||
    value !== value.trim() ||
    value.length > MAX_SNAPSHOT_CREATED_AT_LENGTH ||
    /[\p{Cc}\p{Cf}]/u.test(value) ||
    hasLoneSurrogate(value)
  ) {
    throw new Error('Snapshot createdAt must be a valid ISO timestamp string');
  }
  if (/[\\/]/.test(value) || value.includes('..') || !ISO_TIMESTAMP_PATTERN.test(value)) {
    throw new Error('Snapshot createdAt must be a valid ISO timestamp');
  }
  if (!Number.isFinite(Date.parse(value))) {
    throw new Error('Snapshot createdAt is not a parseable timestamp');
  }
  return value;
}

function isErrnoCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && ownProp(err, 'code') === code;
}

async function cleanupSnapshotFile(
  filePath: string,
  expectedRealDir: string,
  lstatFn: typeof lstat,
  realpathFn: typeof realpath,
  unlinkFn: typeof unlink,
  expectedIdentity: CreatedFileIdentity | null
): Promise<void> {
  const safePathLabel = formatErrorMessage(filePath);
  if (expectedIdentity === null) {
    logger.warn(
      'status.snapshot_cleanup',
      `Skipped cleanup of ${safePathLabel}: created file identity (dev/ino) could not be verified`
    );
    return;
  }
  try {
    const realParent = await realpathFn(path.dirname(filePath));
    if (realParent !== expectedRealDir) {
      logger.warn(
        'status.snapshot_cleanup',
        `Skipped cleanup of ${safePathLabel}: snapshot directory changed`
      );
      return;
    }
    const cleanupStat = await lstatFn(filePath);
    if (cleanupStat.isSymbolicLink() || !cleanupStat.isFile()) {
      logger.warn(
        'status.snapshot_cleanup',
        `Skipped cleanup of ${safePathLabel}: path is no longer a regular file`
      );
      return;
    }
    if (!hasSingleLink(cleanupStat)) {
      logger.warn(
        'status.snapshot_cleanup',
        `Skipped cleanup of ${safePathLabel}: file link count exceeds 1`
      );
      return;
    }
    const currentIdentity = readFileIdentity(cleanupStat);
    if (currentIdentity === null || !sameFileIdentity(expectedIdentity, currentIdentity)) {
      logger.warn(
        'status.snapshot_cleanup',
        `Skipped cleanup of ${safePathLabel}: file identity (dev/ino) no longer matches created file`
      );
      return;
    }
    await unlinkFn(filePath);
  } catch (cleanupErr) {
    if (!isErrnoCode(cleanupErr, 'ENOENT')) {
      logger.warn(
        'status.snapshot_cleanup',
        `Failed to clean up corrupted snapshot ${safePathLabel}: ${formatErrorMessage(cleanupErr)}`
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
      throw new UnsafeSnapshotFileError(`${label} must not be a symbolic link: ${resolvedPath}`);
    }
    if (isErrnoCode(err, 'EISDIR')) {
      throw new UnsafeSnapshotFileError(`${label} is not a regular file: ${resolvedPath}`);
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
      throw new UnsafeSnapshotFileError(`${label} must not be a symbolic link: ${resolvedPath}`);
    }
    if (!st.isFile()) {
      throw new UnsafeSnapshotFileError(`${label} is not a regular file: ${resolvedPath}`);
    }
    createdIdentity = readFileIdentity(st);
    const buf = Buffer.from(text, 'utf8');
    let offset = 0;
    while (offset < buf.length) {
      const writeResult = await handle.write(buf, offset, buf.length - offset, null);
      const bytesWritten =
        typeof writeResult === 'object' && writeResult !== null
          ? readOwnPropStrict(writeResult, 'bytesWritten')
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
          'status.snapshot_close',
          `Failed to close snapshot handle for ${formatErrorMessage(resolvedPath)}: ${formatErrorMessage(closeErr)}`
        );
      } else {
        hasPendingCloseErr = true;
        pendingCloseErr = closeErr;
      }
    }
  }
  if (hasErr || hasPendingCloseErr) {
    const finalErr = hasErr ? caughtErr : pendingCloseErr;
    if (cleanupContext && !(finalErr instanceof UnsafeSnapshotFileError)) {
      await cleanupSnapshotFile(
        resolvedPath,
        cleanupContext.expectedRealDir,
        cleanupContext.lstatFn,
        cleanupContext.realpathFn,
        cleanupContext.unlinkFn,
        createdIdentity
      );
    }
    if (finalErr instanceof UnsafeSnapshotFileError) {
      throw new UnsafeSnapshotFileError(formatErrorMessage(finalErr));
    }
    throw new Error(formatErrorMessage(finalErr));
  }
  return createdIdentity;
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
      throw new UnsafeSnapshotFileError(`${label} must not be a symbolic link: ${resolvedPath}`);
    }
    if (isErrnoCode(err, 'EISDIR')) {
      throw new UnsafeSnapshotFileError(`${label} is not a regular file: ${resolvedPath}`);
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
      throw new UnsafeSnapshotFileError(`${label} must not be a symbolic link: ${resolvedPath}`);
    }
    if (!st.isFile()) {
      throw new UnsafeSnapshotFileError(`${label} is not a regular file: ${resolvedPath}`);
    }
    if (expectedIdentity !== undefined && expectedIdentity !== null) {
      const readIdentity = readFileIdentity(st);
      if (readIdentity !== null && !sameFileIdentity(expectedIdentity, readIdentity)) {
        throw new UnsafeSnapshotFileError(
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
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = 65_536;
    while (true) {
      const remaining = maxBytes - total + 1;
      const toRead = Math.min(chunkSize, remaining);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await handle.read(buf, 0, toRead, null);
      if (!Number.isSafeInteger(bytesRead) || bytesRead < 0 || bytesRead > toRead) {
        throw new Error(`${label} read returned invalid byte count (${String(bytesRead)})`);
      }
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new Error(`${label} exceeds maximum allowed size (max ${maxBytes} bytes)`);
      }
      appendArrayElement(chunks, bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
    }
    const combined = Buffer.concat(chunks, total);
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
          'status.snapshot_close',
          `Failed to close snapshot handle for ${formatErrorMessage(resolvedPath)}: ${formatErrorMessage(closeErr)}`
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
  realpathFn: typeof realpath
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
      throw new Error(`Snapshot directory path must not traverse a symbolic link: ${cur}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Snapshot directory path is not a directory: ${cur}`);
    }
  }
}

function isPathContained(baseDir: string, candidatePath: string): boolean {
  const rel = path.relative(baseDir, candidatePath);
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Writes `<dir>/set-master-status-<timestamp>.json` (never overwrites, mode 0o600, size-bounded),
 * then reads it back via bounded `O_RDONLY | O_NOFOLLOW` open and compares: a snapshot that is not
 * on disk and intact is cleaned up (when still a regular file) and treated as no snapshot.
 */
export function createFileSnapshotWriter(
  dir: string = DEFAULT_SNAPSHOT_DIR,
  deps?: FileSnapshotWriterDeps
): SnapshotWriter {
  const safeDir = validateSnapshotDir(dir, '--snapshot-dir');
  const isRelativeDir = !path.isAbsolute(safeDir);
  let mkdirFn = mkdir;
  let writeFileFn = writeFile;
  let hasCustomWriteFileFn = false;
  let writeOpenFn = open;
  let openFn = open;
  let hasCustomOpenFn = false;
  let readFileFn: typeof readFile | undefined;
  let unlinkFn = unlink;
  let lstatFn = lstat;
  let realpathFn = realpath;
  if (deps !== undefined) {
    if (!isPlainRecord(deps)) {
      throw new Error('createFileSnapshotWriter deps must be a plain object');
    }
    const unsafeDepsKey = hasUnsafeOwnKey(deps);
    if (unsafeDepsKey === OWN_PROP_THREW || unsafeDepsKey) {
      throw new Error('createFileSnapshotWriter deps contains an unsafe property key');
    }
    mkdirFn = readOptionalOwnFunction<typeof mkdir>(deps, 'mkdirFn', 'deps.mkdirFn') ?? mkdir;
    const customWriteFile = readOptionalOwnFunction<typeof writeFile>(
      deps,
      'writeFileFn',
      'deps.writeFileFn'
    );
    if (customWriteFile !== undefined) {
      writeFileFn = customWriteFile;
      hasCustomWriteFileFn = true;
    }
    writeOpenFn =
      readOptionalOwnFunction<typeof open>(deps, 'writeOpenFn', 'deps.writeOpenFn') ?? open;
    const customOpen = readOptionalOwnFunction<typeof open>(deps, 'openFn', 'deps.openFn');
    if (customOpen !== undefined) {
      openFn = customOpen;
      hasCustomOpenFn = true;
    }
    readFileFn = readOptionalOwnFunction<typeof readFile>(deps, 'readFileFn', 'deps.readFileFn');
    unlinkFn = readOptionalOwnFunction<typeof unlink>(deps, 'unlinkFn', 'deps.unlinkFn') ?? unlink;
    lstatFn = readOptionalOwnFunction<typeof lstat>(deps, 'lstatFn', 'deps.lstatFn') ?? lstat;
    realpathFn =
      readOptionalOwnFunction<typeof realpath>(deps, 'realpathFn', 'deps.realpathFn') ?? realpath;
  }
  const resolvedDir = path.resolve(safeDir);

  return async snapshot => {
    if (!isPlainRecord(snapshot)) {
      throw new Error('Snapshot must be a plain object');
    }
    const unsafeSnapshotKey = hasUnsafeOwnKey(snapshot);
    if (unsafeSnapshotKey === OWN_PROP_THREW || unsafeSnapshotKey) {
      throw new Error('Snapshot contains an unsafe property key');
    }
    const rawCreatedAt = readOwnPropStrict(snapshot, 'createdAt');
    if (isUnreadableProp(rawCreatedAt)) {
      throw new Error('Snapshot createdAt must be a valid ISO timestamp string');
    }
    const createdAt = validateSnapshotCreatedAt(rawCreatedAt);
    const fileName = snapshotFileName(new Date(createdAt));

    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(snapshot, null, 2);
    } catch (err) {
      throw new Error(`Snapshot could not be serialized: ${formatErrorMessage(err)}`);
    }
    if (typeof serialized !== 'string') {
      throw new Error('Snapshot could not be serialized');
    }
    const text = `${serialized}\n`;
    const byteLength = Buffer.byteLength(text, 'utf8');
    if (byteLength > MAX_SNAPSHOT_FILE_BYTES) {
      throw new Error(
        `Snapshot exceeds maximum allowed size (${byteLength} bytes > ${MAX_SNAPSHOT_FILE_BYTES} bytes)`
      );
    }
    if (hasLoneSurrogate(text)) {
      throw new Error('Snapshot contains lone UTF-16 surrogates');
    }

    if (isRelativeDir && !isPathContained(path.resolve(process.cwd()), resolvedDir)) {
      throw new Error('Snapshot directory escapes the current working directory');
    }
    await assertNoSymlinkPath(resolvedDir, lstatFn, realpathFn);
    await mkdirFn(resolvedDir, { recursive: true, mode: 0o700 });

    const dirStat = await lstatFn(resolvedDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error('Snapshot directory must be a real directory, not a symbolic link');
    }
    const realDir = await realpathFn(resolvedDir);
    if (isRelativeDir) {
      const realCwd = await realpathFn(process.cwd());
      if (!isPathContained(realCwd, realDir)) {
        throw new Error('Snapshot directory escapes the current working directory');
      }
    }

    const file = path.resolve(realDir, fileName);
    const rel = path.relative(realDir, file);
    if (
      !rel ||
      rel === '.' ||
      rel === '..' ||
      rel !== fileName ||
      rel.includes('/') ||
      rel.includes('\\') ||
      path.isAbsolute(rel) ||
      path.dirname(file) !== realDir
    ) {
      throw new Error('Snapshot path escapes the snapshot directory');
    }

    let createdIdentity: CreatedFileIdentity | null = null;
    if (hasCustomWriteFileFn) {
      await writeFileFn(file, text, { flag: 'wx', encoding: 'utf8', mode: 0o600 });
      try {
        const postWriteStat = await lstatFn(file);
        if (!postWriteStat.isSymbolicLink() && postWriteStat.isFile()) {
          createdIdentity = readFileIdentity(postWriteStat);
        }
      } catch {
        // Leave createdIdentity null if custom writeFileFn did not produce a stat-able regular file.
      }
    } else {
      createdIdentity = await writeRegularFileExclusiveNoFollow(
        file,
        text,
        'snapshot',
        writeOpenFn,
        {
          expectedRealDir: realDir,
          lstatFn,
          realpathFn,
          unlinkFn,
        }
      );
    }

    try {
      let back: string;
      if (readFileFn !== undefined && !hasCustomOpenFn) {
        const fileStat = await lstatFn(file);
        if (fileStat.isSymbolicLink()) {
          throw new UnsafeSnapshotFileError(`snapshot ${file} must not be a symbolic link`);
        }
        if (!fileStat.isFile()) {
          throw new UnsafeSnapshotFileError(`snapshot ${file} is not a regular file`);
        }
        if (createdIdentity !== null) {
          const verifiedIdentity = readFileIdentity(fileStat);
          if (verifiedIdentity !== null && !sameFileIdentity(createdIdentity, verifiedIdentity)) {
            throw new UnsafeSnapshotFileError(
              `snapshot ${file} was replaced before read-back verification`
            );
          }
        }
        if (
          typeof fileStat.size === 'number' &&
          (!Number.isSafeInteger(fileStat.size) ||
            fileStat.size < 0 ||
            Object.is(fileStat.size, -0) ||
            fileStat.size > MAX_SNAPSHOT_FILE_BYTES)
        ) {
          throw new Error(
            `snapshot ${file} exceeds maximum allowed size (${fileStat.size} bytes > ${MAX_SNAPSHOT_FILE_BYTES} bytes)`
          );
        }
        back = await readFileFn(file, 'utf8');
        if (typeof back !== 'string' || Buffer.byteLength(back, 'utf8') > MAX_SNAPSHOT_FILE_BYTES) {
          throw new Error(
            `snapshot ${file} exceeds maximum allowed size (max ${MAX_SNAPSHOT_FILE_BYTES} bytes)`
          );
        }
      } else {
        back = await readRegularFileUtf8NoFollow(
          file,
          MAX_SNAPSHOT_FILE_BYTES,
          'snapshot',
          openFn,
          createdIdentity
        );
      }
      if (back !== text) {
        throw new Error(`snapshot ${file} does not read back as written`);
      }
    } catch (verifyErr) {
      if (verifyErr instanceof UnsafeSnapshotFileError) {
        logger.warn(
          'status.snapshot_cleanup',
          `Skipped cleanup of ${formatErrorMessage(file)}: verification failed because path is not the expected regular file`
        );
        throw new UnsafeSnapshotFileError(formatErrorMessage(verifyErr));
      }
      await cleanupSnapshotFile(file, realDir, lstatFn, realpathFn, unlinkFn, createdIdentity);
      throw new Error(formatErrorMessage(verifyErr));
    }

    return file;
  };
}

/* -------------------------------------------------------------------------- */
/* Run                                                                         */
/* -------------------------------------------------------------------------- */

export interface SetStatusResult {
  readonly plan: StatusPlan;
  readonly written: number;
  readonly snapshotPath: string | null;
}

async function updateRows(
  supabase: unknown,
  table: string,
  values: Record<string, unknown>,
  conditions: ReadonlyArray<readonly [string, string]>,
  returning: string
): Promise<number> {
  let q: unknown = callClientMethod(callClientMethod(supabase, 'from', table), 'update', values);
  for (const [column, value] of conditions) q = callClientMethod(q, 'eq', column, value);
  q = callClientMethod(q, 'select', returning);
  const { raw } = await awaitQueryResult(q);
  const { rows, errorMessage } = readSupabaseResponse(raw);
  if (errorMessage !== null) throw new Error(errorMessage);
  return rows.length;
}

function formatBoundedUpdateFailure(prefix: string, detail: string, suffix: string): string {
  const maxTotal = 480;
  const boundedSuffix =
    suffix.length <= 240 ? suffix : `${sliceUtf16WellFormed(suffix, 237).trimEnd()}...`;
  const detailBudget = Math.max(48, maxTotal - prefix.length - boundedSuffix.length);
  const boundedDetail =
    detail.length <= detailBudget
      ? detail
      : `${sliceUtf16WellFormed(detail, detailBudget - 3).trimEnd()}...`;
  return `${prefix}${boundedDetail}${boundedSuffix}`;
}

export async function setMasterStatusWith(
  supabase: RateSupabaseClient,
  args: SetStatusArgs,
  writeSnapshot?: SnapshotWriter
): Promise<SetStatusResult> {
  const validArgs = validateSetStatusArgs(args, 'setMasterStatusWith');
  if (writeSnapshot !== undefined && typeof writeSnapshot !== 'function') {
    throw new Error('setMasterStatusWith requires a snapshot writer');
  }
  const snapshotWriter =
    writeSnapshot ?? (validArgs.apply ? createFileSnapshotWriter(validArgs.snapshotDir) : null);

  const plan = await planStatusChanges(supabase, validArgs);
  for (let i = 0; i < plan.rows.length; i += 1) {
    const r = plan.rows[i]!;
    const province = `, province ${r.provinceCode ?? 'none'}${
      validArgs.province === undefined ? '' : ` -> ${r.newProvince ?? 'unchanged'}`
    }`;
    const shared =
      r.itemOtherPublished > 0
        ? `, ${r.itemOtherPublished} other published master(s) share the Item, so it stays published`
        : '';
    logger.info(
      'status.plan',
      `${r.slug}: master ${r.masterStatus} -> ${r.newStatus}, item ${r.itemStatus ?? 'none'} follows via trigger${shared}${province}`,
      { masterId: r.masterId }
    );
  }
  for (let i = 0; i < plan.skipped.length; i += 1) {
    const s = plan.skipped[i]!;
    logger.error('status.skip', `${s.slug}: skipped, ${s.reason}`, { slug: s.slug });
  }
  const matches =
    validArgs.expect === undefined ? undefined : plan.rows.length === validArgs.expect;
  logger.info(
    'status.summary',
    `Plan [mode=${validArgs.apply ? 'APPLY' : 'DRY-RUN'}]: ${plan.rows.length} of ${validArgs.slugs.length} master(s) change to ${validArgs.status}, ${plan.skipped.length} skipped${validArgs.expect === undefined ? '' : `, expected ${validArgs.expect}${matches ? '' : ' (MISMATCH)'}`}`,
    { rows: plan.rows.length, skipped: plan.skipped.length, expect: validArgs.expect }
  );
  if (matches === false) {
    throw new Error(
      `--expect ${String(validArgs.expect)} does not match the plan (${plan.rows.length} master(s)): nothing written`
    );
  }
  if (!validArgs.apply || plan.rows.length === 0) return { plan, written: 0, snapshotPath: null };
  if (snapshotWriter === null) {
    throw new Error('setMasterStatusWith requires a snapshot writer');
  }

  const snapshotPath = await snapshotWriter(buildStatusSnapshot(plan, validArgs));
  logger.info('status.snapshot', `Snapshot written: ${snapshotPath}`);

  const rollbackMasterStatus = async (
    r: StatusPlanRow,
    reason = 'province update failure'
  ): Promise<string> => {
    try {
      const rolledBackRows = await updateRows(
        supabase,
        'master_products',
        { status: r.masterStatus },
        [
          ['id', r.masterId],
          ['status', r.newStatus],
        ],
        'id'
      );
      if (rolledBackRows === 1) {
        logger.warn(
          'status.rollback',
          `${r.slug}: rolled back master status ${r.newStatus} -> ${r.masterStatus} after ${reason}`,
          { masterId: r.masterId }
        );
        return `master status rolled back to ${r.masterStatus}`;
      }
      const detail = `master status rollback skipped (${rolledBackRows} row(s) updated, expected 1)`;
      logger.error('status.rollback_failed', `${r.slug}: ${detail}`, { masterId: r.masterId });
      return detail;
    } catch (rollbackErr) {
      const detail = `master status rollback failed: ${formatErrorMessage(rollbackErr)}`;
      logger.error('status.rollback_failed', `${r.slug}: ${detail}`, { masterId: r.masterId });
      return detail;
    }
  };

  const rollbackPlaceProvince = async (r: StatusPlanRow): Promise<string> => {
    if (r.newProvince === null || r.provinceCode === null) {
      return 'province revert not applicable (no province change planned)';
    }
    try {
      const revertedRows = await updateRows(
        supabase,
        'place_details',
        { province_code: r.provinceCode },
        [
          ['master_id', r.masterId],
          ['province_code', r.newProvince],
        ],
        'master_id'
      );
      if (revertedRows === 1) {
        logger.warn(
          'status.rollback_province',
          `${r.slug}: reverted province_code ${r.newProvince} -> ${r.provinceCode} after post-commit province update error`,
          { masterId: r.masterId }
        );
        return `province reverted to ${r.provinceCode}`;
      }
      if (revertedRows === 0) {
        const detail = `province not mutated / no province revert needed (0 row(s) at ${r.newProvince})`;
        logger.info('status.rollback_province', `${r.slug}: ${detail}`, { masterId: r.masterId });
        return detail;
      }
      const detail = `province rollback unexpected count (${revertedRows} row(s) updated, expected 0 or 1)`;
      logger.error('status.rollback_province_failed', `${r.slug}: ${detail}`, {
        masterId: r.masterId,
      });
      return detail;
    } catch (rollbackErr) {
      const detail = `province rollback failed: ${formatErrorMessage(rollbackErr)}`;
      logger.error('status.rollback_province_failed', `${r.slug}: ${detail}`, {
        masterId: r.masterId,
      });
      return detail;
    }
  };

  const reconcileMasterUpdateError = async (r: StatusPlanRow): Promise<string> => {
    try {
      const rows = await readChunked(
        supabase,
        'master_products',
        'master_products',
        'id, status',
        'id',
        [r.masterId]
      );
      if (rows.length !== 1) {
        const detail = `master status read-back returned ${rows.length} row(s), expected 1`;
        logger.warn('status.reconcile', `${r.slug}: ${detail}`, { masterId: r.masterId });
        return detail;
      }
      const row = rows[0]!;
      const hasRowId = hasOwnStrict(row, 'id');
      if (hasRowId === true && ownProp(row, 'id') !== undefined) {
        const rowId = readOwnString(row, 'id');
        if (rowId !== r.masterId) {
          const detail = 'master status read-back returned mismatched master id';
          logger.warn('status.reconcile', `${r.slug}: ${detail}`, { masterId: r.masterId });
          return detail;
        }
      }
      const currentStatus = readOwnString(row, 'status');
      if (currentStatus === null || currentStatus.trim() === '') {
        const detail = 'master status read-back returned unreadable status';
        logger.warn('status.reconcile', `${r.slug}: ${detail}`, { masterId: r.masterId });
        return detail;
      }
      if (currentStatus === r.newStatus) {
        const rollbackStatus = await rollbackMasterStatus(r, 'post-commit master update error');
        const detail = `master write had committed; ${rollbackStatus}`;
        logger.warn('status.reconcile', `${r.slug}: ${detail}`, {
          masterId: r.masterId,
          observedStatus: currentStatus,
        });
        return detail;
      }
      if (currentStatus === r.masterStatus) {
        const detail = `master status unchanged (${r.masterStatus})`;
        logger.info('status.reconcile', `${r.slug}: ${detail}`, {
          masterId: r.masterId,
          observedStatus: currentStatus,
        });
        return detail;
      }
      const safeStatus = sanitizeErrorText(currentStatus, 100) || 'unreadable';
      const detail = `master status observed as ${safeStatus} (expected ${r.masterStatus} or ${r.newStatus})`;
      logger.warn('status.reconcile', `${r.slug}: ${detail}`, {
        masterId: r.masterId,
        observedStatus: safeStatus,
      });
      return detail;
    } catch (readErr) {
      const detail = `master status read-back failed: ${formatErrorMessage(readErr)}`;
      logger.error('status.reconcile_failed', `${r.slug}: ${detail}`, { masterId: r.masterId });
      return detail;
    }
  };

  let written = 0;
  for (let i = 0; i < plan.rows.length; i += 1) {
    const r = plan.rows[i]!;
    const before = `${written} written before it`;
    let masterRows: number;
    try {
      masterRows = await updateRows(
        supabase,
        'master_products',
        { status: r.newStatus },
        [
          ['id', r.masterId],
          ['status', validArgs.expectStatus],
        ],
        'id'
      );
    } catch (err) {
      const reconcileStatus = await reconcileMasterUpdateError(r);
      throw new Error(
        formatBoundedUpdateFailure(
          `Updating master ${r.slug} failed: `,
          formatErrorMessage(err),
          ` (${before}); ${reconcileStatus}`
        )
      );
    }
    if (masterRows !== 1) {
      throw new Error(
        `Master ${r.slug} changed since the read (${masterRows} row(s) updated, expected 1): stopped (${before})`
      );
    }
    if (r.newProvince !== null && r.provinceCode !== null) {
      let placeRows: number;
      try {
        placeRows = await updateRows(
          supabase,
          'place_details',
          { province_code: r.newProvince },
          [
            ['master_id', r.masterId],
            ['province_code', r.provinceCode],
          ],
          'master_id'
        );
      } catch (err) {
        const provinceRollbackStatus = await rollbackPlaceProvince(r);
        const rollbackStatus = await rollbackMasterStatus(r);
        throw new Error(
          formatBoundedUpdateFailure(
            `Updating province of ${r.slug} failed: `,
            formatErrorMessage(err),
            ` (master written, ${before}); ${rollbackStatus}; ${provinceRollbackStatus}`
          )
        );
      }
      if (placeRows !== 1) {
        const rollbackStatus = await rollbackMasterStatus(r);
        throw new Error(
          `Province of ${r.slug} changed since the read (${placeRows} row(s) updated, expected 1): stopped (master written, ${before}); ${rollbackStatus}`
        );
      }
    }
    // The Item is not written here: the database trigger derives it from every master that
    // shares it. Read it back so the log says what it became (never fails the run).
    if (r.itemId !== null) {
      try {
        const [item] = await readChunked(supabase, 'items', 'items', 'id, status', 'id', [
          r.itemId,
        ]);
        logger.info(
          'status.item',
          `${r.slug}: item is now ${readOwnString(item, 'status') ?? 'unreadable'}`,
          { itemId: r.itemId }
        );
      } catch (err) {
        logger.warn(
          'status.item',
          `${r.slug}: item status could not be read back: ${formatErrorMessage(err)}`,
          { itemId: r.itemId }
        );
      }
    }
    written += 1;
    logger.info('status.written', `${r.slug}: now ${r.newStatus}`, { masterId: r.masterId });
  }
  return { plan, written, snapshotPath };
}

function readEnvVarStrict(
  env: Record<string, string | undefined>,
  key: string,
  invalidErrorMessage: string,
  maxLength: number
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
  if (typeof value !== 'string') {
    throw new Error(invalidErrorMessage);
  }
  if (value.length > maxLength || /\p{Cc}/u.test(value) || hasLoneSurrogate(value)) {
    throw new Error(invalidErrorMessage);
  }
  const trimmed = value.trim();
  if (trimmed.length > 0 && /\s/u.test(trimmed)) {
    throw new Error(invalidErrorMessage);
  }
  return trimmed;
}

export interface CreateRateSupabaseClientOptions {
  readonly createClientFn?: typeof import('@supabase/supabase-js').createClient;
  readonly resolveTargetFn?: typeof resolveBackfillSupabaseTarget;
}

export async function createRateSupabaseClientFromEnv(
  env: Record<string, string | undefined> = process.env,
  options?: CreateRateSupabaseClientOptions
): Promise<RateSupabaseClient> {
  if (!isEnvRecord(env)) {
    throw new Error('CLI env must be a plain object.');
  }
  let createClientFn: typeof import('@supabase/supabase-js').createClient | undefined;
  let resolveTargetFn: typeof resolveBackfillSupabaseTarget | undefined;
  if (options !== undefined) {
    if (!isPlainRecord(options)) {
      throw new Error('createRateSupabaseClientFromEnv options must be a plain object.');
    }
    createClientFn = readOptionalOwnFunction<
      NonNullable<CreateRateSupabaseClientOptions['createClientFn']>
    >(options as Record<string, unknown>, 'createClientFn', 'options.createClientFn');
    resolveTargetFn = readOptionalOwnFunction<
      NonNullable<CreateRateSupabaseClientOptions['resolveTargetFn']>
    >(options as Record<string, unknown>, 'resolveTargetFn', 'options.resolveTargetFn');
  }

  const envSnapshot = snapshotStatusEnv(env);
  const rawUrl =
    readEnvVarStrict(
      envSnapshot,
      'SUPABASE_URL',
      MALFORMED_URL_ENV_ERROR,
      MAX_SUPABASE_URL_LENGTH
    ) ||
    readEnvVarStrict(
      envSnapshot,
      'NEXT_PUBLIC_SUPABASE_URL',
      MALFORMED_URL_ENV_ERROR,
      MAX_SUPABASE_URL_LENGTH
    );
  const key =
    readEnvVarStrict(
      envSnapshot,
      'SUPABASE_SECRET_KEY',
      MISSING_ENV_ERROR,
      MAX_SUPABASE_KEY_LENGTH
    ) || readEnvVarStrict(envSnapshot, 'SUPABASE_KEY', MISSING_ENV_ERROR, MAX_SUPABASE_KEY_LENGTH);
  if (!rawUrl || !key) {
    throw new Error(MISSING_ENV_ERROR);
  }

  const redactionSecrets: Array<string | undefined> = [];
  appendArrayElement(redactionSecrets, rawUrl);
  appendArrayElement(redactionSecrets, key);
  const snapshotSecrets = collectEnvSecrets(envSnapshot);
  for (let i = 0; i < snapshotSecrets.length; i += 1) {
    appendArrayElement(redactionSecrets, snapshotSecrets[i]);
  }

  const resolveTarget = resolveTargetFn ?? resolveBackfillSupabaseTarget;
  let target: { url: string; host: string };
  try {
    target = resolveTarget(rawUrl);
  } catch (err) {
    throw new Error(redactSecrets(err, redactionSecrets));
  }
  const safeUrl = isPlainRecord(target) ? readOwnString(target, 'url') : null;
  if (!safeUrl || safeUrl.trim() === '') {
    throw new Error(MALFORMED_URL_ENV_ERROR);
  }

  const clientFactory = createClientFn ?? (await import('@supabase/supabase-js')).createClient;
  let rawClient: unknown;
  try {
    rawClient = clientFactory(safeUrl, key, { auth: { persistSession: false } });
  } catch (err) {
    throw new Error(
      `Failed to initialize Supabase client: ${redactSecrets(err, redactionSecrets)}`
    );
  }
  if (!resolveObjectMethod(rawClient, 'schema')) {
    throw new Error('Supabase client method "schema" is not available');
  }
  let scopedClient: RateSupabaseClient;
  try {
    scopedClient = scopeSupabaseToRate(rawClient as Parameters<typeof scopeSupabaseToRate>[0]);
  } catch (err) {
    throw new Error(`Failed to scope Supabase client: ${redactSecrets(err, redactionSecrets)}`);
  }
  if (!resolveObjectMethod(scopedClient, 'from')) {
    throw new Error('Supabase client method "from" is not available');
  }
  return scopedClient;
}

function readEntryArgv1(argv: unknown): string | null {
  if (!safeIsArray(argv)) return null;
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
      value.length > MAX_PATH_LENGTH ||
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
    moduleUrl.length > MAX_PATH_LENGTH ||
    /\p{Cc}/u.test(moduleUrl) ||
    hasLoneSurrogate(moduleUrl)
  ) {
    return false;
  }
  try {
    const resolved = path.resolve(entryArg);
    if (pathToFileURL(resolved).href === moduleUrl) {
      return true;
    }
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
      modulePath.length > MAX_PATH_LENGTH ||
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
    envSnapshot = snapshotStatusEnv(typeof process !== 'undefined' ? process.env : undefined);
    const rawArgv = typeof process !== 'undefined' && safeIsArray(process.argv) ? process.argv : [];
    const args = parseSetStatusArgs(rawArgv.slice(2));
    await setMasterStatusWith(await createRateSupabaseClientFromEnv(envSnapshot), args);
  })().catch((err: unknown) => {
    try {
      const env =
        envSnapshot ??
        snapshotStatusEnvBestEffort(typeof process !== 'undefined' ? process.env : undefined);
      logger.error('status.fatal', `Set master status failed: ${formatErrorMessage(err, env)}`);
    } catch {
      // Never allow fatal error logging failure to trigger an unhandled rejection.
    }
    process.exitCode = 1;
  });
}
