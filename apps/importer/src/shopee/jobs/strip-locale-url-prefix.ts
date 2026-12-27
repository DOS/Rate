/**
 * Strips the locale prefix from own-site URLs stored in two tables (DOS/Rate#3114, tooling for
 * DOS/Rate#2392). rate.vn keeps one URL per page and the locale in a cookie, so a stored
 * `https://rate.vn/vi/chains/starbucks` should read `https://rate.vn/chains/starbucks`. Rate
 * Services runs no ad-hoc SQL; every Production write goes through a guarded job like this one.
 *
 * What it reads: `expert_citations.source_url` (unique) and `item_relations.source_url`. A row
 * is affected only when its URL starts with `http://` or `https://`, then exactly the host
 * `rate.vn` or `www.rate.vn`, then a leading path segment that is `/vi`, `/en` or `/cs`
 * (lower case, ending at `/`, `?`, `#` or the end). Only that one segment goes: `/vi/x?y#z`
 * becomes `/x?y#z`, `/cs#z` becomes `/#z`, scheme, host, query and fragment stay as they are.
 * Any other host (`rate.vn.example.com`, `rate.vn@host`, another site) and any other path is
 * never read as affected and never written.
 *
 * - Dry run is the default: one line per affected row (table, id, column, old, new) and a total.
 *   A row whose new URL would break the table's unique key (an `expert_citations` row whose new
 *   `source_url` another row already holds, or that another planned row also produces) is
 *   BLOCKED with the reason and never written.
 * - `--apply --expect <n>`: n is the number of rows the plan changes; the job stops before any
 *   write unless it matches and nothing is blocked. Every update repeats `id` and the old URL as
 *   conditions, so a row that changed since the read is skipped and reported (never overwritten);
 *   the run then fails after the other rows with the skipped ids listed.
 * - Before the first write a JSON snapshot (`strip-locale-url-prefix-<timestamp>.json` in
 *   `--snapshot-dir`, default `purge-backup`, never overwritten, read back and compared) holds
 *   every planned row with its old and new URL. When it cannot be written and verified nothing
 *   is changed.
 * - `--revert <snapshot>` prints the reverse plan (nothing written). `--revert <snapshot> --apply
 *   --expect <n>` restores the old URLs, each row only while it still holds the new URL, with the
 *   same unique-key check. A snapshot whose new URL is not exactly the old URL with its prefix
 *   stripped is refused, so an edited snapshot cannot write an arbitrary URL.
 *
 * It writes one column of one row per statement (the URL column), nothing else, and creates or
 * deletes no row. Database triggers still run on that update: updated_at moves, and
 * expert_citations_before_write re-checks item_id against the master product (an inconsistent
 * row raises and the run stops, reporting how far it got).
 *
 * Usage (from apps/importer, with the target database's env loaded; service role key):
 *   pnpm exec tsx src/shopee/jobs/strip-locale-url-prefix.ts
 *   pnpm exec tsx src/shopee/jobs/strip-locale-url-prefix.ts --apply --expect <n> [--plan-hash <sha256-hex>] [--snapshot-dir <dir>]
 *   ... --only <table:id,...>   Plans only these rows (the dry run prints the list to paste); a row that does not exist fails. Not with --revert.
 *   pnpm exec tsx src/shopee/jobs/strip-locale-url-prefix.ts --revert <snapshot.json>
 *   pnpm exec tsx src/shopee/jobs/strip-locale-url-prefix.ts --revert <snapshot.json> --apply --expect <n> [--plan-hash <sha256-hex>]
 *
 * Unknown, repeated or `--flag=value` arguments fail.
 */
import { constants as fsConstants, realpathSync } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { createImporterLogger } from '../logger.js';
import { assertOnlyKnown, normalizeOnlyList, onlyHint, parseOnlyList } from '../only-filter.js';
import { assertPlanHashMatch, computePlanHash, parsePlanHash } from '../plan-hash.js';
import type { RateSupabaseClient } from '../types.js';
import {
  DEFAULT_SNAPSHOT_DIR,
  createRateSupabaseClientFromEnv,
  describeDbError,
} from './rekey-previous-slugs.js';

const logger = createImporterLogger('StripLocaleUrlPrefixJob');
const MAX_CLI_ARG_LENGTH = 65_536;
const MAX_CLI_ARGV_LENGTH = 1024;
const MAX_PATH_ARG_LENGTH = 1024;
const MAX_MODULE_URL_LENGTH = 4096;
const MAX_ENV_CREDENTIAL_LENGTH = 4096;
const MAX_REDACT_INPUT_LENGTH = 16_384;
const MAX_REDACT_SCAN_LENGTH = 256 * 1024;
const MAX_RECOVERY_ERROR_LENGTH = 480;
const MAX_RECOVERY_SNAPSHOT_LABEL_LENGTH = 96;
const MAX_SNAPSHOT_CREATED_AT_LENGTH = 128;
export const MAX_SNAPSHOT_FILE_BYTES = 16 * 1024 * 1024;
const PAGE_SIZE = 500;
/** Rows read per table; more than this and the job stops instead of planning on a partial read. */
const MAX_ROWS_PER_TABLE = 20_000;
/** Hard upper bound on PostgREST pages per table (MAX_ROWS_PER_TABLE plus a terminating page). */
export const MAX_STRIP_PAGES = Math.ceil(MAX_ROWS_PER_TABLE / PAGE_SIZE) + 1;
const MAX_SNAPSHOT_ROWS = 5_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const OWN_PROP_THREW = Symbol('strip-locale-own-prop-threw');
const UNSAFE_OWN_KEYS = ['__proto__', 'constructor', 'prototype'] as const;
const ENV_SECRET_KEYS = [
  'SUPABASE_SECRET_KEY',
  'SUPABASE_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_PUBLISHABLE_KEY',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_URL',
] as const;

class UnsafeFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeFileError';
  }
}

function safeIsArray(value: unknown): value is unknown[] {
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
    return !Object.hasOwn(value, '__proto__');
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      return false;
    }
    return !Object.hasOwn(value, '__proto__');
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
    if (!Object.hasOwn(record, key)) return undefined;
    const desc = Object.getOwnPropertyDescriptor(record, key);
    if (!desc) return OWN_PROP_THREW;
    if (
      (Object.hasOwn(desc, 'get') || Object.hasOwn(desc, 'set')) &&
      typeof desc.get !== 'function'
    ) {
      return OWN_PROP_THREW;
    }
    return (record as Record<string, unknown>)[key];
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

function isEnvRecord(value: unknown): value is Record<string, string | undefined> {
  if (typeof process !== 'undefined' && value === process.env) {
    try {
      Reflect.ownKeys(value);
      return true;
    } catch {
      return false;
    }
  }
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

function validateEnvObject(env: unknown, caller: string): Record<string, string | undefined> {
  if (!isEnvRecord(env)) {
    throw new Error(`${caller}: env must be a plain object`);
  }
  return env;
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isUrlSchemeChar(code: number): boolean {
  return (
    isAsciiAlpha(code) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2b ||
    code === 0x2d ||
    code === 0x2e
  );
}

function redactUrlUserinfo(text: string): string {
  if (!text.includes('://')) return text;
  let out = '';
  let cursor = 0;
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const sepIdx = text.indexOf('://', searchFrom);
    if (sepIdx === -1) break;
    const minSchemeStart = Math.max(cursor, sepIdx - 32);
    let schemeStart = sepIdx;
    while (schemeStart > minSchemeStart && isUrlSchemeChar(text.charCodeAt(schemeStart - 1))) {
      schemeStart -= 1;
    }
    while (schemeStart < sepIdx && !isAsciiAlpha(text.charCodeAt(schemeStart))) {
      schemeStart += 1;
    }
    const authorityStart = sepIdx + 3;
    if (schemeStart === sepIdx) {
      searchFrom = authorityStart;
      continue;
    }
    let pos = authorityStart;
    let lastAt = -1;
    while (pos < text.length) {
      if (text.startsWith('[REDACTED]', pos)) {
        pos += '[REDACTED]'.length;
        continue;
      }
      const ch = text[pos]!;
      if (ch === ':' && text[pos + 1] === '/' && text[pos + 2] === '/') {
        break;
      }
      if (
        ch === '/' ||
        ch === '?' ||
        ch === '#' ||
        ch === '"' ||
        ch === '`' ||
        ch === '[' ||
        ch === ']' ||
        ch === '<' ||
        ch === '>' ||
        ch === '{' ||
        ch === '}' ||
        ch === '|' ||
        ch === '\\' ||
        /\s/u.test(ch)
      ) {
        break;
      }
      if (ch === '@') {
        lastAt = pos;
      }
      pos += 1;
    }
    if (lastAt > authorityStart) {
      const userinfo = text.slice(authorityStart, lastAt);
      const replacement = userinfo.includes(':') ? '[REDACTED]:[REDACTED]' : '[REDACTED]';
      out += text.slice(cursor, authorityStart) + replacement;
      cursor = lastAt;
    }
    searchFrom = Math.max(authorityStart, pos);
  }
  return cursor === 0 ? text : out + text.slice(cursor);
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

function redactCandidatesWithLimit(
  input: string,
  candidates: readonly string[],
  safeLimit: number | null
): { readonly text: string; readonly limit: number } {
  let current = input;
  let limit = safeLimit ?? current.length;
  for (const secret of candidates) {
    if (!secret) continue;
    let pos = 0;
    let next = '';
    let nextLimit = limit;
    let found = false;
    while (pos < current.length) {
      const idx = current.indexOf(secret, pos);
      if (idx === -1) {
        next += current.slice(pos);
        break;
      }
      found = true;
      next += `${current.slice(pos, idx)}[REDACTED]`;
      const matchEnd = idx + secret.length;
      if (safeLimit !== null) {
        if (matchEnd <= limit) {
          nextLimit += '[REDACTED]'.length - secret.length;
        } else if (idx < limit) {
          nextLimit = next.length;
        }
      }
      pos = matchEnd;
    }
    if (found) {
      current = next;
      limit = safeLimit !== null ? Math.max(0, nextLimit) : current.length;
    }
  }
  return { text: current, limit };
}

export function redactSecretPatterns(
  text: string,
  extraSecrets?: readonly (string | undefined)[]
): string {
  const input = typeof text === 'string' ? text : '';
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
        secret = Object.hasOwn(extraSecrets, i) ? extraSecrets[i] : undefined;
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

  const dropMargin = Math.max(MAX_ENV_CREDENTIAL_LENGTH, maxCandidateLength, 64);
  const scanLimit = MAX_REDACT_SCAN_LENGTH + dropMargin;
  const normalized = normalizeForRedaction(input, scanLimit);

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
    )
    .replace(
      /(\b(?:apikey|api_key|x-api-key|next_public_supabase_[a-z_]*key|supabase_[a-z_]*key|password)["']?\s*[:=]\s*)(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s,;}"']+)/gi,
      '$1[REDACTED]'
    )
    .replace(
      /(\bauthorization["']?\s*[:=]\s*)(?:bearer\s+|basic\s+)?(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s,;}"']+)/gi,
      '$1[REDACTED]'
    );

  if (normalized.truncated) {
    const suffix = ' [truncated]';
    const trimmed = truncateUtf16Safe(redacted, MAX_REDACT_INPUT_LENGTH - suffix.length).trimEnd();
    return trimmed ? `${trimmed}${suffix}` : '[truncated]';
  }
  return truncateUtf16Safe(redacted, MAX_REDACT_INPUT_LENGTH).trimEnd();
}

function appendEnvSecretVariants(
  target: Array<string | undefined>,
  key: string,
  value: string
): void {
  appendArrayElement(target, value);
  if (key === 'SUPABASE_URL' || key === 'NEXT_PUBLIC_SUPABASE_URL') {
    const trimmed = value.trim();
    const withoutTrailingSlash = trimmed.replace(/\/+$/, '');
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
    for (const key of ENV_SECRET_KEYS) {
      const value = readOwnPropStrict(env, key);
      if (typeof value === 'string') {
        appendEnvSecretVariants(extraSecrets, key, value);
      }
    }
  }
  return extraSecrets;
}

function extractRawErrorText(raw: unknown): string {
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
        (Object.hasOwn(desc, 'get') || Object.hasOwn(desc, 'set')) &&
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
  }
  try {
    return String(raw);
  } catch {
    return 'unknown error';
  }
}

function mergeWithProcessEnvSecrets(
  extraSecrets?: readonly (string | undefined)[]
): Array<string | undefined> {
  const combined = collectEnvSecrets(typeof process !== 'undefined' ? process.env : undefined);
  if (safeIsArray(extraSecrets)) {
    let len = 0;
    try {
      len = Math.min(extraSecrets.length, 64);
    } catch {
      len = 0;
    }
    for (let i = 0; i < len; i += 1) {
      try {
        if (Object.hasOwn(extraSecrets, i)) {
          appendArrayElement(combined, extraSecrets[i]);
        }
      } catch {
        // Ignore unreadable extra secret entries.
      }
    }
  }
  return combined;
}

function formatBoundedSnapshotPath(snapshotPath: string | undefined): string {
  if (!snapshotPath) return 'none';
  const clean = stripLoneSurrogates(snapshotPath)
    .replace(/\p{Cc}+/gu, ' ')
    .trim();
  if (!clean) return 'none';
  if (clean.length <= MAX_RECOVERY_SNAPSHOT_LABEL_LENGTH) return clean;
  const base = path.basename(clean);
  if (base && base.length + 4 <= MAX_RECOVERY_SNAPSHOT_LABEL_LENGTH) {
    return `.../${base}`;
  }
  const tailBudget = MAX_RECOVERY_SNAPSHOT_LABEL_LENGTH - 3;
  return `...${truncateUtf16Safe(stripLoneSurrogates(clean.slice(-tailBudget)), tailBudget)}`;
}

function formatBoundedPartialFailure(problems: readonly string[], recoverySuffix: string): string {
  const joined = problems.join(' | ');
  const problemBudget = Math.max(80, MAX_RECOVERY_ERROR_LENGTH - recoverySuffix.length);
  if (joined.length <= problemBudget) {
    return `${joined}${recoverySuffix}`;
  }
  const boundedProblems = `${truncateUtf16Safe(joined, problemBudget - 3).trimEnd()}...`;
  return `${boundedProblems}${recoverySuffix}`;
}

function redactErrorText(
  raw: unknown,
  extraSecrets?: readonly (string | undefined)[],
  maxUnits = 500
): string {
  const redacted = redactSecretPatterns(extractRawErrorText(raw), extraSecrets);
  if (redacted.length <= maxUnits) {
    return redacted.trimEnd() || 'unknown error';
  }
  const noteMarkers = [' (changed so far: ', ' (restored so far: '];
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
    return `${boundedHead}${boundedNote}`.trimEnd() || 'unknown error';
  }
  return truncateUtf16Safe(redacted, maxUnits).trimEnd() || 'unknown error';
}

export function formatErrorMessage(
  err: unknown,
  env: unknown = typeof process !== 'undefined' ? process.env : undefined
): string {
  return redactErrorText(err, collectEnvSecrets(env));
}

function safeErrorMessage(
  err: unknown,
  envOrSecrets: unknown = typeof process !== 'undefined' ? process.env : undefined
): string {
  if (safeIsArray(envOrSecrets)) {
    return redactErrorText(
      err,
      mergeWithProcessEnvSecrets(envOrSecrets as readonly (string | undefined)[])
    );
  }
  return formatErrorMessage(err, envOrSecrets);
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

function isErrnoCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && readOwnPropStrict(err, 'code') === code;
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
  const segments = rest.split(path.sep).filter(seg => seg.length > 0);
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
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = 65_536;
    while (true) {
      const remaining = maxBytes - total + 1;
      const toRead = Math.min(chunkSize, remaining);
      const buf = Buffer.allocUnsafe(toRead);
      const readResult = await handle.read(buf, 0, toRead, null);
      const bytesRead =
        typeof readResult === 'object' && readResult !== null
          ? readOwnPropStrict(readResult, 'bytesRead')
          : undefined;
      if (
        bytesRead === OWN_PROP_THREW ||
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
          'strip.file_close',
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
      'strip.file_cleanup',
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
        'strip.file_cleanup',
        `Skipped cleanup of ${label} ${filePath}: file identity (dev/ino) no longer matches created file`
      );
      return;
    }
    await unlinkFn(filePath);
  } catch (cleanupErr) {
    if (!isErrnoCode(cleanupErr, 'ENOENT')) {
      logger.warn(
        'strip.file_cleanup',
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
          ? readOwnPropStrict(writeResult, 'bytesWritten')
          : undefined;
      if (
        bytesWritten === OWN_PROP_THREW ||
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
          'strip.file_close',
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

export function validateSafePathArg(value: unknown, flagName: string): string {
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
      `${flagName} must be a non-empty path without control characters or lone surrogates (max ${MAX_PATH_ARG_LENGTH} chars)`
    );
  }
  if (value === '..' || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(value)) {
    throw new Error(`${flagName} must not contain path traversal segments (..)`);
  }
  return value;
}

function validateSnapshotCreatedAt(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('createdAt must be a non-empty ISO timestamp string');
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
  if (/[\\/]/.test(value) || value.includes('..') || !ISO_TIMESTAMP_PATTERN.test(value)) {
    throw new Error(`createdAt must be a valid ISO timestamp, got ${JSON.stringify(value)}`);
  }
  if (Number.isNaN(Date.parse(value))) {
    throw new Error(`createdAt is not a parseable timestamp: ${JSON.stringify(value)}`);
  }
  return value;
}

function readDenseStrings(raw: unknown, label: string, maxLength: number): string[] {
  if (!safeIsArray(raw)) {
    throw new Error(`${label} must be an array of strings`);
  }
  let rawLength: unknown;
  try {
    rawLength = raw.length;
  } catch {
    throw new Error(`${label} length could not be read`);
  }
  if (
    typeof rawLength !== 'number' ||
    !Number.isSafeInteger(rawLength) ||
    rawLength < 0 ||
    rawLength > maxLength
  ) {
    throw new Error(`${label} length is invalid or exceeds bounds`);
  }
  const out: string[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    const indexKey = String(i);
    const present = hasOwnStrict(raw, indexKey);
    if (present === OWN_PROP_THREW) {
      throw new Error(`${label}[${i}] could not be read`);
    }
    if (!present) {
      throw new Error(`${label} must not contain sparse holes (index ${i})`);
    }
    const item = readOwnPropStrict(raw, indexKey);
    if (item === OWN_PROP_THREW) {
      throw new Error(`${label}[${i}] could not be read`);
    }
    if (typeof item !== 'string') {
      throw new Error(`${label}[${i}] must be a string`);
    }
    out.push(item);
  }
  return out;
}

function resolveStoreMethod(store: object, methodName: string): boolean {
  try {
    let cur: object | null = store;
    while (cur && cur !== Object.prototype) {
      if (Object.hasOwn(cur, methodName)) {
        const desc = Object.getOwnPropertyDescriptor(cur, methodName);
        if (!desc) return false;
        if (
          (Object.hasOwn(desc, 'get') || Object.hasOwn(desc, 'set')) &&
          typeof desc.get !== 'function'
        ) {
          return false;
        }
        return typeof (store as Record<string, unknown>)[methodName] === 'function';
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return false;
  } catch {
    return false;
  }
}

function validateStripStore(
  store: unknown,
  requiredMethods: readonly (keyof StripStore)[],
  caller: string
): StripStore {
  if (typeof store !== 'object' || store === null || safeIsArray(store)) {
    throw new Error(`${caller}: store must be an object`);
  }
  try {
    Object.getPrototypeOf(store);
  } catch {
    throw new Error(`${caller}: store is unreadable`);
  }
  for (const method of requiredMethods) {
    if (!resolveStoreMethod(store, method)) {
      throw new Error(`${caller}: store.${method} must be a function`);
    }
  }
  return store as StripStore;
}

function safeIsValidDate(value: unknown): value is Date {
  try {
    return value instanceof Date && Number.isFinite(value.getTime());
  } catch {
    return false;
  }
}

/** The columns the job may read and write: an allow list, never taken from input. */
export const URL_TARGETS = [
  { table: 'expert_citations', column: 'source_url', uniqueUrl: true },
  { table: 'item_relations', column: 'source_url', uniqueUrl: false },
] as const;
export type UrlTarget = (typeof URL_TARGETS)[number];
export type UrlTable = UrlTarget['table'];

/* ------------------------------------------------------------------------------------------ */
/* The URL rule                                                                               */
/* ------------------------------------------------------------------------------------------ */

const OWN_URL = /^(https?:\/\/(?:www\.)?rate\.vn)\/([a-z]{2})(?=[/?#]|$)([\s\S]*)$/i;
const LOCALES: ReadonlySet<string> = new Set(['vi', 'en', 'cs']);

/**
 * The URL without its leading locale segment, or null when it is not an own-site URL with one.
 * The host is matched in full (`rate.vn.evil.com` and `rate.vn@evil.com` never match: a `/` must
 * follow the host) and the locale must be exactly `vi`, `en` or `cs`.
 */
export function stripLocalePrefix(url: string): string | null {
  if (typeof url !== 'string' || /\p{Cc}/u.test(url) || hasLoneSurrogate(url)) {
    return null;
  }
  const match = OWN_URL.exec(url);
  if (!match || !LOCALES.has(match[2]!)) return null;
  const rest = match[3]!;
  return `${match[1]}${rest.startsWith('/') ? rest : `/${rest}`}`;
}

/* ------------------------------------------------------------------------------------------ */
/* Arguments                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export interface StripArgs {
  readonly apply: boolean;
  readonly expect?: number;
  readonly planHash?: string;
  /**
   * Plans only these rows, each named `<table>:<id>` (`expert_citations:…`, `item_relations:…`)
   * exactly as the dry run printed them; these rows carry no model_key. Not with `--revert`.
   */
  readonly only?: readonly string[];
  readonly snapshotDir?: string;
  readonly revert?: string;
}

export function parseStripArgs(argv: readonly string[]): StripArgs {
  const args = readDenseStrings(argv, 'argv', MAX_CLI_ARGV_LENGTH);
  let apply = false;
  const values = new Map<string, string>();
  const valued = new Set(['--expect', '--plan-hash', '--snapshot-dir', '--revert', '--only']);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--apply') {
      if (apply) throw new Error('--apply is repeated');
      apply = true;
    } else if (valued.has(arg)) {
      const value = args[i + 1];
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
  const expectRaw = values.get('--expect');
  let expect: number | undefined;
  if (expectRaw !== undefined) {
    if (!/^\d+$/.test(expectRaw) || !Number.isSafeInteger(Number(expectRaw))) {
      throw new Error(`--expect needs a whole number, got ${JSON.stringify(expectRaw)}`);
    }
    expect = Number(expectRaw);
  }
  const planHashRaw = values.get('--plan-hash');
  const planHash = planHashRaw === undefined ? undefined : parsePlanHash(planHashRaw);
  const snapshotDirRaw = values.get('--snapshot-dir');
  const snapshotDir =
    snapshotDirRaw === undefined
      ? undefined
      : validateSafePathArg(snapshotDirRaw, '--snapshot-dir');
  const revertRaw = values.get('--revert');
  const revert = revertRaw === undefined ? undefined : validateSafePathArg(revertRaw, '--revert');
  if (apply && expect === undefined) throw new Error('--apply needs --expect <rows>');
  if (!apply && expect !== undefined) throw new Error('--expect only goes with --apply');
  if (!apply && planHash !== undefined) throw new Error('--plan-hash only goes with --apply');
  const onlyRaw = values.get('--only');
  if (onlyRaw !== undefined && revert !== undefined) {
    throw new Error('--only and --revert cannot be used together');
  }
  const only =
    onlyRaw === undefined ? undefined : parseOnlyList(onlyRaw, 'row keys (<table>:<id>)');
  if (revert !== undefined && snapshotDir !== undefined) {
    throw new Error('--revert reads a snapshot: it takes no --snapshot-dir');
  }
  if (!apply && snapshotDir !== undefined) throw new Error('--snapshot-dir only goes with --apply');
  return {
    apply,
    ...(only !== undefined ? { only } : {}),
    ...(expect !== undefined ? { expect } : {}),
    ...(planHash !== undefined ? { planHash } : {}),
    ...(snapshotDir !== undefined ? { snapshotDir } : {}),
    ...(revert !== undefined ? { revert } : {}),
  };
}

function validateOnlyEntries(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  const dense = readDenseStrings(raw, 'only', MAX_ROWS_PER_TABLE);
  for (let i = 0; i < dense.length; i += 1) {
    if (hasLoneSurrogate(dense[i]!)) {
      throw new Error('--only needs a comma-separated list of row keys (<table>:<id>)');
    }
  }
  return normalizeOnlyList(dense, 'row keys (<table>:<id>)');
}

function validateStripArgs(args: unknown, caller: string, mode: 'strip' | 'revert'): StripArgs {
  if (!isPlainRecord(args)) {
    throw new Error(`${caller}: args must be a plain object`);
  }
  const unsafeArgsKey = hasUnsafeOwnKey(args);
  if (unsafeArgsKey === OWN_PROP_THREW || unsafeArgsKey) {
    throw new Error(`${caller}: args contains an unsafe property key`);
  }
  const rawRevert = readOwnPropStrict(args, 'revert');
  if (rawRevert === OWN_PROP_THREW) {
    throw new Error(`${caller}: args.revert could not be read`);
  }
  if (mode === 'strip' && rawRevert !== undefined) {
    throw new Error(
      `${caller} does not run --revert: load the snapshot with loadStripSnapshotFile and call runRevert instead (nothing written)`
    );
  }
  const revert =
    rawRevert === undefined ? undefined : validateSafePathArg(rawRevert, 'args.revert');
  const rawApply = readOwnPropStrict(args, 'apply');
  if (rawApply === OWN_PROP_THREW || typeof rawApply !== 'boolean') {
    throw new Error(`${caller}: args.apply must be a boolean`);
  }
  const rawExpect = readOwnPropStrict(args, 'expect');
  if (rawExpect === OWN_PROP_THREW) {
    throw new Error(`${caller}: args.expect could not be read`);
  }
  let expect: number | undefined;
  if (rawExpect !== undefined) {
    if (
      typeof rawExpect !== 'number' ||
      !Number.isSafeInteger(rawExpect) ||
      rawExpect < 0 ||
      Object.is(rawExpect, -0)
    ) {
      throw new Error(`${caller}: args.expect must be a non-negative safe integer`);
    }
    expect = rawExpect;
  }
  const rawPlanHash = readOwnPropStrict(args, 'planHash');
  if (rawPlanHash === OWN_PROP_THREW) {
    throw new Error(`${caller}: args.planHash could not be read`);
  }
  const planHash = rawPlanHash === undefined ? undefined : parsePlanHash(rawPlanHash);
  const rawOnly = readOwnPropStrict(args, 'only');
  if (rawOnly === OWN_PROP_THREW) {
    throw new Error(`${caller}: args.only could not be read`);
  }
  if (mode === 'revert' && rawOnly !== undefined) {
    throw new Error(`${caller}: args.only cannot be used with revert`);
  }
  const only = validateOnlyEntries(rawOnly);
  const rawSnapshotDir = readOwnPropStrict(args, 'snapshotDir');
  if (rawSnapshotDir === OWN_PROP_THREW) {
    throw new Error(`${caller}: args.snapshotDir could not be read`);
  }
  if (mode === 'revert' && rawSnapshotDir !== undefined) {
    throw new Error(`${caller}: args.snapshotDir cannot be used with revert`);
  }
  const snapshotDir =
    rawSnapshotDir === undefined
      ? undefined
      : validateSafePathArg(rawSnapshotDir, 'args.snapshotDir');
  if (!rawApply && expect !== undefined) {
    throw new Error(`${caller}: args.expect only goes with args.apply`);
  }
  if (!rawApply && planHash !== undefined) {
    throw new Error(`${caller}: args.planHash only goes with args.apply`);
  }
  if (!rawApply && snapshotDir !== undefined) {
    throw new Error(`${caller}: args.snapshotDir only goes with args.apply`);
  }
  return {
    apply: rawApply,
    ...(only !== undefined ? { only } : {}),
    ...(expect !== undefined ? { expect } : {}),
    ...(planHash !== undefined ? { planHash } : {}),
    ...(snapshotDir !== undefined ? { snapshotDir } : {}),
    ...(revert !== undefined ? { revert } : {}),
  };
}

function validateStripDeps(deps: unknown, caller: string): StripDeps {
  if (deps === undefined) return {};
  if (!isPlainRecord(deps)) {
    throw new Error(`${caller}: deps must be a plain object`);
  }
  const unsafeDepsKey = hasUnsafeOwnKey(deps);
  if (unsafeDepsKey === OWN_PROP_THREW || unsafeDepsKey) {
    throw new Error(`${caller}: deps contains an unsafe property key`);
  }
  const rawWriteSnapshot = readOwnPropStrict(deps, 'writeSnapshot');
  if (rawWriteSnapshot === OWN_PROP_THREW) {
    throw new Error(`${caller}: deps.writeSnapshot could not be read`);
  }
  if (rawWriteSnapshot !== undefined && typeof rawWriteSnapshot !== 'function') {
    throw new Error(`${caller}: deps.writeSnapshot must be a function`);
  }
  const rawAnnounce = readOwnPropStrict(deps, 'announce');
  if (rawAnnounce === OWN_PROP_THREW) {
    throw new Error(`${caller}: deps.announce could not be read`);
  }
  if (rawAnnounce !== undefined && typeof rawAnnounce !== 'function') {
    throw new Error(`${caller}: deps.announce must be a function`);
  }
  return {
    ...(rawWriteSnapshot !== undefined
      ? { writeSnapshot: rawWriteSnapshot as StripSnapshotWriter }
      : {}),
    ...(rawAnnounce !== undefined ? { announce: rawAnnounce as (line: string) => void } : {}),
  };
}

function validateCandidateRows(raw: unknown, target: UrlTarget): UrlRow[] {
  if (!safeIsArray(raw)) {
    throw new Error(`planStrip: store.listCandidateRows(${target.table}) returned non-array data`);
  }
  let len: unknown;
  try {
    len = raw.length;
  } catch {
    throw new Error(
      `planStrip: store.listCandidateRows(${target.table}) returned unreadable array data`
    );
  }
  if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) {
    throw new Error(
      `planStrip: store.listCandidateRows(${target.table}) returned unreadable array data`
    );
  }
  if (len > MAX_ROWS_PER_TABLE) {
    throw new Error(
      `${target.table} has more than ${MAX_ROWS_PER_TABLE} rows mentioning rate.vn: refusing to plan on a partial read`
    );
  }
  const out: UrlRow[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < len; i += 1) {
    const indexKey = String(i);
    const present = hasOwnStrict(raw, indexKey);
    if (present === OWN_PROP_THREW) {
      throw new Error(
        `planStrip: store.listCandidateRows(${target.table}) returned an unreadable row at index ${i}`
      );
    }
    if (!present) {
      throw new Error(
        `planStrip: store.listCandidateRows(${target.table}) returned a sparse hole at index ${i}`
      );
    }
    const row = readOwnPropStrict(raw, indexKey);
    if (row === OWN_PROP_THREW || !isPlainRecord(row)) {
      throw new Error(
        `planStrip: store.listCandidateRows(${target.table}) returned a malformed row at index ${i}`
      );
    }
    const rowTable = readOwnPropStrict(row, 'table');
    if (rowTable === OWN_PROP_THREW || (rowTable !== undefined && rowTable !== target.table)) {
      throw new Error(
        `planStrip: store.listCandidateRows(${target.table}) returned mismatched table at index ${i}`
      );
    }
    const id = readOwnPropStrict(row, 'id');
    if (
      id === OWN_PROP_THREW ||
      typeof id !== 'string' ||
      id.trim() === '' ||
      /\p{Cc}/u.test(id) ||
      hasLoneSurrogate(id)
    ) {
      throw new Error(
        `planStrip: store.listCandidateRows(${target.table}) returned an invalid id at index ${i}`
      );
    }
    const url = readOwnPropStrict(row, 'url');
    if (url === OWN_PROP_THREW || typeof url !== 'string') {
      throw new Error(
        `planStrip: store.listCandidateRows(${target.table}) returned a non-string url at index ${i}`
      );
    }
    if (seenIds.has(id)) {
      throw new Error(
        `planStrip: store.listCandidateRows(${target.table}) returned duplicate row id ${id}`
      );
    }
    seenIds.add(id);
    out.push({ table: target.table, id, url });
  }
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* Store                                                                                      */
/* ------------------------------------------------------------------------------------------ */

export interface UrlRow {
  readonly table: UrlTable;
  readonly id: string;
  readonly url: string;
}

export interface StripStore {
  /** Every row of the table whose URL mentions rate.vn, by id; more than the cap throws. */
  listCandidateRows(target: UrlTarget): Promise<UrlRow[]>;
  /** The id of a row of the table whose URL is exactly `url`, or null. */
  findIdByUrl(target: UrlTarget, url: string): Promise<string | null>;
  /** The current URL of one row, or null when the row does not exist or has no URL. */
  readUrl(target: UrlTarget, id: string): Promise<string | null>;
  /** Sets the URL while the row still holds `oldUrl`; true when exactly that row changed. */
  updateUrl(target: UrlTarget, id: string, oldUrl: string, newUrl: string): Promise<boolean>;
}

const TARGET_BY_TABLE: ReadonlyMap<string, UrlTarget> = new Map(URL_TARGETS.map(t => [t.table, t]));

/* ------------------------------------------------------------------------------------------ */
/* Plan                                                                                       */
/* ------------------------------------------------------------------------------------------ */

export interface StripRowPlan {
  readonly table: UrlTable;
  readonly column: string;
  readonly id: string;
  readonly oldUrl: string;
  readonly newUrl: string;
  readonly blocked?: string;
}

export interface StripPlan {
  readonly rows: readonly StripRowPlan[];
  readonly changes: readonly StripRowPlan[];
  readonly blocked: readonly StripRowPlan[];
}

/** The name a row goes by in `--only`. */
export const rowKey = (table: string, id: string): string => `${table}:${id}`;

export async function planStrip(store: StripStore, only?: readonly string[]): Promise<StripPlan> {
  const validStore = validateStripStore(store, ['listCandidateRows', 'findIdByUrl'], 'planStrip');
  const normalizedOnly = validateOnlyEntries(only);
  const rows: StripRowPlan[] = [];
  const onlySet = normalizedOnly === undefined ? undefined : new Set(normalizedOnly);
  const seen = new Set<string>();
  for (const target of URL_TARGETS) {
    const candidates = validateCandidateRows(await validStore.listCandidateRows(target), target);
    for (const row of candidates) seen.add(rowKey(target.table, row.id));
    const mine: StripRowPlan[] = [];
    for (const row of candidates) {
      const newUrl = stripLocalePrefix(row.url);
      if (newUrl === null) continue;
      mine.push({
        table: target.table,
        column: target.column,
        id: row.id,
        oldUrl: row.url,
        newUrl,
      });
    }
    // A unique URL column: the new URL must be free, and no two planned rows may produce it.
    const producedBy = new Map<string, number>();
    for (const row of mine) producedBy.set(row.newUrl, (producedBy.get(row.newUrl) ?? 0) + 1);
    for (const row of mine) {
      // Pinned run: rows outside the approved set are not planned. The collision count above
      // still sees every affected row, so a pinned row that clashes with an unpinned one blocks.
      if (onlySet !== undefined && !onlySet.has(rowKey(target.table, row.id))) continue;
      let blocked: string | undefined;
      if (target.uniqueUrl) {
        if ((producedBy.get(row.newUrl) ?? 0) > 1) {
          blocked = `another planned row of ${target.table} produces the same new URL`;
        } else {
          const holder = await validStore.findIdByUrl(target, row.newUrl);
          if (
            holder !== null &&
            (typeof holder !== 'string' ||
              holder.trim() === '' ||
              /\p{Cc}/u.test(holder) ||
              hasLoneSurrogate(holder))
          ) {
            throw new Error(
              `planStrip: store.findIdByUrl(${target.table}) returned an invalid row id`
            );
          }
          if (holder !== null && holder !== row.id) {
            blocked = `${target.table}.${target.column} is unique and row ${holder} already holds the new URL`;
          }
        }
      }
      rows.push(blocked ? { ...row, blocked } : row);
    }
  }
  if (normalizedOnly !== undefined) {
    assertOnlyKnown(normalizedOnly, seen, 'row of expert_citations or item_relations');
  }
  return {
    rows,
    changes: rows.filter(r => !r.blocked),
    blocked: rows.filter(r => r.blocked),
  };
}

function printable(value: string): string {
  return JSON.stringify(value);
}

export function stripPlanHash(plan: StripPlan): string {
  return computePlanHash(
    'strip-locale-url-prefix:apply',
    plan.changes.map(r => ({
      id: rowKey(r.table, r.id),
      action: `strip:${r.column}`,
      value: { oldUrl: r.oldUrl, newUrl: r.newUrl },
    }))
  );
}

export function formatStripPlan(plan: StripPlan): string {
  const lines = [`${plan.rows.length} own-site URL row(s) carry a locale prefix:`];
  for (const r of plan.rows) {
    lines.push(
      `${r.blocked ? 'BLOCKED' : 'strip  '} ${r.table} ${r.id} ${r.column}: ${printable(r.oldUrl)} -> ${printable(r.newUrl)}${r.blocked ? ` (${r.blocked})` : ''}`
    );
  }
  const perTable = URL_TARGETS.map(
    t => `${t.table}: ${plan.rows.filter(r => r.table === t.table).length}`
  ).join(', ');
  lines.push(
    `total: ${plan.changes.length} to change, ${plan.blocked.length} blocked (${perTable})`
  );
  lines.push(`plan_hash=${stripPlanHash(plan)}`);
  return lines.join('\n');
}

/* ------------------------------------------------------------------------------------------ */
/* Snapshot                                                                                   */
/* ------------------------------------------------------------------------------------------ */

export interface StripSnapshotRow {
  readonly table: UrlTable;
  readonly column: string;
  readonly id: string;
  readonly old_url: string;
  readonly new_url: string;
}

export interface StripSnapshot {
  readonly kind: 'strip-locale-url-prefix';
  readonly createdAt: string;
  readonly rows: readonly StripSnapshotRow[];
}

export function buildStripSnapshot(plan: StripPlan, now: Date = new Date()): StripSnapshot {
  if (!safeIsValidDate(now)) {
    throw new Error('snapshot timestamp must be a valid Date');
  }
  if (!isPlainRecord(plan)) {
    throw new Error('buildStripSnapshot requires a valid plan');
  }
  const rawChanges = readOwnPropStrict(plan, 'changes');
  if (rawChanges === OWN_PROP_THREW || !safeIsArray(rawChanges)) {
    throw new Error('buildStripSnapshot requires a valid plan');
  }
  const rows: StripSnapshotRow[] = [];
  for (let i = 0; i < rawChanges.length; i += 1) {
    const r = rawChanges[i] as StripRowPlan;
    rows.push({
      table: r.table,
      column: r.column,
      id: r.id,
      old_url: r.oldUrl,
      new_url: r.newUrl,
    });
  }
  return {
    kind: 'strip-locale-url-prefix',
    createdAt: now.toISOString(),
    rows,
  };
}

export type StripSnapshotWriter = (snapshot: StripSnapshot) => Promise<string>;

export interface StripSnapshotWriterDeps {
  readonly mkdirFn?: typeof mkdir;
  readonly writeFileFn?: typeof writeFile;
  readonly readFileFn?: typeof readFile;
  readonly openFn?: typeof open;
  readonly lstatFn?: typeof lstat;
  readonly realpathFn?: typeof realpath;
  readonly unlinkFn?: typeof unlink;
}

export type StripSnapshotReadDeps = Pick<
  StripSnapshotWriterDeps,
  'openFn' | 'lstatFn' | 'realpathFn'
>;

function readOptionalFn<T extends (...args: never[]) => unknown>(
  deps: Record<string, unknown>,
  key: string,
  owner = 'createStripSnapshotWriter'
): T | undefined {
  const val = readOwnPropStrict(deps, key);
  if (val === OWN_PROP_THREW) {
    throw new Error(`${owner} deps.${key} could not be read`);
  }
  if (val === undefined) return undefined;
  if (typeof val !== 'function') {
    throw new Error(`${owner} deps.${key} must be a function`);
  }
  return val as T;
}

export function createStripSnapshotWriter(
  dir: string = DEFAULT_SNAPSHOT_DIR,
  deps?: StripSnapshotWriterDeps
): StripSnapshotWriter {
  const safeDir = validateSafePathArg(dir, 'snapshotDir');
  const resolvedDir = path.resolve(safeDir);
  let mkdirFn = mkdir;
  let customWriteFileFn: typeof writeFile | undefined;
  let readFileFn: typeof readFile | undefined;
  let openFn = open;
  let lstatFn = lstat;
  let realpathFn = realpath;
  let unlinkFn = unlink;
  if (deps !== undefined) {
    if (!isPlainRecord(deps)) {
      throw new Error('createStripSnapshotWriter deps must be a plain object');
    }
    const unsafeDepsKey = hasUnsafeOwnKey(deps);
    if (unsafeDepsKey === OWN_PROP_THREW || unsafeDepsKey) {
      throw new Error('createStripSnapshotWriter deps contains an unsafe property key');
    }
    mkdirFn = readOptionalFn<typeof mkdir>(deps, 'mkdirFn') ?? mkdir;
    customWriteFileFn = readOptionalFn<typeof writeFile>(deps, 'writeFileFn');
    readFileFn = readOptionalFn<typeof readFile>(deps, 'readFileFn');
    openFn = readOptionalFn<typeof open>(deps, 'openFn') ?? open;
    lstatFn = readOptionalFn<typeof lstat>(deps, 'lstatFn') ?? lstat;
    realpathFn = readOptionalFn<typeof realpath>(deps, 'realpathFn') ?? realpath;
    unlinkFn = readOptionalFn<typeof unlink>(deps, 'unlinkFn') ?? unlink;
  }

  return async snapshot => {
    if (!isPlainRecord(snapshot)) {
      throw new Error('snapshot must be a plain object');
    }
    const rawCreatedAt = readOwnPropStrict(snapshot, 'createdAt');
    if (rawCreatedAt === OWN_PROP_THREW) {
      throw new Error('snapshot createdAt getter threw');
    }
    const createdAt = validateSnapshotCreatedAt(rawCreatedAt);
    const filename = `strip-locale-url-prefix-${createdAt.replace(/[:.]/g, '-')}.json`;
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
      throw new Error(`snapshot could not be serialized: ${safeErrorMessage(err)}`);
    }
    if (typeof serialized !== 'string') {
      throw new Error('snapshot could not be serialized');
    }
    const text = `${serialized}\n`;
    const byteLength = Buffer.byteLength(text, 'utf8');
    if (byteLength > MAX_SNAPSHOT_FILE_BYTES) {
      throw new Error(
        `snapshot exceeds maximum allowed size (${byteLength} bytes > ${MAX_SNAPSHOT_FILE_BYTES} bytes)`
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
    let createdIdentity: CreatedFileIdentity | null = null;
    if (customWriteFileFn) {
      await customWriteFileFn(file, text, { flag: 'wx', encoding: 'utf8', mode: 0o600 });
    } else {
      createdIdentity = await writeRegularFileExclusiveNoFollow(file, text, 'snapshot', openFn, {
        expectedRealDir: realDir,
        lstatFn,
        realpathFn,
        unlinkFn,
      });
    }
    try {
      const fileStat = await lstatFn(file);
      if (fileStat.isSymbolicLink()) {
        throw new UnsafeFileError(`snapshot ${file} must not be a symbolic link`);
      }
      if (!fileStat.isFile()) {
        throw new UnsafeFileError(`snapshot ${file} is not a regular file`);
      }
      if (!customWriteFileFn) {
        if (createdIdentity !== null) {
          const verifiedIdentity = readFileIdentity(fileStat);
          if (verifiedIdentity !== null && !sameFileIdentity(createdIdentity, verifiedIdentity)) {
            throw new UnsafeFileError(`snapshot ${file} was replaced before verification`);
          }
        }
        const realFile = await realpathFn(file);
        if (path.dirname(realFile) !== realDir || path.basename(realFile) !== filename) {
          throw new UnsafeFileError(`snapshot path escapes snapshot directory: ${filename}`);
        }
      }
      const back = readFileFn
        ? await readFileFn(file, 'utf8')
        : await readRegularFileUtf8NoFollow(
            file,
            MAX_SNAPSHOT_FILE_BYTES,
            'snapshot',
            openFn,
            createdIdentity
          );
      if (back !== text) throw new Error(`snapshot ${file} does not read back as written`);
    } catch (verifyErr) {
      if (!customWriteFileFn && !(verifyErr instanceof UnsafeFileError)) {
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

/** Reads and validates a snapshot file from disk, rejecting unsafe paths, symlinks, non-regular files, and oversized files. */
export async function loadStripSnapshotFile(
  filePath: string,
  deps?: StripSnapshotReadDeps
): Promise<StripSnapshot> {
  const safePath = validateSafePathArg(filePath, '--revert');
  let openFn = open;
  let lstatFn = lstat;
  let realpathFn = realpath;
  if (deps !== undefined) {
    if (!isPlainRecord(deps)) {
      throw new Error('loadStripSnapshotFile deps must be a plain object');
    }
    const unsafeDepsKey = hasUnsafeOwnKey(deps);
    if (unsafeDepsKey === OWN_PROP_THREW || unsafeDepsKey) {
      throw new Error('loadStripSnapshotFile deps contains an unsafe property key');
    }
    openFn = readOptionalFn<typeof open>(deps, 'openFn', 'loadStripSnapshotFile') ?? open;
    lstatFn = readOptionalFn<typeof lstat>(deps, 'lstatFn', 'loadStripSnapshotFile') ?? lstat;
    realpathFn =
      readOptionalFn<typeof realpath>(deps, 'realpathFn', 'loadStripSnapshotFile') ?? realpath;
  }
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
  if (st.size > MAX_SNAPSHOT_FILE_BYTES) {
    throw new Error(
      `snapshot file exceeds maximum allowed size (${st.size} bytes > ${MAX_SNAPSHOT_FILE_BYTES} bytes)`
    );
  }
  const text = await readRegularFileUtf8NoFollow(
    resolvedPath,
    MAX_SNAPSHOT_FILE_BYTES,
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
    throw new Error(`snapshot file is not valid JSON: ${safeErrorMessage(err)}`);
  }
  return parseStripSnapshot(parsed);
}

/** Validates a snapshot read from disk; throws on anything that is not exactly what the job wrote. */
export function parseStripSnapshot(raw: unknown): StripSnapshot {
  const fail = (why: string): never => {
    throw new Error(`not a strip-locale-url-prefix snapshot: ${why}`);
  };
  if (!isPlainRecord(raw)) return fail('not an object');
  const unsafeRootKey = hasUnsafeOwnKey(raw);
  if (unsafeRootKey === OWN_PROP_THREW || unsafeRootKey) {
    return fail('contains unsafe property key');
  }
  const rawKind = readOwnPropStrict(raw, 'kind');
  if (rawKind === OWN_PROP_THREW || rawKind !== 'strip-locale-url-prefix') {
    return fail('wrong kind');
  }
  const rawCreatedAt = readOwnPropStrict(raw, 'createdAt');
  if (rawCreatedAt === OWN_PROP_THREW) return fail('bad createdAt');
  let createdAt: string;
  try {
    createdAt = validateSnapshotCreatedAt(rawCreatedAt);
  } catch (err) {
    return fail(`bad createdAt: ${safeErrorMessage(err)}`);
  }
  const rawRows = readOwnPropStrict(raw, 'rows');
  if (rawRows === OWN_PROP_THREW || !safeIsArray(rawRows)) return fail('rows is not a list');
  let rowCount: unknown;
  try {
    rowCount = rawRows.length;
  } catch {
    return fail('rows length is unreadable');
  }
  if (typeof rowCount !== 'number' || !Number.isSafeInteger(rowCount) || rowCount < 0) {
    return fail('rows length is invalid');
  }
  if (rowCount > MAX_SNAPSHOT_ROWS) return fail('too many rows');
  const seen = new Set<string>();
  const rows: StripSnapshotRow[] = [];
  for (let i = 0; i < rowCount; i += 1) {
    const indexKey = String(i);
    const present = hasOwnStrict(rawRows, indexKey);
    if (present === OWN_PROP_THREW) return fail(`row ${i} is unreadable`);
    if (!present) return fail(`row ${i} is missing`);
    const item = readOwnPropStrict(rawRows, indexKey);
    if (item === OWN_PROP_THREW) return fail(`row ${i} is unreadable`);
    if (!isPlainRecord(item)) return fail(`row ${i} is not an object`);
    const unsafeRowKey = hasUnsafeOwnKey(item);
    if (unsafeRowKey === OWN_PROP_THREW || unsafeRowKey) {
      return fail(`row ${i} contains unsafe property key`);
    }
    const rawTable = readOwnPropStrict(item, 'table');
    if (rawTable === OWN_PROP_THREW) return fail(`row ${i} table is unreadable`);
    const target = typeof rawTable === 'string' ? TARGET_BY_TABLE.get(rawTable) : undefined;
    if (!target) return fail(`row ${i} names a table the job does not write`);
    const rawColumn = readOwnPropStrict(item, 'column');
    if (rawColumn === OWN_PROP_THREW || rawColumn !== target.column) {
      return fail(`row ${i} names a column the job does not write`);
    }
    const rawId = readOwnPropStrict(item, 'id');
    if (rawId === OWN_PROP_THREW || typeof rawId !== 'string' || !UUID_PATTERN.test(rawId)) {
      return fail(`row ${i} has a bad id`);
    }
    const rawOldUrl = readOwnPropStrict(item, 'old_url');
    const rawNewUrl = readOwnPropStrict(item, 'new_url');
    if (
      rawOldUrl === OWN_PROP_THREW ||
      rawNewUrl === OWN_PROP_THREW ||
      typeof rawOldUrl !== 'string' ||
      typeof rawNewUrl !== 'string'
    ) {
      return fail(`row ${i} has a non-text URL`);
    }
    if (
      /\p{Cc}/u.test(rawOldUrl) ||
      hasLoneSurrogate(rawOldUrl) ||
      /\p{Cc}/u.test(rawNewUrl) ||
      hasLoneSurrogate(rawNewUrl)
    ) {
      return fail(`row ${i} has an invalid URL`);
    }
    // The new URL must be exactly the old one without its locale segment: an edited snapshot
    // cannot make a revert (or anything) write another URL.
    if (stripLocalePrefix(rawOldUrl) !== rawNewUrl) {
      return fail(`row ${i} new_url is not old_url without its locale prefix`);
    }
    const id = rawId.toLowerCase();
    const key = `${target.table}:${id}`;
    if (seen.has(key)) return fail(`row ${i} repeats ${key}`);
    seen.add(key);
    rows.push({
      table: target.table,
      column: target.column,
      id,
      old_url: rawOldUrl,
      new_url: rawNewUrl,
    });
  }
  return { kind: 'strip-locale-url-prefix', createdAt, rows };
}

/* ------------------------------------------------------------------------------------------ */
/* Run                                                                                        */
/* ------------------------------------------------------------------------------------------ */

export interface StripDeps {
  readonly writeSnapshot?: StripSnapshotWriter;
  /** Told the plan and the snapshot path before the first write. */
  readonly announce?: (line: string) => void;
}

export interface StripResult {
  readonly dryRun: boolean;
  readonly plan: StripPlan;
  readonly written: number;
  readonly snapshotPath?: string;
}

async function runStripWithSecrets(
  store: StripStore,
  args: StripArgs,
  deps: StripDeps = {},
  extraSecrets?: readonly (string | undefined)[]
): Promise<StripResult> {
  const validArgs = validateStripArgs(args, 'runStrip', 'strip');
  const validDeps = validateStripDeps(deps, 'runStrip');
  const validStore = validateStripStore(
    store,
    validArgs.apply
      ? ['listCandidateRows', 'findIdByUrl', 'updateUrl']
      : ['listCandidateRows', 'findIdByUrl'],
    'runStrip'
  );
  const plan = await planStrip(validStore, validArgs.only);
  if (!validArgs.apply) return { dryRun: true, plan, written: 0 };
  if (validArgs.expect === undefined) {
    throw new Error('apply needs expect (the number of rows the plan changes): nothing written');
  }
  validDeps.announce?.(formatStripPlan(plan));
  if (validArgs.expect !== plan.changes.length) {
    throw new Error(
      `--expect ${validArgs.expect} does not match the plan (${plan.changes.length} row(s)): nothing written`
    );
  }
  assertPlanHashMatch(validArgs.planHash, stripPlanHash(plan));
  if (plan.blocked.length > 0) {
    throw new Error(
      `${plan.blocked.length} row(s) blocked, nothing written: ${plan.blocked
        .map(b => `${b.table} ${b.id} (${b.blocked})`)
        .join('; ')}`
    );
  }
  if (plan.changes.length > MAX_SNAPSHOT_ROWS) {
    throw new Error(
      `${plan.changes.length} rows exceed the ${MAX_SNAPSHOT_ROWS} a snapshot can hold (revert would refuse it): nothing written`
    );
  }
  let snapshotPath: string | undefined;
  if (plan.changes.length > 0) {
    if (!validDeps.writeSnapshot) throw new Error('apply needs a snapshot writer: nothing written');
    try {
      snapshotPath = await validDeps.writeSnapshot(buildStripSnapshot(plan));
    } catch (err) {
      throw new Error(
        `snapshot could not be written, nothing changed: ${safeErrorMessage(err, extraSecrets)}`
      );
    }
    logger.info('strip.snapshot', `snapshot written: ${snapshotPath}`);
    validDeps.announce?.(`snapshot: ${snapshotPath}`);
  }
  let written = 0;
  const changedSince: string[] = [];
  let failureMessage: string | undefined;
  for (const row of plan.changes) {
    const target = TARGET_BY_TABLE.get(row.table)!;
    try {
      const updated = await validStore.updateUrl(target, row.id, row.oldUrl, row.newUrl);
      if (typeof updated !== 'boolean') {
        throw new Error(`store.updateUrl(${target.table}) returned a non-boolean result`);
      }
      if (updated) {
        written += 1;
      } else {
        changedSince.push(`${row.table} ${row.id}`);
      }
    } catch (err) {
      failureMessage = safeErrorMessage(err, extraSecrets);
      break;
    }
  }
  const problems = [
    ...(failureMessage !== undefined ? [failureMessage] : []),
    ...(changedSince.length > 0
      ? [
          `${changedSince.length} row(s) changed after the plan and were skipped: ${changedSince.join(', ')}`,
        ]
      : []),
  ];
  if (problems.length > 0) {
    const recoverySuffix = ` (changed so far: ${written}; snapshot ${formatBoundedSnapshotPath(snapshotPath)}; re-run to re-plan)`;
    throw new Error(formatBoundedPartialFailure(problems, recoverySuffix));
  }
  logger.info('strip.applied', `${written} row(s) stripped`);
  return { dryRun: false, plan, written, ...(snapshotPath ? { snapshotPath } : {}) };
}

export async function runStrip(
  store: StripStore,
  args: StripArgs,
  deps: StripDeps = {}
): Promise<StripResult> {
  return runStripWithSecrets(store, args, deps);
}

/* ------------------------------------------------------------------------------------------ */
/* Revert                                                                                     */
/* ------------------------------------------------------------------------------------------ */

export type RevertVerdict = 'revert' | 'skipped' | 'blocked';

export interface RevertRowPlan {
  readonly row: StripSnapshotRow;
  readonly verdict: RevertVerdict;
  readonly reason?: string;
}

export interface RevertPlan {
  readonly rows: readonly RevertRowPlan[];
  readonly reverts: readonly RevertRowPlan[];
}

/** What a revert would do now: a row goes back only while it still holds the new URL. */
export async function planRevert(store: StripStore, snapshot: StripSnapshot): Promise<RevertPlan> {
  const validStore = validateStripStore(store, ['readUrl', 'findIdByUrl'], 'planRevert');
  const validSnapshot = parseStripSnapshot(snapshot);
  const rows: RevertRowPlan[] = [];
  for (const row of validSnapshot.rows) {
    const target = TARGET_BY_TABLE.get(row.table)!;
    const current = await validStore.readUrl(target, row.id);
    if (current !== null && typeof current !== 'string') {
      throw new Error(`planRevert: store.readUrl(${target.table}) returned a non-string url`);
    }
    if (current === null) {
      rows.push({ row, verdict: 'skipped', reason: 'the row no longer exists' });
    } else if (current === row.old_url) {
      rows.push({ row, verdict: 'skipped', reason: 'already holds the old URL' });
    } else if (current !== row.new_url) {
      rows.push({ row, verdict: 'skipped', reason: 'the URL changed since the strip' });
    } else if (target.uniqueUrl) {
      const holder = await validStore.findIdByUrl(target, row.old_url);
      if (
        holder !== null &&
        (typeof holder !== 'string' ||
          holder.trim() === '' ||
          /\p{Cc}/u.test(holder) ||
          hasLoneSurrogate(holder))
      ) {
        throw new Error(
          `planRevert: store.findIdByUrl(${target.table}) returned an invalid row id`
        );
      }
      rows.push(
        holder !== null && holder !== row.id
          ? {
              row,
              verdict: 'blocked',
              reason: `${target.table}.${target.column} is unique and row ${holder} holds the old URL`,
            }
          : { row, verdict: 'revert' }
      );
    } else {
      rows.push({ row, verdict: 'revert' });
    }
  }
  return { rows, reverts: rows.filter(r => r.verdict === 'revert') };
}

export function stripRevertPlanHash(plan: RevertPlan): string {
  return computePlanHash(
    'strip-locale-url-prefix:revert',
    plan.reverts.map(r => ({
      id: rowKey(r.row.table, r.row.id),
      action: `revert:${r.row.column}`,
      value: { oldUrl: r.row.new_url, newUrl: r.row.old_url },
    }))
  );
}

export function formatRevertPlan(plan: RevertPlan): string {
  const lines = [`revert plan for ${plan.rows.length} row(s):`];
  for (const r of plan.rows) {
    lines.push(
      `${r.verdict.padEnd(7)} ${r.row.table} ${r.row.id} ${r.row.column}: ${printable(r.row.new_url)} -> ${printable(r.row.old_url)}${r.reason ? ` (${r.reason})` : ''}`
    );
  }
  lines.push(`total: ${plan.reverts.length} to restore`);
  lines.push(`plan_hash=${stripRevertPlanHash(plan)}`);
  return lines.join('\n');
}

async function runRevertWithSecrets(
  store: StripStore,
  snapshot: StripSnapshot,
  args: StripArgs,
  deps: Pick<StripDeps, 'announce'> = {},
  extraSecrets?: readonly (string | undefined)[]
): Promise<{ dryRun: boolean; plan: RevertPlan; written: number }> {
  const validArgs = validateStripArgs(args, 'runRevert', 'revert');
  const validDeps = validateStripDeps(deps, 'runRevert');
  const validStore = validateStripStore(
    store,
    validArgs.apply ? ['readUrl', 'findIdByUrl', 'updateUrl'] : ['readUrl', 'findIdByUrl'],
    'runRevert'
  );
  const validSnapshot = parseStripSnapshot(snapshot);
  const plan = await planRevert(validStore, validSnapshot);
  if (!validArgs.apply) return { dryRun: true, plan, written: 0 };
  if (validArgs.expect === undefined) {
    throw new Error('revert apply needs expect (the number of rows to restore): nothing written');
  }
  validDeps.announce?.(formatRevertPlan(plan));
  if (validArgs.expect !== plan.reverts.length) {
    throw new Error(
      `--expect ${validArgs.expect} does not match the revert plan (${plan.reverts.length} row(s)): nothing written`
    );
  }
  assertPlanHashMatch(validArgs.planHash, stripRevertPlanHash(plan));
  const blocked = plan.rows.filter(r => r.verdict === 'blocked');
  if (blocked.length > 0) {
    throw new Error(
      `${blocked.length} row(s) blocked, nothing written: ${blocked
        .map(b => `${b.row.table} ${b.row.id} (${b.reason})`)
        .join('; ')}`
    );
  }
  let written = 0;
  const changedSince: string[] = [];
  let failureMessage: string | undefined;
  for (const { row } of plan.reverts) {
    const target = TARGET_BY_TABLE.get(row.table)!;
    try {
      const updated = await validStore.updateUrl(target, row.id, row.new_url, row.old_url);
      if (typeof updated !== 'boolean') {
        throw new Error(`store.updateUrl(${target.table}) returned a non-boolean result`);
      }
      if (updated) {
        written += 1;
      } else {
        changedSince.push(`${row.table} ${row.id}`);
      }
    } catch (err) {
      failureMessage = safeErrorMessage(err, extraSecrets);
      break;
    }
  }
  const problems = [
    ...(failureMessage !== undefined ? [failureMessage] : []),
    ...(changedSince.length > 0
      ? [
          `${changedSince.length} row(s) changed after the plan and were skipped: ${changedSince.join(', ')}`,
        ]
      : []),
  ];
  if (problems.length > 0) {
    const recoverySuffix = ` (restored so far: ${written}; re-run to re-plan)`;
    throw new Error(formatBoundedPartialFailure(problems, recoverySuffix));
  }
  logger.info('strip.reverted', `${written} row(s) restored`);
  return { dryRun: false, plan, written };
}

export async function runRevert(
  store: StripStore,
  snapshot: StripSnapshot,
  args: StripArgs,
  deps: Pick<StripDeps, 'announce'> = {}
): Promise<{ dryRun: boolean; plan: RevertPlan; written: number }> {
  return runRevertWithSecrets(store, snapshot, args, deps);
}

/* ------------------------------------------------------------------------------------------ */
/* Supabase store                                                                             */
/* ------------------------------------------------------------------------------------------ */

function formatStripDbError(
  rawError: unknown,
  extraSecrets?: readonly (string | undefined)[]
): string {
  if (rawError === OWN_PROP_THREW) {
    return 'PostgREST response error getter threw';
  }
  const combinedSecrets = mergeWithProcessEnvSecrets(extraSecrets);
  if (typeof rawError === 'string') {
    const clean = truncateUtf16Safe(redactSecretPatterns(rawError, combinedSecrets), 500).trimEnd();
    return clean || 'no error detail returned by the API';
  }
  if (typeof rawError === 'object' && rawError !== null && !safeIsArray(rawError)) {
    try {
      const described = describeDbError(rawError as Parameters<typeof describeDbError>[0]);
      if (described !== 'no error detail returned by the API') {
        const clean = truncateUtf16Safe(
          redactSecretPatterns(described, combinedSecrets),
          500
        ).trimEnd();
        return clean || 'no error detail returned by the API';
      }
      if (rawError instanceof Error && typeof rawError.message === 'string') {
        const clean = truncateUtf16Safe(
          redactSecretPatterns(rawError.message, combinedSecrets),
          500
        ).trimEnd();
        if (clean) return clean;
      }
      return described;
    } catch {
      return 'no error detail returned by the API';
    }
  }
  return 'no error detail returned by the API';
}

type StripPostgrestStatusResult =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false; readonly problem: string };

function validateStripPostgrestStatus(
  envelope: Record<string, unknown>
): StripPostgrestStatusResult {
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

function validateStripPostgrestEnvelope(
  raw: unknown,
  action: string,
  extraSecrets?: readonly (string | undefined)[]
): { readonly data: unknown; readonly status: number | undefined } {
  if (!isPlainRecord(raw)) {
    throw new Error(`${action}: PostgREST returned a malformed response envelope`);
  }
  const hasData = hasOwnStrict(raw, 'data');
  const hasError = hasOwnStrict(raw, 'error');
  if (hasData === OWN_PROP_THREW || hasError === OWN_PROP_THREW) {
    throw new Error(`${action}: PostgREST returned an unreadable response envelope`);
  }
  const rawError = hasError ? readOwnPropStrict(raw, 'error') : undefined;
  if (rawError !== null && rawError !== undefined) {
    throw new Error(`${action}: ${formatStripDbError(rawError, extraSecrets)}`);
  }
  const statusResult = validateStripPostgrestStatus(raw);
  if (!statusResult.ok) {
    throw new Error(`${action}: ${statusResult.problem}`);
  }
  if (!hasData && !hasError) {
    throw new Error(`${action}: PostgREST returned an empty response envelope`);
  }
  const data = hasData ? readOwnPropStrict(raw, 'data') : undefined;
  if (data === OWN_PROP_THREW) {
    throw new Error(`${action}: PostgREST response data getter threw`);
  }
  if (!hasData || data === undefined) {
    throw new Error(`${action}: PostgREST returned a response without data`);
  }
  return { data, status: statusResult.status };
}

/**
 * Validates a PostgREST array-returning envelope (DOS/Rate#5247): fails closed on non-plain
 * envelopes, throwing getters / revoked proxies, own `__proto__`, missing data/error, non-null
 * errors, invalid/0/1xx/204/205/3xx/4xx/5xx HTTP statuses, non-array or sparse `data`, and
 * malformed/throwing rows.
 */
function readStripPostgrestArray(
  raw: unknown,
  action: string,
  extraSecrets?: readonly (string | undefined)[]
): Record<string, unknown>[] {
  const { data } = validateStripPostgrestEnvelope(raw, action, extraSecrets);
  if (!safeIsArray(data)) {
    throw new Error(`${action}: PostgREST returned non-array data`);
  }
  let len: unknown;
  try {
    len = data.length;
  } catch {
    throw new Error(`${action}: PostgREST returned unreadable array data`);
  }
  if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) {
    throw new Error(`${action}: PostgREST returned unreadable array data`);
  }
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < len; i += 1) {
    const indexKey = String(i);
    const present = hasOwnStrict(data, indexKey);
    if (present === OWN_PROP_THREW) {
      throw new Error(`${action}: PostgREST returned an unreadable row at index ${i}`);
    }
    if (!present) {
      throw new Error(`${action}: PostgREST returned a malformed row at index ${i}`);
    }
    const row = readOwnPropStrict(data, indexKey);
    if (row === OWN_PROP_THREW) {
      throw new Error(`${action}: PostgREST returned an unreadable row at index ${i}`);
    }
    if (!isPlainRecord(row)) {
      throw new Error(`${action}: PostgREST returned a malformed row at index ${i}`);
    }
    const safeRow = snapshotPlainRow(row);
    if (!safeRow) {
      throw new Error(`${action}: PostgREST returned an unreadable row at index ${i}`);
    }
    rows.push(safeRow);
  }
  return rows;
}

function readRequiredId(
  row: Record<string, unknown>,
  field: string,
  action: string,
  index: number
): string {
  const value = readOwnPropStrict(row, field);
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(
      `${action}: PostgREST returned a malformed row at index ${index} (missing ${field})`
    );
  }
  return value;
}

export function createSupabaseStripStore(
  supabase: RateSupabaseClient,
  extraSecrets?: readonly (string | undefined)[]
): StripStore {
  return {
    async listCandidateRows(target) {
      const action = `read ${target.table}`;
      const out: UrlRow[] = [];
      const seenIds = new Set<string>();
      let after: string | null = null;
      for (let pageIndex = 0; ; pageIndex += 1) {
        if (pageIndex >= MAX_STRIP_PAGES) {
          throw new Error(
            `${action}: exceeded maximum pagination limit (${MAX_STRIP_PAGES} pages)`
          );
        }
        let query = supabase
          .from(target.table)
          .select(`id, ${target.column}`)
          .ilike(target.column, '%rate.vn%')
          .order('id')
          .limit(PAGE_SIZE);
        if (after !== null) query = query.gt('id', after);
        const raw = await query;
        const page = readStripPostgrestArray(raw, action, extraSecrets);
        if (page.length > PAGE_SIZE) {
          throw new Error(
            `${action}: PostgREST returned oversized page (${page.length} rows, max ${PAGE_SIZE})`
          );
        }
        for (let i = 0; i < page.length; i += 1) {
          const row = page[i]!;
          const id = readRequiredId(row, 'id', action, i);
          const url = readOwnPropStrict(row, target.column);
          if (typeof url !== 'string') {
            throw new Error(
              `${action}: PostgREST returned a malformed row at index ${i} (invalid ${target.column})`
            );
          }
          if (after !== null && id <= after) {
            throw new Error(
              `${action}: PostgREST pagination stalled with non-advancing cursor id ${id} (after ${after})`
            );
          }
          if (seenIds.has(id)) {
            throw new Error(
              `${action}: PostgREST returned duplicate row id ${id} on page ${pageIndex}`
            );
          }
          seenIds.add(id);
          out.push({ table: target.table, id, url });
        }
        if (out.length > MAX_ROWS_PER_TABLE) {
          throw new Error(
            `${target.table} has more than ${MAX_ROWS_PER_TABLE} rows mentioning rate.vn: refusing to plan on a partial read`
          );
        }
        if (page.length < PAGE_SIZE) return out;
        const nextAfter = out[out.length - 1]!.id;
        if (after !== null && nextAfter <= after) {
          throw new Error(
            `${action}: PostgREST pagination stalled with non-advancing cursor id ${nextAfter} (after ${after})`
          );
        }
        after = nextAfter;
      }
    },
    async findIdByUrl(target, url) {
      const action = `read ${target.table}`;
      const raw = await supabase.from(target.table).select('id').eq(target.column, url).limit(2);
      const rows = readStripPostgrestArray(raw, action, extraSecrets);
      if (rows.length > 1) {
        throw new Error(`${target.table} has more than one row with the URL ${printable(url)}`);
      }
      if (rows.length === 0) {
        return null;
      }
      return readRequiredId(rows[0]!, 'id', action, 0);
    },
    async readUrl(target, id) {
      const action = `read ${target.table}`;
      const raw = await supabase.from(target.table).select(target.column).eq('id', id).limit(1);
      const rows = readStripPostgrestArray(raw, action, extraSecrets);
      if (rows.length > 1) {
        throw new Error(`${action}: PostgREST returned ${rows.length} rows for single id ${id}`);
      }
      if (rows.length === 0) {
        return null;
      }
      const row = rows[0]!;
      const hasUrl = hasOwnStrict(row, target.column);
      if (hasUrl === OWN_PROP_THREW || !hasUrl) {
        throw new Error(
          `${action}: PostgREST returned a malformed row at index 0 (missing ${target.column})`
        );
      }
      const url = readOwnPropStrict(row, target.column);
      if (url === null) {
        return null;
      }
      if (typeof url !== 'string') {
        throw new Error(
          `${action}: PostgREST returned a malformed row at index 0 (invalid ${target.column})`
        );
      }
      return url;
    },
    async updateUrl(target, id, oldUrl, newUrl) {
      const action = `update ${target.table} ${id}`;
      const raw = await supabase
        .from(target.table)
        .update({ [target.column]: newUrl })
        .eq('id', id)
        .eq(target.column, oldUrl)
        .select('id');
      const rows = readStripPostgrestArray(raw, action, extraSecrets);
      if (rows.length === 0) {
        return false;
      }
      if (rows.length > 1) {
        throw new Error(`${action}: PostgREST updated ${rows.length} rows for single id ${id}`);
      }
      const actualId = readRequiredId(rows[0]!, 'id', action, 0);
      if (actualId !== id) {
        throw new Error(
          `${action}: PostgREST updated unexpected row id ${actualId} (expected ${id})`
        );
      }
      return true;
    },
  };
}

export interface StripLocaleUrlPrefixDeps {
  readonly createClientFn?: (
    env?: Record<string, string | undefined>
  ) => Promise<RateSupabaseClient> | RateSupabaseClient;
  readonly writeSnapshot?: StripSnapshotWriter;
  readonly announce?: (line: string) => void;
}

function snapshotStripEnv(
  env: Record<string, string | undefined>,
  caller: string
): {
  readonly forwardedEnv: Record<string, string | undefined>;
  readonly runSecrets: readonly string[];
} {
  const forwardedEnv: Record<string, string | undefined> = {};
  const runSecrets: string[] = [];
  for (const key of ENV_SECRET_KEYS) {
    const value = readOwnPropStrict(env, key);
    if (value === OWN_PROP_THREW) {
      throw new Error(`${caller}: environment variable "${key}" could not be read`);
    }
    if (value === undefined) continue;
    if (typeof value !== 'string') {
      throw new Error(`${caller}: environment variable "${key}" must be a string`);
    }
    forwardedEnv[key] = value;
    appendEnvSecretVariants(runSecrets, key, value);
  }
  return { forwardedEnv, runSecrets };
}

/** The job against the database the environment names. */
export async function stripLocaleUrlPrefix(
  args: StripArgs,
  env: Record<string, string | undefined> = process.env,
  deps?: StripLocaleUrlPrefixDeps
): Promise<StripResult> {
  const validArgs = validateStripArgs(args, 'stripLocaleUrlPrefix', 'strip');
  const safeEnv = validateEnvObject(env, 'stripLocaleUrlPrefix');
  let createClientFn: StripLocaleUrlPrefixDeps['createClientFn'];
  let writeSnapshotFn: StripSnapshotWriter | undefined;
  let announceFn: ((line: string) => void) | undefined;
  if (deps !== undefined) {
    if (!isPlainRecord(deps)) {
      throw new Error('stripLocaleUrlPrefix: deps must be a plain object');
    }
    const unsafeDepsKey = hasUnsafeOwnKey(deps);
    if (unsafeDepsKey === OWN_PROP_THREW || unsafeDepsKey) {
      throw new Error('stripLocaleUrlPrefix: deps contains an unsafe property key');
    }
    createClientFn = readOptionalFn<NonNullable<StripLocaleUrlPrefixDeps['createClientFn']>>(
      deps,
      'createClientFn',
      'stripLocaleUrlPrefix'
    );
    writeSnapshotFn = readOptionalFn<StripSnapshotWriter>(
      deps,
      'writeSnapshot',
      'stripLocaleUrlPrefix'
    );
    announceFn = readOptionalFn<(line: string) => void>(deps, 'announce', 'stripLocaleUrlPrefix');
  }
  const { forwardedEnv, runSecrets } = snapshotStripEnv(safeEnv, 'stripLocaleUrlPrefix');
  const writeSnapshot =
    writeSnapshotFn ?? createStripSnapshotWriter(validArgs.snapshotDir ?? DEFAULT_SNAPSHOT_DIR);
  const clientFactory = createClientFn ?? createRateSupabaseClientFromEnv;
  let client: RateSupabaseClient;
  try {
    client = await clientFactory(forwardedEnv);
  } catch (err) {
    throw new Error(redactErrorText(err, runSecrets));
  }
  const store = createSupabaseStripStore(client, runSecrets);
  try {
    return await runStripWithSecrets(
      store,
      validArgs,
      {
        writeSnapshot,
        announce: announceFn ?? (line => process.stdout.write(`${line}\n`)),
      },
      runSecrets
    );
  } catch (err) {
    throw new Error(redactErrorText(err, runSecrets, MAX_REDACT_INPUT_LENGTH));
  }
}

function readEntryArgv1(argvOrEntry: unknown): string | null {
  if (typeof argvOrEntry === 'string') {
    if (
      argvOrEntry.length === 0 ||
      argvOrEntry.length > MAX_PATH_ARG_LENGTH ||
      /\p{Cc}/u.test(argvOrEntry) ||
      hasLoneSurrogate(argvOrEntry)
    ) {
      return null;
    }
    return argvOrEntry;
  }
  if (!isPlainArray(argvOrEntry)) return null;
  if (hasUnsafeOwnKey(argvOrEntry) !== false) return null;
  try {
    if (!Object.hasOwn(argvOrEntry, 1)) return null;
    const desc = Object.getOwnPropertyDescriptor(argvOrEntry, 1);
    if (!desc) return null;
    if (desc.enumerable !== true) return null;
    if (
      (Object.hasOwn(desc, 'get') || Object.hasOwn(desc, 'set')) &&
      typeof desc.get !== 'function'
    ) {
      return null;
    }
    const value = (argvOrEntry as unknown[])[1];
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

export function isDirectExecution(...args: [argv1?: unknown, moduleUrl?: unknown]): boolean {
  const argvOrEntry =
    args.length >= 1 ? args[0] : typeof process !== 'undefined' ? process.argv : undefined;
  const moduleUrl = args.length >= 2 ? args[1] : import.meta.url;
  const entryArg = readEntryArgv1(argvOrEntry);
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

export interface RevertLocaleUrlPrefixDeps {
  readonly createClientFn?: (
    env?: Record<string, string | undefined>
  ) => Promise<RateSupabaseClient> | RateSupabaseClient;
  readonly loadSnapshotFn?: typeof loadStripSnapshotFile;
  readonly announce?: (line: string) => void;
}

/** Reverts a previous strip snapshot against the database the environment names. */
export async function revertLocaleUrlPrefix(
  args: StripArgs,
  env: Record<string, string | undefined> = process.env,
  deps?: RevertLocaleUrlPrefixDeps
): Promise<{ dryRun: boolean; plan: RevertPlan; written: number }> {
  const validArgs = validateStripArgs(args, 'revertLocaleUrlPrefix', 'revert');
  if (validArgs.revert === undefined) {
    throw new Error('revertLocaleUrlPrefix requires args.revert (snapshot path): nothing written');
  }
  const safeEnv = validateEnvObject(env, 'revertLocaleUrlPrefix');
  let createClientFn: RevertLocaleUrlPrefixDeps['createClientFn'];
  let loadSnapshotFn: RevertLocaleUrlPrefixDeps['loadSnapshotFn'];
  let announceFn: ((line: string) => void) | undefined;
  if (deps !== undefined) {
    if (!isPlainRecord(deps)) {
      throw new Error('revertLocaleUrlPrefix: deps must be a plain object');
    }
    const unsafeDepsKey = hasUnsafeOwnKey(deps);
    if (unsafeDepsKey === OWN_PROP_THREW || unsafeDepsKey) {
      throw new Error('revertLocaleUrlPrefix: deps contains an unsafe property key');
    }
    createClientFn = readOptionalFn<NonNullable<RevertLocaleUrlPrefixDeps['createClientFn']>>(
      deps,
      'createClientFn',
      'revertLocaleUrlPrefix'
    );
    loadSnapshotFn = readOptionalFn<NonNullable<RevertLocaleUrlPrefixDeps['loadSnapshotFn']>>(
      deps,
      'loadSnapshotFn',
      'revertLocaleUrlPrefix'
    );
    announceFn = readOptionalFn<(line: string) => void>(deps, 'announce', 'revertLocaleUrlPrefix');
  }
  const { forwardedEnv, runSecrets } = snapshotStripEnv(safeEnv, 'revertLocaleUrlPrefix');
  let snapshot: StripSnapshot;
  try {
    snapshot = await (loadSnapshotFn ?? loadStripSnapshotFile)(validArgs.revert);
  } catch (err) {
    throw new Error(redactErrorText(err, runSecrets));
  }
  const clientFactory = createClientFn ?? createRateSupabaseClientFromEnv;
  let client: RateSupabaseClient;
  try {
    client = await clientFactory(forwardedEnv);
  } catch (err) {
    throw new Error(redactErrorText(err, runSecrets));
  }
  const store = createSupabaseStripStore(client, runSecrets);
  try {
    return await runRevertWithSecrets(
      store,
      snapshot,
      validArgs,
      {
        announce: announceFn ?? (line => process.stdout.write(`${line}\n`)),
      },
      runSecrets
    );
  } catch (err) {
    throw new Error(redactErrorText(err, runSecrets, MAX_REDACT_INPUT_LENGTH));
  }
}

if (isDirectExecution()) {
  void (async () => {
    loadDotenv();
    const rawArgv =
      typeof process !== 'undefined' && isPlainArray(process.argv) ? process.argv : [];
    const args = parseStripArgs(rawArgv.slice(2));
    if (args.revert !== undefined) {
      const result = await revertLocaleUrlPrefix(args, process.env);
      if (result.dryRun) {
        process.stdout.write(
          `${formatRevertPlan(result.plan)}\ndry run: nothing written; to restore: --revert ${args.revert} --apply --expect ${result.plan.reverts.length} --plan-hash ${stripRevertPlanHash(result.plan)}\n`
        );
      } else {
        process.stdout.write(`restored: ${result.written} row(s)\n`);
      }
      return;
    }
    const result = await stripLocaleUrlPrefix(args);
    if (result.dryRun) {
      process.stdout.write(`${formatStripPlan(result.plan)}\n`);
      process.stdout.write(
        result.plan.blocked.length > 0
          ? `dry run: nothing written; ${result.plan.blocked.length} row(s) are blocked: fix them before an apply\n`
          : `dry run: nothing written; to apply: --apply --expect ${result.plan.changes.length} --plan-hash ${stripPlanHash(result.plan)}\n`
      );
      const pin = onlyHint(result.plan.changes.map(c => rowKey(c.table, c.id)));
      if (pin !== null) process.stdout.write(`to pin this plan: ${pin}\n`);
    } else {
      process.stdout.write(`applied: ${result.written} row(s) stripped\n`);
    }
  })().catch((err: unknown) => {
    try {
      const env = typeof process !== 'undefined' ? process.env : undefined;
      logger.error('strip.fatal', `Strip run failed: ${formatErrorMessage(err, env)}`);
    } catch {
      // Never allow fatal error logging failure to trigger an unhandled rejection.
    }
    process.exitCode = 1;
  });
}
