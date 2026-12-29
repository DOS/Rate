/**
 * Resolve each published place's Google place id, once (DOS/Rate#3575).
 *
 * The place page shows a temporary Google Places photo for a place with no photo of its own, live and
 * never stored. The only Google data Rate may keep is the place id, in
 * `rate.place_details.google_place_id` (the column is added by a DOS-Me migration; this job stops with a
 * clear message until it exists). The id comes from a Text Search (New) by the place's name and address,
 * biased to the place's coordinates, and is accepted only when the result is within `MAX_DISTANCE_M`
 * (250 m) of the place AND its name matches. An ambiguous result or one with no match is listed, never
 * guessed. Only the id is written: no name, address, location, photo or rating from Google.
 *
 * Cost: the field mask asks for `places.id,places.displayName,places.location`, which is the Text Search
 * Pro tier, not the IDs Only SKU (the name and the location are what make the 250 m and name check
 * possible; JOY and the PO kept Pro on 2026-12-11). One call per place: 1,679 places on Production on
 * 2026-12-11 (published, with coordinates, no id yet), inside Google's free 5,000 calls a month for that
 * tier and in any case under the Maps startup credit of the `rate-places` project.
 *
 * Credentials: Google's key in GOOGLE_PLACES_SERVER_KEY. The database is reached either with
 * SUPABASE_SECRET_KEY (a local run) or, as in DOS/Rate-Services Actions, with SUPABASE_PUBLISHABLE_KEY plus
 * the rate_worker sign-in (RATE_WORKER_EMAIL and RATE_WORKER_PASSWORD, or the session broker of
 * ../rate-worker-broker.ts when RATE_WORKER_BROKER_URL and RATE_WORKER_BROKER_SECRET are set): that role reads the places and the job
 * only ever writes `place_details`, and it refuses to run as any other role.
 *
 * Usage (from apps/importer, with the target database's env and GOOGLE_PLACES_SERVER_KEY loaded):
 *   pnpm exec tsx src/shopee/jobs/resolve-google-place-ids.ts                       (dry run: counts, samples, the lists)
 *   pnpm exec tsx src/shopee/jobs/resolve-google-place-ids.ts --only <model_key,...>  (pin the places)
 *   pnpm exec tsx src/shopee/jobs/resolve-google-place-ids.ts --apply --expect <n>    (n = places to write)
 *       [--max-calls <n>]
 *
 * Every run searches Google again, so an apply can differ from the dry run: `--expect` must match the
 * plan it just made and the job stops before the first write when it does not. A write only touches a
 * row whose `google_place_id` is still empty. `--max-calls` (default 2000) caps the number of place
 * searches per run (each search is paced <= 500 QPM with up to 2 bounded HTTP 429 backoff retries);
 * a Google key/permission refusal or persistent 429 stops it at once. Unknown, repeated or
 * `--flag=value` arguments fail.
 */
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import {
  BROKER_SIGN_OUT_OPTIONS,
  resolveRateWorkerBrokerConfig,
  scrubRateWorkerBrokerSecret,
  signInWithRateWorkerBroker,
  type RateWorkerBrokerAuthClient,
} from '../rate-worker-broker.js';
import { createImporterLogger } from '../logger.js';
import {
  isAbortError,
  readBoundedJsonValue,
  readBoundedResponseText,
  releaseBoundedResponseBody,
} from '../http-bounded-body.js';
import type { RateSupabaseClient } from '../types.js';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { scopeSupabaseToRate } from '../types.js';
import { createRateSupabaseClientFromEnv } from './rekey-previous-slugs.js';

const logger = createImporterLogger('ResolveGooglePlaceIdsJob');

export const MAX_DISTANCE_M = 250;
const PAGE_SIZE = 1000;
/** Hard upper bound on offset pages per query chunk to prevent runaway overlapping pagination. */
export const MAX_RESOLVE_PAGES = 100;
export const DB_IN_CHUNK_SIZE = 100;
export const MAX_DB_IN_FILTER_ENCODED_CHARS = 4096;
/** URL-encoded comma (`%2C`) delimiter overhead between items inside PostgREST `in.(...)`. */
const POSTGREST_IN_DELIMITER_ENCODED_CHARS = 3;
export const MAX_CLI_ARG_LENGTH = 65_536;
export const MAX_CLI_ARGS = 256;
export const MAX_ONLY_KEYS = 500;
const MAX_PATH_ARG_LENGTH = 1024;
const MAX_MODULE_URL_LENGTH = 4096;
const MAX_ENV_CREDENTIAL_LENGTH = 4096;
const MAX_WORKER_EMAIL_LENGTH = 320;
const MAX_REDACT_INPUT_LENGTH = 16_384;
const MAX_AUDIT_LINE_LENGTH = 1024;
export const MAX_AUDIT_ENTRIES = 10_000;
const MAX_ROLE_ERROR_LENGTH = 64;
const MAX_ID_LENGTH = 128;
const MAX_MODEL_KEY_LENGTH = 256;
const MAX_NAME_LENGTH = 1000;
const MAX_ADDRESS_LENGTH = 4096;
const MAX_SAMPLES = 10;
const DEFAULT_MAX_CALLS = 2000;
/** Minimum spacing between Google Text Search calls across concurrent workers (<= 500 QPM, under Google's 600 QPM burst cap; DOS/Rate#4531). */
export const DEFAULT_MIN_REQUEST_INTERVAL_MS = 120;
/** Bounded exponential backoff waits (ms) before retrying HTTP 429 responses; stops early if exhausted (DOS/Rate#4531). */
export const DEFAULT_RETRY_429_DELAYS_MS: readonly number[] = [2000, 5000];
export const PLACE_ID_RE = /^[A-Za-z0-9_-]{10,255}$/;
export const ONLY_MODEL_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]*(?::[a-z0-9][a-z0-9._-]*){1,2}$/;
const SEARCH_URL = 'https://places.googleapis.com/v1/places:searchText';
const SEARCH_TIMEOUT_MS = 10_000;
export const MAX_GOOGLE_TEXT_SEARCH_BYTES = 512 * 1024;
export const MAX_GOOGLE_ERROR_BODY_BYTES = 64 * 1024;
const MISSING_RESOLVE_ENV_ERROR =
  'Missing SUPABASE_URL and SUPABASE_SECRET_KEY, or SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, RATE_WORKER_EMAIL and RATE_WORKER_PASSWORD, in environment.';
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const OWN_PROP_WRITE_ONLY = Symbol('OWN_PROP_WRITE_ONLY');
const MALFORMED_ENVELOPE = Symbol('MALFORMED_ENVELOPE');
const UNSAFE_OWN_KEYS = ['__proto__', 'constructor', 'prototype'] as const;
const TRUSTED_AUDIT_LISTS = new WeakSet<object>();
const objectHasOwn = Object.hasOwn;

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
    !/\p{Cc}/u.test(value)
  );
}

function readOwnSafeString(obj: unknown, key: string, maxLength: number): string | null {
  const value = ownProp(obj, key);
  return isSafeStringValue(value, maxLength) ? value : null;
}

function isValidCoordinatePair(lat: unknown, lng: unknown): boolean {
  return (
    typeof lat === 'number' &&
    Number.isFinite(lat) &&
    lat >= -90 &&
    lat <= 90 &&
    typeof lng === 'number' &&
    Number.isFinite(lng) &&
    lng >= -180 &&
    lng <= 180
  );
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

function isControlCharCode(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

function isLeadingTrimChar(value: string, index: number, code: number): boolean {
  if (isControlCharCode(code) || code === 0x20 || code === 0xa0) return true;
  if (code < 0x80) return false;
  return /\s/.test(value[index]!);
}

/**
 * Skips leading whitespace/control chars/lone surrogates in O(n) without copying, then collapses
 * control-character runs into single spaces and drops lone surrogates up to `maxUnits` UTF-16
 * code units (preserving valid surrogate pairs). Reports whether additional non-empty input
 * existed past `maxUnits`.
 */
function normalizeRedactInput(
  value: string,
  maxUnits: number
): { readonly text: string; readonly truncated: boolean } {
  if (maxUnits <= 0 || value.length === 0) return { text: '', truncated: false };
  let start = 0;
  while (start < value.length) {
    const code = value.charCodeAt(start);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = start + 1 < value.length ? value.charCodeAt(start + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        break;
      }
      start += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      start += 1;
      continue;
    }
    if (isLeadingTrimChar(value, start, code)) {
      start += 1;
      continue;
    }
    break;
  }
  if (start >= value.length) return { text: '', truncated: false };

  let out = '';
  let inControlRun = false;
  let i = start;
  for (; i < value.length && out.length < maxUnits; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        if (out.length + 2 > maxUnits) break;
        out += value.slice(i, i + 2);
        i += 1;
        inControlRun = false;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    if (isControlCharCode(code)) {
      if (!inControlRun) {
        out += ' ';
        inControlRun = true;
      }
      continue;
    }
    out += value[i]!;
    inControlRun = false;
  }
  return { text: out.trimEnd(), truncated: i < value.length };
}

interface RedactWindowState {
  text: string;
  cutoff: number;
  readonly truncated: boolean;
}

function replaceLiteralWithCutoff(
  state: RedactWindowState,
  needle: string,
  replacement: string
): void {
  if (needle.length === 0 || !state.text.includes(needle)) return;
  let out = '';
  let cursor = 0;
  let newCutoff = state.cutoff;
  let cutoffLocked = false;
  while (cursor < state.text.length) {
    const idx = state.text.indexOf(needle, cursor);
    if (idx === -1) {
      out += state.text.slice(cursor);
      break;
    }
    const matchEnd = idx + needle.length;
    out += state.text.slice(cursor, idx);
    const outMatchStart = out.length;
    out += replacement;
    if (state.truncated && !cutoffLocked) {
      if (matchEnd <= state.cutoff) {
        newCutoff += replacement.length - needle.length;
      } else if (idx < state.cutoff) {
        newCutoff = outMatchStart + replacement.length;
        cutoffLocked = true;
      }
    }
    cursor = matchEnd;
  }
  state.text = out;
  if (state.truncated) {
    state.cutoff = Math.max(0, newCutoff);
  }
}

function replaceRegexWithCutoff(
  state: RedactWindowState,
  pattern: RegExp,
  replacer: (match: RegExpExecArray) => string
): void {
  pattern.lastIndex = 0;
  let out = '';
  let cursor = 0;
  let newCutoff = state.cutoff;
  let cutoffLocked = false;
  let matched = false;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(state.text)) !== null) {
    matched = true;
    const idx = m.index;
    const matchLen = m[0].length;
    const matchEnd = idx + matchLen;
    const replacement = replacer(m);
    out += state.text.slice(cursor, idx);
    const outMatchStart = out.length;
    out += replacement;
    if (state.truncated && !cutoffLocked) {
      if (matchEnd <= state.cutoff) {
        newCutoff += replacement.length - matchLen;
      } else if (idx < state.cutoff) {
        newCutoff = outMatchStart + replacement.length;
        cutoffLocked = true;
      }
    }
    cursor = matchEnd;
    if (matchLen === 0) {
      pattern.lastIndex += 1;
    }
  }
  if (!matched) return;
  out += state.text.slice(cursor);
  state.text = out;
  if (state.truncated) {
    state.cutoff = Math.max(0, newCutoff);
  }
}

function isUrlSchemeChar(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x61 && code <= 0x7a) || // a-z
    (code >= 0x30 && code <= 0x39) || // 0-9
    code === 0x2b || // +
    code === 0x2d || // -
    code === 0x2e // .
  );
}

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAuthorityBoundaryChar(ch: string): boolean {
  return (
    ch === '/' ||
    ch === '?' ||
    ch === '#' ||
    ch === '"' ||
    ch === '`' ||
    ch === '<' ||
    ch === '>' ||
    ch === '\\' ||
    /\s/.test(ch)
  );
}

/** Linear-time URL userinfo redactor (`scheme://user:pass@host` / `scheme://token@host`). */
function redactUrlUserinfoWithCutoff(state: RedactWindowState): void {
  const input = state.text;
  if (!input.includes('://')) return;
  let out = '';
  let cursor = 0;
  let newCutoff = state.cutoff;
  let cutoffLocked = false;
  while (cursor < input.length) {
    const sep = input.indexOf('://', cursor);
    if (sep === -1) {
      out += input.slice(cursor);
      break;
    }
    let schemeStart = sep;
    while (schemeStart > cursor && isUrlSchemeChar(input.charCodeAt(schemeStart - 1))) {
      schemeStart -= 1;
    }
    while (schemeStart < sep && !isAsciiLetter(input.charCodeAt(schemeStart))) {
      schemeStart += 1;
    }
    const hasValidScheme = schemeStart < sep;
    const authStart = sep + 3;
    if (!hasValidScheme || authStart >= input.length) {
      out += input.slice(cursor, authStart);
      cursor = authStart;
      continue;
    }
    let authEnd = authStart;
    let lastAt = -1;
    while (authEnd < input.length && !isAuthorityBoundaryChar(input[authEnd]!)) {
      if (input[authEnd] === '@') {
        lastAt = authEnd;
      }
      authEnd += 1;
    }
    if (lastAt > authStart) {
      const userinfo = input.slice(authStart, lastAt);
      const replacement = userinfo.includes(':') ? '[REDACTED]:[REDACTED]@' : '[REDACTED]@';
      const matchEnd = lastAt + 1;
      const matchLen = matchEnd - authStart;
      out += input.slice(cursor, authStart);
      const outMatchStart = out.length;
      out += replacement;
      if (state.truncated && !cutoffLocked) {
        if (matchEnd <= state.cutoff) {
          newCutoff += replacement.length - matchLen;
        } else if (authStart < state.cutoff) {
          newCutoff = outMatchStart + replacement.length;
          cutoffLocked = true;
        }
      }
      cursor = matchEnd;
    } else {
      out += input.slice(cursor, authStart);
      cursor = authStart;
    }
  }
  state.text = out;
  if (state.truncated) {
    state.cutoff = Math.max(0, newCutoff);
  }
}

function redactSecretPatterns(
  text: string,
  extraSecrets?: readonly (string | undefined)[]
): string {
  const candidates: string[] = [];
  let maxCandidateLen = 0;
  if (safeIsArray(extraSecrets)) {
    let secretsLen = 0;
    try {
      secretsLen = Math.min(extraSecrets.length, 64);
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
        const sanitizedRaw = sanitizeUtf16(secret).replace(/\p{Cc}+/gu, ' ');
        const trimmed = sanitizedRaw.trim();
        if (sanitizedRaw.length >= 6 && sanitizedRaw !== trimmed) {
          candidates.push(sanitizedRaw);
          if (sanitizedRaw.length > maxCandidateLen) maxCandidateLen = sanitizedRaw.length;
        }
        if (trimmed.length >= 6) {
          candidates.push(trimmed);
          if (trimmed.length > maxCandidateLen) maxCandidateLen = trimmed.length;
        }
      }
    }
    candidates.sort((a, b) => b.length - a.length);
  }

  // Normalize leading whitespace/control chars BEFORE bounding, and retain a lookahead tail margin
  // so secrets starting within MAX_REDACT_INPUT_LENGTH are never sliced before redaction while
  // any truncated lookahead tail is discarded even after shrinkage.
  const tailMargin = Math.min(Math.max(MAX_ENV_CREDENTIAL_LENGTH, maxCandidateLen), 16_384);
  const normalized = normalizeRedactInput(text, MAX_REDACT_INPUT_LENGTH + tailMargin);
  const state: RedactWindowState = {
    text: normalized.text,
    cutoff: Math.min(normalized.text.length, MAX_REDACT_INPUT_LENGTH),
    truncated: normalized.truncated,
  };

  for (const secret of candidates) {
    replaceLiteralWithCutoff(state, secret, '[REDACTED]');
  }

  redactUrlUserinfoWithCutoff(state);
  replaceRegexWithCutoff(state, /\b(Bearer|Basic)\s+[^\s"'`,;)}]+/gi, m => `${m[1]!} [REDACTED]`);
  replaceRegexWithCutoff(
    state,
    /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{2,}(?![A-Za-z0-9_-])/g,
    () => '[REDACTED]'
  );
  replaceRegexWithCutoff(state, /\bAIza[0-9A-Za-z_-]{10,}(?![A-Za-z0-9_-])/g, () => '[REDACTED]');
  replaceRegexWithCutoff(
    state,
    /\b(?:sb_secret|sb_publishable|sbp|dos_sk|sk_live|sk_test|pk_live|pk_test)_[A-Za-z0-9_-]+/gi,
    () => '[REDACTED]'
  );
  replaceRegexWithCutoff(
    state,
    /([?&](?:apikey|api_key|access_token|token|secret|key|password)=)[^&\s"'`,;)}]+/gi,
    m => `${m[1]!}[REDACTED]`
  );
  replaceRegexWithCutoff(
    state,
    /(\b(?:x-goog-api-key|google_places_server_key|google_places_api_key|rate_worker_password|rate_worker_broker_secret|x-rate-worker-broker-key|apikey|api_key|x-api-key|next_public_supabase_[a-z_]*key|supabase_[a-z_]*key|password)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}"']+)/gi,
    m => `${m[1]!}[REDACTED]`
  );
  replaceRegexWithCutoff(
    state,
    /(\bauthorization\s*[:=]\s*)(?:bearer\s+|basic\s+)?(?:"[^"]*"|'[^']*'|[^\s,;}"']+)/gi,
    m => `${m[1]!}[REDACTED]`
  );

  const finalLimit = state.truncated
    ? Math.min(state.cutoff, MAX_REDACT_INPUT_LENGTH)
    : MAX_REDACT_INPUT_LENGTH;
  return sliceUtf16WellFormed(state.text, finalLimit).trimEnd();
}

const RESOLVE_ENV_SECRET_KEYS = [
  'GOOGLE_PLACES_SERVER_KEY',
  'GOOGLE_PLACES_API_KEY',
  'SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_URL',
  'RATE_WORKER_PASSWORD',
  'RATE_WORKER_BROKER_SECRET',
  'SUPABASE_SECRET_KEY',
  'SUPABASE_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_PUBLISHABLE_KEY',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
] as const;

const RESOLVE_ENV_SNAPSHOT_KEYS = [
  ...RESOLVE_ENV_SECRET_KEYS,
  'RATE_WORKER_EMAIL',
  'RATE_WORKER_BROKER_URL',
] as const;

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
    for (const key of RESOLVE_ENV_SECRET_KEYS) {
      const value = ownProp(env, key);
      if (typeof value === 'string') {
        extraSecrets.push(value);
        if (key === 'SUPABASE_URL' || key === 'NEXT_PUBLIC_SUPABASE_URL') {
          const trimmed = value.trim();
          const withoutTrailingSlash = stripTrailingSlashes(trimmed);
          if (withoutTrailingSlash.length >= 6 && withoutTrailingSlash !== trimmed) {
            extraSecrets.push(withoutTrailingSlash);
          }
        }
      }
    }
  }
  return extraSecrets;
}

function snapshotResolveEnv(
  env: Record<string, string | undefined>
): Readonly<Record<string, string | undefined>> {
  const snapshot = Object.create(null) as Record<string, string | undefined>;
  for (const key of RESOLVE_ENV_SNAPSHOT_KEYS) {
    const value = readOwnPropStrict(env, key);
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

function snapshotAuditLines(raw: unknown, maxEntries = MAX_AUDIT_ENTRIES): string[] {
  if (!isPlainArray(raw)) return [];
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (let i = 0; i < keys.length && out.length < maxEntries; i += 1) {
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

function isTrustedAuditList(value: unknown): value is readonly string[] {
  return isPlainArray(value) && TRUSTED_AUDIT_LISTS.has(value);
}

export class PartialResolveApplyError extends Error {
  readonly summary: string;
  readonly writtenSoFar: readonly string[];

  constructor(summary: string, writtenSoFar: readonly string[], options?: ErrorOptions) {
    const entries = isTrustedAuditList(writtenSoFar)
      ? writtenSoFar
      : Object.freeze(snapshotAuditLines(writtenSoFar, MAX_AUDIT_ENTRIES));
    const message =
      entries.length > 0 ? `${summary}\nwritten so far:\n  ${entries.join('\n  ')}` : summary;
    if (options !== undefined) {
      super(message, options);
    } else {
      super(message);
    }
    this.name = 'PartialResolveApplyError';
    this.summary = summary;
    this.writtenSoFar = entries;
  }
}

function createInternalPartialResolveApplyError(
  summary: string,
  auditLines: readonly string[]
): PartialResolveApplyError {
  const cleanLines: string[] = [];
  for (let i = 0; i < auditLines.length; i += 1) {
    const line = auditLines[i];
    if (typeof line === 'string' && line.length > 0) {
      cleanLines.push(line);
    }
  }
  const frozen = Object.freeze(cleanLines);
  TRUSTED_AUDIT_LISTS.add(frozen);
  return new PartialResolveApplyError(summary, frozen);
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
    isPartialApply = err instanceof PartialResolveApplyError;
  } catch {
    isPartialApply = false;
  }
  if (!isPartialApply) return null;
  const secrets = collectEnvSecrets(env);
  const partial = err as PartialResolveApplyError;
  const rawSummary = readOwnPropStrict(partial, 'summary');
  const summary = redactSecrets(
    typeof rawSummary === 'string' && rawSummary.length > 0 ? rawSummary : partial,
    secrets
  );
  const rawWritten = readOwnPropStrict(partial, 'writtenSoFar');
  const entries = isTrustedAuditList(rawWritten)
    ? rawWritten
    : snapshotAuditLines(rawWritten, MAX_AUDIT_ENTRIES);
  const writtenSoFar: string[] = [];
  for (const entry of entries) {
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
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const secrets = extraSecrets
    ? [...extraSecrets, ...collectEnvSecrets(env)]
    : collectEnvSecrets(env);
  const redacted = redactSecretPatterns(value, secrets);
  return sliceUtf16WellFormed(redacted, maxUnits).trimEnd();
}

function safeThrownErrorMessage(
  err: unknown,
  extraSecrets?: readonly (string | undefined)[]
): string {
  const env = typeof process !== 'undefined' ? process.env : undefined;
  const secrets = extraSecrets
    ? [...extraSecrets, ...collectEnvSecrets(env)]
    : collectEnvSecrets(env);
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

function parseUnresolvedPlaceRow(raw: Record<string, unknown>, rowIndex: number): PlaceRow {
  const masterId = readOwnSafeString(raw, 'master_id', MAX_ID_LENGTH);
  if (masterId === null) {
    throw new Error(
      `place read failed: PostgREST returned a malformed row at index ${rowIndex} (missing or invalid master_id)`
    );
  }
  const rawGooglePlaceId = ownProp(raw, 'google_place_id');
  if (rawGooglePlaceId !== undefined && rawGooglePlaceId !== null) {
    throw new Error(
      `place read failed: PostgREST returned unexpected non-null google_place_id at index ${rowIndex} for master_id ${masterId}`
    );
  }
  const rawLat = ownProp(raw, 'geo_lat');
  const rawLng = ownProp(raw, 'geo_lng');
  if (!isValidCoordinatePair(rawLat, rawLng)) {
    throw new Error(
      `place read failed: PostgREST returned a malformed row at index ${rowIndex} for master_id ${masterId} (invalid geo_lat or geo_lng)`
    );
  }
  const lat = Object.is(rawLat, -0) ? 0 : (rawLat as number);
  const lng = Object.is(rawLng, -0) ? 0 : (rawLng as number);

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
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Arguments                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export interface ResolveArgs {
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

function validateResolveArgs(args: unknown): ResolveArgs {
  if (!isPlainRecord(args)) {
    throw new Error('resolveGooglePlaceIds requires a plain args object');
  }
  const unsafeArgsKey = hasUnsafeOwnKey(args);
  if (unsafeArgsKey === OWN_PROP_THREW || unsafeArgsKey) {
    throw new Error('resolveGooglePlaceIds args contains an unsafe property key');
  }

  const rawApply = readOwnPropStrict(args, 'apply');
  if (isUnreadableProp(rawApply) || typeof rawApply !== 'boolean') {
    throw new Error('resolveGooglePlaceIds requires args.apply to be a boolean');
  }

  const rawExpect = readOwnPropStrict(args, 'expect');
  if (isUnreadableProp(rawExpect)) {
    throw new Error('resolveGooglePlaceIds received unreadable args.expect');
  }
  if (
    rawExpect !== undefined &&
    (typeof rawExpect !== 'number' ||
      Object.is(rawExpect, -0) ||
      !Number.isSafeInteger(rawExpect) ||
      rawExpect < 0)
  ) {
    throw new Error('resolveGooglePlaceIds requires args.expect to be a non-negative safe integer');
  }
  if (rawApply && rawExpect === undefined) {
    throw new Error('--apply needs --expect <places>');
  }
  if (!rawApply && rawExpect !== undefined) {
    throw new Error('--expect only goes with --apply');
  }

  const rawMaxCalls = readOwnPropStrict(args, 'maxCalls');
  if (isUnreadableProp(rawMaxCalls)) {
    throw new Error('resolveGooglePlaceIds received unreadable args.maxCalls');
  }
  if (
    typeof rawMaxCalls !== 'number' ||
    Object.is(rawMaxCalls, -0) ||
    !Number.isSafeInteger(rawMaxCalls) ||
    rawMaxCalls < 1
  ) {
    throw new Error('resolveGooglePlaceIds requires args.maxCalls to be a positive safe integer');
  }

  const rawOnly = readOwnPropStrict(args, 'only');
  if (isUnreadableProp(rawOnly)) {
    throw new Error('resolveGooglePlaceIds received unreadable args.only');
  }
  let validatedOnly: string[] | undefined;
  if (rawOnly !== undefined) {
    if (!isPlainArray(rawOnly)) {
      throw new Error('resolveGooglePlaceIds requires args.only to be a plain array of model keys');
    }
    let onlyLen: unknown;
    try {
      onlyLen = rawOnly.length;
    } catch {
      throw new Error('resolveGooglePlaceIds received unreadable args.only length');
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

export function parseResolveArgs(argv: readonly string[]): ResolveArgs {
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
      if (value.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(value) || hasLoneSurrogate(value)) {
        throw new Error(
          `${arg} has a value that is too long or holds a control character or lone surrogate`
        );
      }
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
  if (apply && expect === undefined) throw new Error('--apply needs --expect <places>');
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
/* Matching                                                                                   */
/* ------------------------------------------------------------------------------------------ */

export interface PlaceRow {
  readonly masterId: string;
  readonly modelKey: string;
  readonly name: string;
  readonly address: string | null;
  readonly lat: number;
  readonly lng: number;
}

export interface SearchCandidate {
  readonly id: string;
  readonly name: string;
  readonly lat: number;
  readonly lng: number;
}

export type MatchOutcome =
  | { readonly kind: 'matched'; readonly candidate: SearchCandidate; readonly distanceM: number }
  | { readonly kind: 'no-match' }
  | { readonly kind: 'ambiguous'; readonly ids: readonly string[] };

export function distanceMeters(
  a: { readonly lat: number; readonly lng: number },
  b: { readonly lat: number; readonly lng: number }
): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Lower-case, no diacritics, only letters and digits, in tokens. */
export function nameTokens(value: string): string[] {
  return value
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .split(' ')
    .filter(Boolean);
}

/**
 * The names agree when the shorter one's tokens are almost all in the longer one: a branch suffix or a
 * brand prefix on one side does not break the match, a different business does.
 */
export function namesAgree(ours: string, theirs: string): boolean {
  const a = new Set(nameTokens(ours));
  const b = new Set(nameTokens(theirs));
  if (a.size === 0 || b.size === 0) return false;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let shared = 0;
  for (const token of small) if (large.has(token)) shared++;
  return shared / small.size >= 0.75 && shared >= Math.min(2, small.size);
}

export function pickCandidate(
  place: Pick<PlaceRow, 'name' | 'lat' | 'lng'>,
  candidates: readonly SearchCandidate[]
): MatchOutcome {
  const fits = candidates
    .map(candidate => ({ candidate, distanceM: distanceMeters(place, candidate) }))
    .filter(
      ({ candidate, distanceM }) =>
        PLACE_ID_RE.test(candidate.id) &&
        distanceM <= MAX_DISTANCE_M &&
        namesAgree(place.name, candidate.name)
    )
    .sort((x, y) => x.distanceM - y.distanceM);
  const distinct = [...new Set(fits.map(f => f.candidate.id))];
  if (distinct.length === 0) return { kind: 'no-match' };
  if (distinct.length > 1) return { kind: 'ambiguous', ids: distinct };
  const best = fits[0]!;
  return { kind: 'matched', candidate: best.candidate, distanceM: Math.round(best.distanceM) };
}

/* ------------------------------------------------------------------------------------------ */
/* Google Text Search (New)                                                                   */
/* ------------------------------------------------------------------------------------------ */

export class GoogleStopError extends Error {}

export type SearchFn = (place: PlaceRow) => Promise<readonly SearchCandidate[]>;

export interface GoogleSearchOptions {
  /** Minimum spacing in ms between outgoing Google requests (default 120 ms, <= 500 QPM). */
  readonly minIntervalMs?: number;
  /** Backoff waits in ms before retrying HTTP 429 (default [2000, 5000]); throws GoogleStopError once exhausted. */
  readonly retry429DelaysMs?: readonly number[];
  /** Per-request timeout in ms covering headers and body read (default 10_000). */
  readonly timeoutMs?: number;
  /** Clock override for deterministic tests. */
  readonly now?: () => number;
  /** Sleep override for deterministic tests. */
  readonly sleep?: (ms: number) => Promise<void>;
}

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

/** Text Search by name and address, biased to the place; only id, name and location are asked for. */
export function createGoogleSearch(
  key: string,
  fetchImpl: typeof fetch = fetch,
  options: GoogleSearchOptions = {}
): SearchFn {
  const safeKey = validateGooglePlacesApiKey(key);
  const minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_REQUEST_INTERVAL_MS;
  const retry429DelaysMs = options.retry429DelaysMs ?? DEFAULT_RETRY_429_DELAYS_MS;
  const timeoutMs =
    typeof options.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.max(1, Math.min(Math.trunc(options.timeoutMs), SEARCH_TIMEOUT_MS))
      : SEARCH_TIMEOUT_MS;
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

  return async place => {
    if (!isValidCoordinatePair(place.lat, place.lng)) {
      throw new Error('Google Places Text Search requires finite in-range place coordinates');
    }
    const requestLat = Object.is(place.lat, -0) ? 0 : place.lat;
    const requestLng = Object.is(place.lng, -0) ? 0 : place.lng;
    const requestBody = JSON.stringify({
      textQuery: [place.name, place.address].filter(Boolean).join(', '),
      languageCode: 'vi',
      regionCode: 'VN',
      maxResultCount: 5,
      locationBias: {
        circle: {
          center: { latitude: requestLat, longitude: requestLng },
          radius: MAX_DISTANCE_M,
        },
      },
    });
    for (let attempt = 0; ; attempt++) {
      if (attempt === 0) {
        await waitForSlot();
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let retryDelayMs: number | undefined;
      try {
        const response = await fetchImpl(SEARCH_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': safeKey,
            'X-Goog-FieldMask': 'places.id,places.displayName,places.location',
          },
          body: requestBody,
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
        } else if (status === 400) {
          // A deleted, expired or restricted key is answered with 400 (INVALID_ARGUMENT, reason API_KEY_INVALID or
          // API_KEY_EXPIRED), not 401: stop at once too, so such a run cannot end as a green list of failures.
          let detail = '';
          try {
            detail = await readBoundedResponseText(response, {
              maxBytes: MAX_GOOGLE_ERROR_BODY_BYTES,
              signal: controller.signal,
              truncateOnLimit: true,
            });
          } catch (err) {
            if (isAbortError(err) || controller.signal.aborted) {
              throw err;
            }
            detail = '';
          }
          if (/API_KEY_[A-Z_]+|API key (not valid|expired)/i.test(detail)) {
            throw new GoogleStopError('Google answered 400: the API key is invalid or expired');
          }
          throw new Error('Google answered 400');
        } else if (status !== 200) {
          releaseBoundedResponseBody(response);
          throw new Error(`Google answered ${status}`);
        } else {
          if (!isValidOkFlag(response)) {
            releaseBoundedResponseBody(response);
            throw new Error('Google returned an invalid HTTP response');
          }
          const body = await readBoundedJsonValue(response, {
            maxBytes: MAX_GOOGLE_TEXT_SEARCH_BYTES,
            signal: controller.signal,
          });
          if (!isPlainRecord(body)) {
            throw new Error('Google Places Text Search returned non-object JSON payload');
          }
          const hasPlaces = hasOwnStrict(body, 'places');
          if (hasPlaces === OWN_PROP_THREW) {
            throw new Error('Google Places Text Search returned unreadable places field');
          }
          let places: unknown[] = [];
          let placesLength = 0;
          if (hasPlaces) {
            const rawPlaces = readOwnPropStrict(body, 'places');
            if (isUnreadableProp(rawPlaces) || !isPlainArray(rawPlaces)) {
              throw new Error('Google Places Text Search returned non-array places field');
            }
            let rawLength: unknown;
            try {
              rawLength = rawPlaces.length;
            } catch {
              throw new Error('Google Places Text Search returned unreadable places field');
            }
            if (
              typeof rawLength !== 'number' ||
              !Number.isSafeInteger(rawLength) ||
              rawLength < 0 ||
              Object.is(rawLength, -0)
            ) {
              throw new Error('Google Places Text Search returned unreadable places field');
            }
            places = rawPlaces;
            placesLength = rawLength;
          }
          const out: SearchCandidate[] = [];
          for (let i = 0; i < placesLength; i += 1) {
            if (hasOwnStrict(places, String(i)) !== true) continue;
            let raw: unknown;
            try {
              raw = places[i];
            } catch {
              continue;
            }
            if (!isPlainRecord(raw)) continue;
            const rawId = readOwnPropStrict(raw, 'id');
            const rawDisplayName = readOwnPropStrict(raw, 'displayName');
            const rawLocation = readOwnPropStrict(raw, 'location');
            const displayName = isPlainRecord(rawDisplayName) ? rawDisplayName : null;
            const location = isPlainRecord(rawLocation) ? rawLocation : null;
            const nameText = displayName ? readOwnPropStrict(displayName, 'text') : undefined;
            const latitude = location ? readOwnPropStrict(location, 'latitude') : undefined;
            const longitude = location ? readOwnPropStrict(location, 'longitude') : undefined;
            if (
              typeof rawId === 'string' &&
              typeof nameText === 'string' &&
              isValidCoordinatePair(latitude, longitude)
            ) {
              out.push({
                id: rawId,
                name: nameText,
                lat: Object.is(latitude, -0) ? 0 : (latitude as number),
                lng: Object.is(longitude, -0) ? 0 : (longitude as number),
              });
            }
          }
          return out;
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

export interface PlaceIdStore {
  /** Published places with coordinates and no Google place id yet; throws when the column is missing. */
  listUnresolved(only?: readonly string[]): Promise<readonly PlaceRow[]>;
  /** Sets the id only where it is still empty; true when a row changed. */
  setPlaceId(masterId: string, googlePlaceId: string): Promise<boolean>;
}

function replaceLoneSurrogatesWithReplacementChar(value: string): string {
  if (!hasLoneSurrogate(value)) return value;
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

function encodedFilterKeyLength(key: string): number {
  const quoteOverhead = /[,()\s"]/.test(key) ? 6 : 0;
  try {
    return encodeURIComponent(key).length + quoteOverhead;
  } catch {
    try {
      return (
        encodeURIComponent(replaceLoneSurrogatesWithReplacementChar(key)).length + quoteOverhead
      );
    } catch {
      return key.length * 6 + quoteOverhead;
    }
  }
}

/**
 * Splits `model_key` lists for PostgREST `.in('master_products.model_key', ...)` queries by BOTH
 * key count (`<= maxKeys`) and encoded filter length (`<= maxEncodedChars`, counting
 * `encodeURIComponent(key)` plus `%2C` delimiter overhead). Always emits at least 1 key per chunk
 * and deduplicates repeated keys while preserving first-seen order.
 */
export function chunkModelKeysForPostgrestIn(
  keys: readonly string[],
  maxKeys = DB_IN_CHUNK_SIZE,
  maxEncodedChars = MAX_DB_IN_FILTER_ENCODED_CHARS
): string[][] {
  const safeMaxKeys = Number.isSafeInteger(maxKeys) && maxKeys >= 1 ? maxKeys : DB_IN_CHUNK_SIZE;
  const safeMaxEncodedChars =
    Number.isSafeInteger(maxEncodedChars) && maxEncodedChars >= 1
      ? maxEncodedChars
      : MAX_DB_IN_FILTER_ENCODED_CHARS;
  const chunks: string[][] = [];
  const seen = new Set<string>();
  let current: string[] = [];
  let currentEncodedLen = 0;

  for (const key of keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    const encodedLen = encodedFilterKeyLength(key);
    const nextEncodedLen =
      current.length === 0
        ? encodedLen
        : currentEncodedLen + POSTGREST_IN_DELIMITER_ENCODED_CHARS + encodedLen;
    if (
      current.length > 0 &&
      (current.length >= safeMaxKeys || nextEncodedLen > safeMaxEncodedChars)
    ) {
      chunks.push(current);
      current = [key];
      currentEncodedLen = encodedLen;
    } else {
      current.push(key);
      currentEncodedLen = nextEncodedLen;
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

function createSupabasePlaceIdStoreInternal(
  client: RateSupabaseClient,
  extraSecrets?: readonly (string | undefined)[]
): PlaceIdStore {
  return {
    async listUnresolved(only) {
      if (only && only.length === 0) return [];
      const keyChunks: ReadonlyArray<readonly string[] | undefined> = only
        ? chunkModelKeysForPostgrestIn(only)
        : [undefined];
      const byMasterId = new Map<string, PlaceRow>();
      for (const keyChunk of keyChunks) {
        const seenInChunk = new Set<string>();
        for (let pageIndex = 0, from = 0; ; pageIndex += 1, from += PAGE_SIZE) {
          if (pageIndex >= MAX_RESOLVE_PAGES) {
            throw new Error(
              `place read failed: exceeded maximum pagination limit (${MAX_RESOLVE_PAGES} pages)`
            );
          }
          let query: unknown = callClientMethod(client, 'from', 'place_details');
          query = callClientMethod(
            query,
            'select',
            'master_id, address, geo_lat, geo_lng, google_place_id, master_products!inner(model_key, name, status, entity_type)'
          );
          query = callClientMethod(query, 'is', 'google_place_id', null);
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
            const place = parseUnresolvedPlaceRow(parsed.rows[i]!, i);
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
    async setPlaceId(masterId, googlePlaceId) {
      if (!isSafeStringValue(masterId, MAX_ID_LENGTH)) {
        throw new Error('place id write failed: invalid masterId');
      }
      if (typeof googlePlaceId !== 'string' || !PLACE_ID_RE.test(googlePlaceId)) {
        throw new Error('place id write failed: invalid googlePlaceId');
      }
      let query: unknown = callClientMethod(client, 'from', 'place_details');
      query = callClientMethod(query, 'update', { google_place_id: googlePlaceId });
      query = callClientMethod(query, 'eq', 'master_id', masterId);
      query = callClientMethod(query, 'is', 'google_place_id', null);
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

export function createSupabasePlaceIdStore(client: RateSupabaseClient): PlaceIdStore {
  return createSupabasePlaceIdStoreInternal(client);
}

/* ------------------------------------------------------------------------------------------ */
/* The run                                                                                    */
/* ------------------------------------------------------------------------------------------ */

export interface ResolvePlan {
  readonly considered: number;
  readonly searched: number;
  readonly writes: readonly {
    readonly place: PlaceRow;
    readonly googlePlaceId: string;
    readonly distanceM: number;
  }[];
  readonly noMatch: readonly PlaceRow[];
  readonly ambiguous: readonly { readonly place: PlaceRow; readonly ids: readonly string[] }[];
  readonly failed: readonly { readonly place: PlaceRow; readonly reason: string }[];
  readonly stoppedEarly: string | null;
}

export interface ResolveResult {
  readonly dryRun: boolean;
  readonly plan: ResolvePlan;
  readonly written: number;
  readonly skipped: readonly string[];
}

const CONCURRENCY = 4;

async function planResolveInternal(
  store: PlaceIdStore,
  search: SearchFn,
  safeArgs: ResolveArgs,
  extraSecrets?: readonly (string | undefined)[]
): Promise<ResolvePlan> {
  const places = await store.listUnresolved(safeArgs.only);
  if (safeArgs.only) {
    const found = new Set(places.map(p => p.modelKey));
    const unknown = safeArgs.only.filter(key => !found.has(key));
    if (unknown.length > 0) {
      throw new Error(
        `--only names no unresolved published place with coordinates: ${unknown.join(', ')}`
      );
    }
  }
  const writes: Array<ResolvePlan['writes'][number]> = [];
  const noMatch: PlaceRow[] = [];
  const ambiguous: Array<ResolvePlan['ambiguous'][number]> = [];
  const failed: Array<ResolvePlan['failed'][number]> = [];
  let searched = 0;
  let stoppedEarly: string | null = null;
  let next = 0;
  const worker = async (): Promise<void> => {
    while (stoppedEarly === null) {
      const index = next++;
      const place = places[index];
      if (!place) return;
      if (searched >= safeArgs.maxCalls) {
        stoppedEarly = `--max-calls ${safeArgs.maxCalls} reached`;
        return;
      }
      searched++;
      try {
        const outcome = pickCandidate(place, await search(place));
        if (outcome.kind === 'matched') {
          writes.push({ place, googlePlaceId: outcome.candidate.id, distanceM: outcome.distanceM });
        } else if (outcome.kind === 'ambiguous') {
          ambiguous.push({ place, ids: outcome.ids });
        } else {
          noMatch.push(place);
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
  const byKey = <T extends { place: PlaceRow }>(a: T, b: T) =>
    a.place.modelKey.localeCompare(b.place.modelKey);
  return {
    considered: places.length,
    searched,
    writes: writes.sort(byKey),
    noMatch: noMatch.sort((a, b) => a.modelKey.localeCompare(b.modelKey)),
    ambiguous: ambiguous.sort(byKey),
    failed: failed.sort(byKey),
    stoppedEarly,
  };
}

export async function planResolve(
  store: PlaceIdStore,
  search: SearchFn,
  args: ResolveArgs
): Promise<ResolvePlan> {
  const safeArgs = validateResolveArgs(args);
  return planResolveInternal(store, search, safeArgs);
}

async function runResolveInternal(
  store: PlaceIdStore,
  search: SearchFn,
  safeArgs: ResolveArgs,
  extraSecrets?: readonly (string | undefined)[]
): Promise<ResolveResult> {
  const plan = await planResolveInternal(store, search, safeArgs, extraSecrets);
  if (!safeArgs.apply) return { dryRun: true, plan, written: 0, skipped: [] };
  if (plan.stoppedEarly) {
    throw new Error(`the run stopped early (${plan.stoppedEarly}): nothing written`);
  }
  if (safeArgs.expect !== plan.writes.length) {
    throw new Error(
      `--expect ${safeArgs.expect} does not match the ${plan.writes.length} place(s) this run would write: nothing written`
    );
  }
  let written = 0;
  const skipped: string[] = [];
  const done: string[] = [];
  for (const w of plan.writes) {
    try {
      if (await store.setPlaceId(w.place.masterId, w.googlePlaceId)) {
        written++;
        done.push(`${w.place.modelKey}  ${w.googlePlaceId}`);
      } else {
        skipped.push(`${w.place.modelKey} (changed since the plan)`);
      }
    } catch (err) {
      const base = safeThrownErrorMessage(err, extraSecrets);
      const rawSummary = `after ${written} of ${plan.writes.length} place(s) written; stopped at ${w.place.modelKey}: ${base}`;
      const summary = sliceUtf16WellFormed(rawSummary, 500).trimEnd();
      const unconfirmedLine = `UNCONFIRMED (write threw; verify DB): ${w.place.modelKey}  ${w.googlePlaceId}`;
      const auditLines = [...done, unconfirmedLine];
      throw createInternalPartialResolveApplyError(summary, auditLines);
    }
  }
  // Every write refused (for example row-level security stopping the role) must not end as a green
  // "applied: 0": the run did not do what --expect promised.
  if (written === 0 && plan.writes.length > 0) {
    throw new Error(
      `0 of ${plan.writes.length} place(s) were written: every update was refused or the rows changed since the plan`
    );
  }
  return { dryRun: false, plan, written, skipped };
}

export async function runResolve(
  store: PlaceIdStore,
  search: SearchFn,
  args: ResolveArgs
): Promise<ResolveResult> {
  const safeArgs = validateResolveArgs(args);
  return runResolveInternal(store, search, safeArgs);
}

/** Every search of a run failed: no verdict on the places, so the run must not look green. */
export function assertSomeSearchSucceeded(plan: ResolvePlan): void {
  if (plan.searched > 0 && plan.failed.length === plan.searched) {
    throw new Error(`all ${plan.searched} search(es) failed: see the failed lines above`);
  }
}

function batchOnlyPinKeys(
  keys: readonly string[],
  maxKeys = MAX_ONLY_KEYS,
  maxLength = MAX_CLI_ARG_LENGTH
): string[][] {
  const batches: string[][] = [];
  const seen = new Set<string>();
  let current: string[] = [];
  let currentLen = 0;
  for (const key of keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    const nextLen = current.length === 0 ? key.length : currentLen + 1 + key.length;
    if (current.length > 0 && (current.length >= maxKeys || nextLen > maxLength)) {
      batches.push(current);
      current = [key];
      currentLen = key.length;
    } else {
      current.push(key);
      currentLen = nextLen;
    }
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

export function formatResolvePlan(plan: ResolvePlan): string {
  const lines = [
    `places without a Google place id: ${plan.considered}; searched: ${plan.searched}`,
    `to write: ${plan.writes.length}; no match: ${plan.noMatch.length}; ambiguous: ${plan.ambiguous.length}; failed: ${plan.failed.length}`,
  ];
  if (plan.stoppedEarly) lines.push(`STOPPED EARLY: ${plan.stoppedEarly}`);
  for (const w of plan.writes.slice(0, MAX_SAMPLES)) {
    lines.push(`  + ${w.place.modelKey}  ${w.place.name}  ${w.distanceM} m`);
  }
  for (const p of plan.noMatch.slice(0, MAX_SAMPLES))
    lines.push(`  - no match: ${p.modelKey}  ${p.name}`);
  for (const a of plan.ambiguous.slice(0, MAX_SAMPLES)) {
    lines.push(`  ? ambiguous: ${a.place.modelKey}  ${a.place.name}  (${a.ids.length} candidates)`);
  }
  for (const f of plan.failed.slice(0, MAX_SAMPLES)) {
    lines.push(`  ! failed: ${f.place.modelKey}  ${f.reason}`);
  }
  if (plan.writes.length > 0) {
    const batches = batchOnlyPinKeys(plan.writes.map(w => w.place.modelKey));
    if (batches.length === 1) {
      lines.push(`pin these with --only: ${batches[0]!.join(',')}`);
    } else {
      for (let i = 0; i < batches.length; i += 1) {
        lines.push(
          `pin these with --only (batch ${i + 1}/${batches.length}): ${batches[i]!.join(',')}`
        );
      }
    }
  }
  return lines.join('\n');
}

export interface CreateResolveClientOptions {
  readonly createSecretClientFn?: (
    env: Record<string, string | undefined>
  ) => Promise<RateSupabaseClient>;
  readonly createClientFn?: typeof import('@supabase/supabase-js').createClient;
  readonly resolveTargetFn?: typeof resolveBackfillSupabaseTarget;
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
    readonly allowSpaces?: boolean;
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
  if (options.allowSpaces) {
    return value;
  }
  const trimmed = value.trim();
  if (trimmed.length > 0 && /\s/u.test(trimmed)) {
    throw new Error(invalidMsg);
  }
  return trimmed;
}

function readGooglePlacesApiKey(env: unknown): string {
  const safeEnv = validateEnvObject(env);
  const raw = readOwnPropStrict(safeEnv, 'GOOGLE_PLACES_SERVER_KEY');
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

function stripAnsiEscapes(value: string): string {
  let out = '';
  for (let i = 0; i < value.length;) {
    if (value.charCodeAt(i) === 0x1b && i + 1 < value.length && value.charCodeAt(i + 1) === 0x5b) {
      let j = i + 2;
      while (j < value.length) {
        const c = value.charCodeAt(j);
        if ((c >= 0x30 && c <= 0x3f) || (c >= 0x20 && c <= 0x2f)) {
          j += 1;
          continue;
        }
        if (c >= 0x40 && c <= 0x7e) {
          j += 1;
        }
        break;
      }
      out += ' ';
      i = j;
      continue;
    }
    out += value[i]!;
    i += 1;
  }
  return out;
}

function sanitizeRoleForError(rawRole: unknown, secrets: readonly (string | undefined)[]): string {
  if (rawRole === undefined || rawRole === null) {
    return '';
  }
  if (typeof rawRole !== 'string') {
    return '(non-string)';
  }
  const withoutAnsi = stripAnsiEscapes(sanitizeUtf16(rawRole));
  const cleaned = withoutAnsi
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const redacted = redactSecretPatterns(cleaned, secrets);
  return sliceUtf16WellFormed(redacted, MAX_ROLE_ERROR_LENGTH).trim();
}

function readClientAuthObject(rawClient: unknown): object | null {
  if (typeof rawClient !== 'object' || rawClient === null || safeIsArray(rawClient)) {
    return null;
  }
  try {
    let cur: object | null = rawClient;
    while (cur && cur !== Object.prototype) {
      if (objectHasOwn(cur, 'auth')) {
        const desc = Object.getOwnPropertyDescriptor(cur, 'auth');
        if (!desc) return null;
        if (
          (objectHasOwn(desc, 'get') || objectHasOwn(desc, 'set')) &&
          typeof desc.get !== 'function'
        ) {
          return null;
        }
        const authVal = (rawClient as { auth?: unknown }).auth;
        if (typeof authVal !== 'object' || authVal === null || safeIsArray(authVal)) {
          return null;
        }
        return authVal;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The database client: the secret key when the environment has one, else the rate_worker sign-in of
 * the scheduled workflows (publishable key, and the session broker or the worker email and password). `signOut` is a no-op for the
 * secret key.
 */
export async function createResolveClient(
  env: NodeJS.ProcessEnv = process.env,
  options?: CreateResolveClientOptions
): Promise<{ client: RateSupabaseClient; signOut: () => Promise<void> }> {
  const safeEnv = validateEnvObject(env);
  let createSecretClientFn: CreateResolveClientOptions['createSecretClientFn'];
  let createClientFn: CreateResolveClientOptions['createClientFn'];
  let resolveTargetFn: CreateResolveClientOptions['resolveTargetFn'];
  if (options !== undefined) {
    if (!isPlainRecord(options)) {
      throw new Error('createResolveClient options must be a plain object.');
    }
    const unsafeOptKey = hasUnsafeOwnKey(options);
    if (unsafeOptKey === OWN_PROP_THREW || unsafeOptKey) {
      throw new Error('createResolveClient options contains an unsafe property key.');
    }
    createSecretClientFn = readOptionalOwnFunction<
      NonNullable<CreateResolveClientOptions['createSecretClientFn']>
    >(options, 'createSecretClientFn', 'options.createSecretClientFn');
    createClientFn = readOptionalOwnFunction<
      NonNullable<CreateResolveClientOptions['createClientFn']>
    >(options, 'createClientFn', 'options.createClientFn');
    resolveTargetFn = readOptionalOwnFunction<
      NonNullable<CreateResolveClientOptions['resolveTargetFn']>
    >(options, 'resolveTargetFn', 'options.resolveTargetFn');
  }

  const envSnapshot = snapshotResolveEnv(safeEnv);
  scrubRateWorkerBrokerSecret(env);
  const secretKey =
    readEnvVarStrict(envSnapshot, 'SUPABASE_SECRET_KEY', {
      maxLength: MAX_ENV_CREDENTIAL_LENGTH,
    }) || readEnvVarStrict(envSnapshot, 'SUPABASE_KEY', { maxLength: MAX_ENV_CREDENTIAL_LENGTH });
  const rawUrl =
    readEnvVarStrict(envSnapshot, 'SUPABASE_URL', { maxLength: MAX_ENV_CREDENTIAL_LENGTH }) ||
    readEnvVarStrict(envSnapshot, 'NEXT_PUBLIC_SUPABASE_URL', {
      maxLength: MAX_ENV_CREDENTIAL_LENGTH,
    });

  if (secretKey) {
    if (!rawUrl) {
      throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
    }
    const secretEnv: Record<string, string | undefined> = {
      SUPABASE_URL: rawUrl,
      SUPABASE_SECRET_KEY: secretKey,
    };
    const secretFactory = createSecretClientFn ?? createRateSupabaseClientFromEnv;
    let client: RateSupabaseClient;
    try {
      client = await secretFactory(secretEnv);
    } catch (err) {
      throw new Error(redactSecrets(err, [rawUrl, secretKey, ...collectEnvSecrets(envSnapshot)]));
    }
    if (!resolveMethod(client, 'from')) {
      throw new Error('Supabase client method "from" is not available');
    }
    return { client, signOut: async () => undefined };
  }

  // Read only for a rate_worker sign-in: unused broker settings must not stop the secret key.
  const broker = resolveRateWorkerBrokerConfig(envSnapshot);
  const key =
    readEnvVarStrict(envSnapshot, 'SUPABASE_PUBLISHABLE_KEY', {
      maxLength: MAX_ENV_CREDENTIAL_LENGTH,
    }) ||
    readEnvVarStrict(envSnapshot, 'NEXT_PUBLIC_SUPABASE_ANON_KEY', {
      maxLength: MAX_ENV_CREDENTIAL_LENGTH,
    });
  // Not read for a broker sign-in: a stale password must not stop it.
  const email = broker
    ? null
    : readEnvVarStrict(envSnapshot, 'RATE_WORKER_EMAIL', { maxLength: MAX_WORKER_EMAIL_LENGTH });
  const password = broker
    ? null
    : readEnvVarStrict(envSnapshot, 'RATE_WORKER_PASSWORD', {
        maxLength: MAX_ENV_CREDENTIAL_LENGTH,
        allowSpaces: true,
      });
  if (!rawUrl || !key || (!broker && (!email || !password))) {
    throw new Error(
      broker
        ? 'Missing SUPABASE_URL or SUPABASE_PUBLISHABLE_KEY in environment.'
        : MISSING_RESOLVE_ENV_ERROR
    );
  }

  const secrets: Array<string | undefined> = [rawUrl, key, password ?? undefined];
  const getErrorSecrets = () => [...secrets, ...collectEnvSecrets(envSnapshot)];
  const resolveTarget = resolveTargetFn ?? resolveBackfillSupabaseTarget;
  let target: unknown;
  try {
    target = resolveTarget(rawUrl);
  } catch (err) {
    throw new Error(redactSecrets(err, getErrorSecrets()));
  }
  const url = isPlainRecord(target)
    ? readOwnSafeString(target, 'url', MAX_ENV_CREDENTIAL_LENGTH)
    : null;
  if (!url || hasLoneSurrogate(url)) {
    throw new Error('Missing or malformed SUPABASE_URL in environment.');
  }
  if (!secrets.includes(url)) {
    secrets.push(url);
  }

  const clientFactory = createClientFn ?? (await import('@supabase/supabase-js')).createClient;
  let raw: unknown;
  try {
    raw = clientFactory(url, key, { auth: { persistSession: false } });
  } catch (err) {
    throw new Error(
      `Failed to initialize Supabase client: ${redactSecrets(err, getErrorSecrets())}`
    );
  }
  if (!resolveMethod(raw, 'schema')) {
    throw new Error('Supabase client method "schema" is not available');
  }
  const authClient = readClientAuthObject(raw);
  const signInWithPasswordFn = authClient ? resolveMethod(authClient, 'signInWithPassword') : null;
  if (!signInWithPasswordFn) {
    throw new Error('Supabase client method "auth.signInWithPassword" is not available');
  }
  const signOutFn = authClient ? resolveMethod(authClient, 'signOut') : null;
  const safeSignOut = async (): Promise<void> => {
    if (!signOutFn) return;
    try {
      await signOutFn(broker ? BROKER_SIGN_OUT_OPTIONS : undefined);
    } catch {
      // Best-effort sign-out on cleanup.
    }
  };

  let rawAuthResponse: unknown;
  try {
    const pending = broker
      ? signInWithRateWorkerBroker(raw as RateWorkerBrokerAuthClient, broker)
      : signInWithPasswordFn({ email, password });
    rawAuthResponse = (await awaitQueryResult(pending)).raw;
  } catch (err) {
    throw new Error(
      `Sign-in as the rate_worker user failed: ${redactSecrets(err, getErrorSecrets())}`
    );
  }

  if (!isPlainRecord(rawAuthResponse) || hasUnsafeOwnKey(rawAuthResponse) !== false) {
    throw new Error('Sign-in as the rate_worker user failed: malformed auth response');
  }

  const rawError = readOwnPropStrict(rawAuthResponse, 'error');
  if (isUnreadableProp(rawError)) {
    throw new Error('Sign-in as the rate_worker user failed: unreadable auth error');
  }
  if (rawError !== undefined && rawError !== null) {
    const errorMsg = redactSecrets(rawError, getErrorSecrets());
    throw new Error(`Sign-in as the rate_worker user failed: ${errorMsg}`);
  }

  const rawData = readOwnPropStrict(rawAuthResponse, 'data');
  if (isUnreadableProp(rawData) || !isPlainRecord(rawData) || hasUnsafeOwnKey(rawData) !== false) {
    throw new Error('Sign-in as the rate_worker user failed: malformed auth response');
  }

  const rawSession = readOwnPropStrict(rawData, 'session');
  if (isUnreadableProp(rawSession)) {
    throw new Error('Sign-in as the rate_worker user failed: unreadable session');
  }
  if (rawSession === null || rawSession === undefined) {
    throw new Error('Sign-in as the rate_worker user failed: no session');
  }
  if (!isPlainRecord(rawSession) || hasUnsafeOwnKey(rawSession) !== false) {
    throw new Error('Sign-in as the rate_worker user failed: malformed session');
  }

  const rawUser = readOwnPropStrict(rawData, 'user');
  if (isUnreadableProp(rawUser)) {
    await safeSignOut();
    throw new Error('Sign-in as the rate_worker user failed: unreadable user');
  }
  if (
    rawUser !== null &&
    rawUser !== undefined &&
    (!isPlainRecord(rawUser) || hasUnsafeOwnKey(rawUser) !== false)
  ) {
    await safeSignOut();
    throw new Error('Sign-in as the rate_worker user failed: malformed user');
  }

  const rawRole = isPlainRecord(rawUser) ? readOwnPropStrict(rawUser, 'role') : undefined;
  if (isUnreadableProp(rawRole)) {
    await safeSignOut();
    throw new Error('Sign-in as the rate_worker user failed: unreadable user role');
  }

  const isWorkerRole =
    typeof rawRole === 'string' &&
    !/[\p{Cc}\p{Cf}]/u.test(rawRole) &&
    !hasLoneSurrogate(rawRole) &&
    rawRole.trim() === 'rate_worker';
  if (!isWorkerRole) {
    await safeSignOut();
    const safeRole = sanitizeRoleForError(rawRole, getErrorSecrets());
    throw new Error(`The signed-in user has role '${safeRole}', not rate_worker; refusing to run.`);
  }

  let scopedClient: RateSupabaseClient;
  try {
    scopedClient = scopeSupabaseToRate(raw as Parameters<typeof scopeSupabaseToRate>[0]);
  } catch (err) {
    await safeSignOut();
    throw new Error(`Failed to scope Supabase client: ${redactSecrets(err, getErrorSecrets())}`);
  }
  if (!resolveMethod(scopedClient, 'from')) {
    await safeSignOut();
    throw new Error('Supabase client method "from" is not available');
  }
  return {
    client: scopedClient,
    signOut: safeSignOut,
  };
}

export interface ResolveGooglePlaceIdsOptions {
  readonly createResolveClientFn?: (
    env: NodeJS.ProcessEnv
  ) => Promise<{ client: RateSupabaseClient; signOut: () => Promise<void> }>;
  readonly createSearchFn?: (key: string) => SearchFn;
}

export async function resolveGooglePlaceIds(
  args: ResolveArgs,
  env: NodeJS.ProcessEnv = process.env,
  options?: ResolveGooglePlaceIdsOptions
): Promise<ResolveResult> {
  const safeArgs = validateResolveArgs(args);

  let createResolveClientFn: ResolveGooglePlaceIdsOptions['createResolveClientFn'];
  let createSearchFn: ResolveGooglePlaceIdsOptions['createSearchFn'];
  if (options !== undefined) {
    if (!isPlainRecord(options)) {
      throw new Error('resolveGooglePlaceIds options must be a plain object.');
    }
    const unsafeOptKey = hasUnsafeOwnKey(options);
    if (unsafeOptKey === OWN_PROP_THREW || unsafeOptKey) {
      throw new Error('resolveGooglePlaceIds options contains an unsafe property key.');
    }
    createResolveClientFn = readOptionalOwnFunction<
      NonNullable<ResolveGooglePlaceIdsOptions['createResolveClientFn']>
    >(options, 'createResolveClientFn', 'options.createResolveClientFn');
    createSearchFn = readOptionalOwnFunction<
      NonNullable<ResolveGooglePlaceIdsOptions['createSearchFn']>
    >(options, 'createSearchFn', 'options.createSearchFn');
  }

  const safeEnv = validateEnvObject(env);
  const envSnapshot = snapshotResolveEnv(safeEnv);
  scrubRateWorkerBrokerSecret(env);
  const key = readGooglePlacesApiKey(envSnapshot);
  const runSecrets = collectEnvSecrets(envSnapshot);
  if (!runSecrets.includes(key)) {
    runSecrets.push(key);
  }

  let client: RateSupabaseClient;
  let signOut: () => Promise<void> = async () => undefined;
  try {
    const resolved = await (createResolveClientFn ?? createResolveClient)(envSnapshot);
    if (!isPlainRecord(resolved)) {
      throw new Error('createResolveClient returned a malformed client result');
    }
    const rawSignOut = readOwnPropStrict(resolved, 'signOut');
    if (typeof rawSignOut === 'function') {
      signOut = rawSignOut as () => Promise<void>;
    }
    const rawClient = readOwnPropStrict(resolved, 'client');
    if (!resolveMethod(rawClient, 'from')) {
      throw new Error('Supabase client method "from" is not available');
    }
    client = rawClient as RateSupabaseClient;
  } catch (err) {
    try {
      await signOut();
    } catch {
      // Best-effort cleanup.
    }
    throw new Error(redactSecrets(err, runSecrets));
  }

  const store = createSupabasePlaceIdStoreInternal(client, runSecrets);
  try {
    const search = (createSearchFn ?? createGoogleSearch)(key);
    return await runResolveInternal(store, search, safeArgs, runSecrets);
  } catch (err) {
    let isPartialApply = false;
    try {
      isPartialApply = err instanceof PartialResolveApplyError;
    } catch {
      isPartialApply = false;
    }
    if (isPartialApply) {
      const partial = err as PartialResolveApplyError;
      const rawSummary = readOwnPropStrict(partial, 'summary');
      const redactedSummary = redactSecrets(
        typeof rawSummary === 'string' && rawSummary.length > 0 ? rawSummary : partial,
        runSecrets
      );
      const rawWritten = readOwnPropStrict(partial, 'writtenSoFar');
      const isTrusted = isTrustedAuditList(rawWritten);
      const entries = isTrusted ? rawWritten : snapshotAuditLines(rawWritten, MAX_AUDIT_ENTRIES);
      const redactedAudit: string[] = [];
      for (const entry of entries) {
        const cleaned = redactAuditLine(entry, runSecrets);
        if (cleaned.length > 0) {
          redactedAudit.push(cleaned);
        }
      }
      if (isTrusted) {
        throw createInternalPartialResolveApplyError(redactedSummary, redactedAudit);
      }
      throw new PartialResolveApplyError(redactedSummary, redactedAudit);
    }
    throw new Error(redactSecrets(err, runSecrets));
  } finally {
    try {
      await signOut();
    } catch {
      // Best-effort sign-out on cleanup.
    }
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

export function loadDotenv(
  configFn: (options?: { path?: string; quiet?: boolean }) => unknown = dotenv.config
): void {
  if (typeof configFn !== 'function') return;
  for (const options of [{ quiet: true }, { path: '../../.env', quiet: true }]) {
    try {
      configFn(options);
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
  if (
    typeof stream !== 'object' ||
    stream === null ||
    typeof stream.write !== 'function' ||
    typeof stream.once !== 'function'
  ) {
    return;
  }

  let keys: string[];
  try {
    keys = Object.keys(lines);
  } catch {
    return;
  }
  const validLines: string[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!/^(?:0|[1-9]\d*)$/.test(key)) continue;
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index >= 0xffff_ffff) continue;
    const line = readOwnArrayElementStrict(lines, index);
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
    if (typeof stream.on === 'function') {
      stream.on('error', onStreamError);
    } else {
      stream.once('error', onStreamError);
    }
    stream.once('close', onStreamClose);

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
  void (async () => {
    loadDotenv();
    const rawArgv =
      typeof process !== 'undefined' && isPlainArray(process.argv) ? process.argv : [];
    const args = parseResolveArgs(rawArgv.slice(2));
    const result = await resolveGooglePlaceIds(args);
    process.stdout.write(`${formatResolvePlan(result.plan)}\n`);
    assertSomeSearchSucceeded(result.plan);
    if (result.dryRun) {
      process.stdout.write(
        `dry run: nothing written; to apply: --apply --expect ${result.plan.writes.length}\n`
      );
    } else {
      process.stdout.write(
        `applied: ${result.written} place(s) changed${result.skipped.length ? `; skipped ${result.skipped.join('; ')}` : ''}\n`
      );
    }
  })().catch(async (err: unknown) => {
    try {
      const env = typeof process !== 'undefined' ? process.env : undefined;
      const partialAudit = extractPartialApplyAudit(err, env);
      if (partialAudit !== null && partialAudit.writtenSoFar.length > 0) {
        // Flush every completed write record (and the unconfirmed in-flight row,
        // even when written === 0) to stderr with backpressure handling so piped
        // log collectors never lose recovery records on exit.
        await writeAuditLinesToStderr(partialAudit.writtenSoFar);
        logger.error('resolve-google-place-ids.fatal', `Run failed: ${partialAudit.summary}`);
      } else {
        logger.error(
          'resolve-google-place-ids.fatal',
          `Run failed: ${formatErrorMessage(err, env)}`
        );
      }
    } catch {
      // Never allow fatal error logging failure to trigger an unhandled rejection.
    }
    process.exitCode = 1;
  });
}
