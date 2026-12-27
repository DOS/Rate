/**
 * `audit:duplicates` (DOS/Rate#3641): a read-only report of published masters that share a strong
 * source id (Overture, OSM, Mytour, Pasgo or Google place id for places, GTIN for products, the
 * official site's host for organisations), with a survivor proposal for each group and the
 * `copy=survivor` pairs that `place-merges-apply` takes. Nothing is written: it runs against
 * Production: it makes no write call (read-only by construction; a key that can only read also works).
 *
 * A report, not a gate: findings never change the exit code (0). Only a failure to run (a missing
 * env, a failed read) exits 1.
 *
 * The strong ids come from what the database holds today: `place_details.source_ids` for places,
 * a GTIN/EAN/barcode key in `master_products.metadata` or `.specifications` for products, a
 * website key in `metadata` or `specifications` for organisations, and `place_details.google_place_id`
 * (a column that may not exist yet) for places. The
 * report states how many masters carry each kind, so "0 groups" is never mistaken for "checked
 * and clean" when a kind has no data.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm exec tsx src/shopee/jobs/audit-duplicates.ts [--format markdown|json|pairs]
 * `pairs` prints only the clear-cut place pairs, one `copy=survivor` per line. `rekey-pairs` prints
 * `old_key=survivor_key` per line for the published product masters left with no listing because
 * their listing moved to another key (DOS/Rate#3681): the input of `rekey-previous-slugs --pairs`.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import {
  buildReport,
  collectStrongIds,
  findSharedIdMemberSets,
  formatMarkdown,
  formatPairs,
  formatRekeyPairs,
  PLACE_SOURCE_ID_KINDS,
  planDuplicateGroups,
  planEmptiedMasters,
  type AuditMaster,
  type DuplicateAuditReport,
  type EmptiedMasterCandidate,
  type ProductMasterState,
  type EntityKind,
  type OrphanCitations,
  type StrongIdKind,
} from '../duplicate-audit.js';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('AuditDuplicatesJob');

type Row = Record<string, unknown>;

export const PAGE_SIZE = 1000;
export const MAX_PAGES = 1000;
export const MAX_TOTAL_ROWS = 500_000;
const ID_CHUNK = 100;
const MAX_CLI_ARGS = 64;
const MAX_CLI_ARG_LENGTH = 1024;
const MIN_SUPABASE_KEY_LENGTH = 16;
const MAX_SUPABASE_KEY_LENGTH = 4096;

const ENTITY_KINDS: readonly EntityKind[] = ['place', 'product', 'organization'];
const GTIN_KEYS = ['gtin', 'gtin8', 'gtin12', 'gtin13', 'gtin14', 'ean', 'ean13', 'barcode'];
const SITE_KEYS = ['website', 'officialsite', 'officialwebsite', 'official_website', 'domain'];

const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const OWN_PROP_WRITE_ONLY = Symbol('OWN_PROP_WRITE_ONLY');
const MALFORMED_ENVELOPE = Symbol('MALFORMED_ENVELOPE');

const READ_ALLOWED_HTTP_STATUSES: ReadonlySet<number> = new Set([200, 206]);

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

const MISSING_GOOGLE_PLACE_ID_COLUMN_RE =
  /(?:^|[\s."'])google_place_id(?:["']|\b)\s+does not exist\b/i;

const PLACEHOLDER_KEY_EXACT_RE =
  /^(?:<.*>|\[.*\]|\{.*\}|\$\{.*\}|placeholder|changeme|change[-_]?me|replace[-_]?me|replace[-_]?with.*|todo|fixme|dummy|fake|example|sample|redacted|unset|none|null|undefined|empty|test|demo|secret|apikey|api[-_]?key|supabase[-_]?(?:secret[-_]?)?key|service[-_]?role[-_]?key|anon[-_]?key|your[-_].*)$/i;

const PLACEHOLDER_KEY_SEGMENT_RE =
  /(?:^|[-_.])(?:placeholder|changeme|change[-_]?me|replace[-_]?me|replace[-_]?with|your[-_]?(?:supabase|secret|api|service|anon)?[-_]?key|dummy|fake[-_]?key|example[-_]?key|xxx+)(?:$|[-_.])/i;

const REPEATED_SINGLE_CHAR_RE = /^(.)\1+$/;
const PRINTABLE_ASCII_RE = /^[\x21-\x7E]+$/;

export type OutputFormat = 'markdown' | 'json' | 'pairs' | 'rekey-pairs';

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

function sanitizeText(value: unknown, maxUnits = 500): string {
  if (typeof value !== 'string') return '';
  return sliceWellFormedUtf16(value.replace(/\p{Cc}+/gu, ' ').trim(), maxUnits).trimEnd();
}

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeIsPromise(value: unknown): value is Promise<unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return value instanceof Promise;
  } catch {
    return false;
  }
}

function safeIsDate(value: unknown): value is Date {
  try {
    return value instanceof Date;
  } catch {
    return false;
  }
}

function safeIsMap(value: unknown): value is Map<unknown, unknown> {
  try {
    return value instanceof Map;
  } catch {
    return false;
  }
}

function safeIsSet(value: unknown): value is Set<unknown> {
  try {
    return value instanceof Set;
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
    return Object.prototype.hasOwnProperty.call(obj, key);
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
    return !Object.prototype.hasOwnProperty.call(value, '__proto__');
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
    return true;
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

function readEnvelopePropStrict(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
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

function readSafeOwnProp(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  const value = readEnvelopePropStrict(obj, key);
  if (value === OWN_PROP_THREW || value === OWN_PROP_WRITE_ONLY) {
    return undefined;
  }
  return value;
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
      if (Object.prototype.hasOwnProperty.call(cur, methodName)) {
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
  if (!desc || !('value' in desc)) {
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

function readCliArg(argv: readonly unknown[], index: number): string {
  const present = hasOwnStrict(argv, String(index));
  if (present === OWN_PROP_THREW) {
    throw new Error(`Argument at index ${index} could not be inspected`);
  }
  if (!present) {
    throw new Error(`Sparse argument at index ${index}`);
  }
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(argv, index);
  } catch {
    throw new Error(`Argument at index ${index} could not be read`);
  }
  if (!desc || (('get' in desc || 'set' in desc) && typeof desc.get !== 'function')) {
    throw new Error(`Argument at index ${index} is a write-only accessor`);
  }
  let value: unknown;
  try {
    value = (argv as Record<number, unknown>)[index];
  } catch {
    throw new Error(`Argument at index ${index} getter threw`);
  }
  if (typeof value !== 'string') {
    throw new Error(`Argument at index ${index} must be a string`);
  }
  if (value.length > MAX_CLI_ARG_LENGTH) {
    throw new Error(`Argument at index ${index} exceeds maximum length (${MAX_CLI_ARG_LENGTH})`);
  }
  if (/\p{Cc}/u.test(value)) {
    throw new Error(`Argument at index ${index} contains control characters`);
  }
  if (!isWellFormedUtf16(value)) {
    throw new Error(`Argument at index ${index} contains a lone surrogate`);
  }
  return value;
}

export function parseArgs(argv: readonly string[]): { format: OutputFormat } {
  if (!safeIsArray(argv)) {
    throw new Error('Arguments must be an array');
  }
  let len: unknown;
  try {
    len = argv.length;
  } catch {
    throw new Error('Arguments length could not be read');
  }
  if (typeof len !== 'number' || !Number.isInteger(len) || len < 0 || Object.is(len, -0)) {
    throw new Error('Arguments length is invalid');
  }
  if (len > MAX_CLI_ARGS) {
    throw new Error(`Too many arguments (max ${MAX_CLI_ARGS})`);
  }

  let format: OutputFormat = 'markdown';
  let formatSeen = false;
  for (let i = 0; i < len; i += 1) {
    const arg = readCliArg(argv, i);
    if (arg === '--format' || arg.startsWith('--format=')) {
      if (formatSeen) {
        throw new Error('Duplicate --format argument');
      }
      let value: string | undefined;
      if (arg.startsWith('--format=')) {
        value = arg.slice('--format='.length);
      } else if (i + 1 < len) {
        value = readCliArg(argv, i + 1);
        i += 1;
      } else {
        value = undefined;
      }
      if (
        value !== 'markdown' &&
        value !== 'json' &&
        value !== 'pairs' &&
        value !== 'rekey-pairs'
      ) {
        throw new Error(
          `--format must be markdown, json, pairs or rekey-pairs, got ${JSON.stringify(value)}`
        );
      }
      format = value;
      formatSeen = true;
    } else {
      throw new Error(`Unknown argument ${JSON.stringify(arg)}`);
    }
  }
  return { format };
}

export const str = (row: Row, key: string): string => {
  const v = readSafeOwnProp(row, key);
  return typeof v === 'string' ? v : '';
};

export const strOrNull = (row: Row, key: string): string | null => {
  const v = readSafeOwnProp(row, key);
  return typeof v === 'string' && v !== '' ? v : null;
};

export const num = (row: Row, key: string): number | null => {
  const v = readSafeOwnProp(row, key);
  if (typeof v === 'number') {
    return Number.isFinite(v) ? (Object.is(v, -0) ? 0 : v) : null;
  }
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (trimmed === '') return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? (Object.is(n, -0) ? 0 : n) : null;
  }
  return null;
};

export const obj = (row: Row, key: string): Row => {
  const v = readSafeOwnProp(row, key);
  return isPlainEnvelope(v) ? v : {};
};

/** The value under the first safe own key that matches `keys` case-insensitively. */
export const pick = (source: Row, keys: readonly string[]): unknown => {
  if (!isPlainEnvelope(source) || !safeIsArray(keys)) {
    return undefined;
  }
  const wanted = new Set<string>();
  let keysLen = 0;
  try {
    keysLen = keys.length;
  } catch {
    return undefined;
  }
  for (let i = 0; i < keysLen; i += 1) {
    const present = hasOwnStrict(keys, String(i));
    if (present !== true) continue;
    let k: unknown;
    try {
      k = keys[i];
    } catch {
      continue;
    }
    if (typeof k === 'string' && !isUnsafeObjectKey(k)) {
      wanted.add(k.toLowerCase());
    }
  }
  if (wanted.size === 0) return undefined;

  let ownKeys: string[];
  try {
    ownKeys = Object.keys(source);
  } catch {
    return undefined;
  }
  for (let i = 0; i < ownKeys.length; i += 1) {
    const k = ownKeys[i]!;
    if (isUnsafeObjectKey(k) || !wanted.has(k.toLowerCase())) continue;
    const v = readSafeOwnProp(source, k);
    if (v !== null && v !== undefined && v !== '') return v;
  }
  return undefined;
};

type ThenResolution =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'fn';
      readonly fn: (
        onFulfilled: (v: unknown) => void,
        onRejected: (err: unknown) => void
      ) => unknown;
    }
  | { readonly kind: 'malformed' };

function wrapResolvedRaw(raw: unknown): { readonly raw: unknown } {
  const box = Object.create(null) as { raw: unknown };
  box.raw = raw;
  return box;
}

function resolveThenHandler(value: unknown): ThenResolution {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return { kind: 'none' };
  }
  if (safeIsArray(value)) {
    return { kind: 'none' };
  }
  try {
    let cur: object | null = value;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, 'then')) {
        const desc = Object.getOwnPropertyDescriptor(cur, 'then');
        if (!desc) {
          return { kind: 'malformed' };
        }
        if ('get' in desc || 'set' in desc) {
          if (typeof desc.get !== 'function') {
            return { kind: 'malformed' };
          }
          const candidate = desc.get.call(value);
          if (typeof candidate !== 'function') {
            return { kind: 'malformed' };
          }
          return {
            kind: 'fn',
            fn: (candidate as (...args: unknown[]) => unknown).bind(value) as (
              onFulfilled: (v: unknown) => void,
              onRejected: (err: unknown) => void
            ) => unknown,
          };
        }
        if (typeof desc.value === 'function') {
          return {
            kind: 'fn',
            fn: (desc.value as (...args: unknown[]) => unknown).bind(value) as (
              onFulfilled: (v: unknown) => void,
              onRejected: (err: unknown) => void
            ) => unknown,
          };
        }
        return { kind: 'none' };
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return { kind: 'none' };
  } catch {
    return { kind: 'malformed' };
  }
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

function sanitizeResolvedValue(v: unknown): unknown {
  if ((typeof v === 'object' || typeof v === 'function') && v !== null) {
    try {
      Object.getPrototypeOf(v);
    } catch {
      return MALFORMED_ENVELOPE;
    }
    if (hasAccessorThenTrap(v)) {
      return MALFORMED_ENVELOPE;
    }
  }
  return v;
}

export async function awaitQueryResult(value: unknown): Promise<{ readonly raw: unknown }> {
  if (safeIsPromise(value)) {
    const resolved = await value;
    return wrapResolvedRaw(sanitizeResolvedValue(resolved));
  }
  if ((typeof value === 'object' || typeof value === 'function') && value !== null) {
    try {
      Object.getPrototypeOf(value);
    } catch {
      return wrapResolvedRaw(MALFORMED_ENVELOPE);
    }
  }
  const thenRes = resolveThenHandler(value);
  if (thenRes.kind === 'malformed') {
    return wrapResolvedRaw(MALFORMED_ENVELOPE);
  }
  if (thenRes.kind === 'none') {
    return wrapResolvedRaw(sanitizeResolvedValue(value));
  }
  return await new Promise<{ readonly raw: unknown }>((resolve, reject) => {
    let settled = false;
    const finish = (v: unknown) => {
      if (settled) return;
      settled = true;
      resolve(wrapResolvedRaw(sanitizeResolvedValue(v)));
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    try {
      thenRes.fn(v => {
        if (safeIsPromise(v)) {
          v.then(finish, fail);
          return;
        }
        finish(v);
      }, fail);
    } catch (err) {
      fail(err);
    }
  });
}

type HttpStatusClassification =
  | { readonly kind: 'omitted'; readonly status: undefined }
  | { readonly kind: 'ok_read'; readonly status: number }
  | { readonly kind: 'outage'; readonly status: number; readonly described: string }
  | { readonly kind: 'other_http'; readonly status: number; readonly described: string }
  | { readonly kind: 'invalid'; readonly status: undefined; readonly described: string };

function describeInvalidStatus(raw: unknown): string {
  if (Object.is(raw, -0)) return '-0';
  if (typeof raw === 'number') return String(raw);
  if (raw === null) return 'null';
  return typeof raw;
}

function classifyHttpStatus(rawStatus: unknown): HttpStatusClassification {
  if (rawStatus === undefined) {
    return { kind: 'omitted', status: undefined };
  }
  if (
    typeof rawStatus !== 'number' ||
    !Number.isInteger(rawStatus) ||
    Object.is(rawStatus, -0) ||
    rawStatus < 0 ||
    rawStatus > 599
  ) {
    return { kind: 'invalid', status: undefined, described: describeInvalidStatus(rawStatus) };
  }
  if (rawStatus === 0) {
    return { kind: 'outage', status: 0, described: '0' };
  }
  if (rawStatus < 100) {
    return { kind: 'invalid', status: undefined, described: String(rawStatus) };
  }
  if (READ_ALLOWED_HTTP_STATUSES.has(rawStatus)) {
    return { kind: 'ok_read', status: rawStatus };
  }
  if (
    rawStatus < 200 ||
    rawStatus === 204 ||
    rawStatus === 205 ||
    (rawStatus >= 300 && rawStatus < 400) ||
    rawStatus === 408 ||
    rawStatus === 429 ||
    rawStatus >= 500
  ) {
    return { kind: 'outage', status: rawStatus, described: String(rawStatus) };
  }
  return { kind: 'other_http', status: rawStatus, described: String(rawStatus) };
}

export function isOutageHttpStatus(rawStatus: unknown): boolean {
  const classified = classifyHttpStatus(rawStatus);
  return classified.kind === 'outage' || classified.kind === 'invalid';
}

function readNonPlainErrorMessage(rawError: unknown): string {
  if (typeof rawError === 'string') {
    return sanitizeText(rawError) || 'error';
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
  if (typeof rawError === 'symbol') {
    return 'unexpected error value (symbol)';
  }
  if (
    typeof rawError !== 'object' ||
    rawError === null ||
    safeIsArray(rawError) ||
    safeIsDate(rawError) ||
    safeIsMap(rawError) ||
    safeIsSet(rawError)
  ) {
    return 'malformed non-plain error';
  }
  try {
    if (rawError instanceof Error) {
      return sanitizeText(rawError.message) || 'malformed non-plain error';
    }
  } catch {
    return 'malformed non-plain error';
  }
  return 'malformed non-plain error';
}

function validateAndSanitizeRow(
  row: unknown,
  index: number
): { ok: true; row: Row } | { ok: false; problem: string } {
  if (!isPlainEnvelope(row)) {
    return { ok: false, problem: `PostgREST returned non-plain row at index ${index}` };
  }
  let ownKeys: Array<string | symbol>;
  try {
    ownKeys = Reflect.ownKeys(row);
  } catch {
    return { ok: false, problem: `PostgREST returned unreadable row at index ${index}` };
  }
  let hasAccessor = false;
  let copy: Row | null = null;
  for (let k = 0; k < ownKeys.length; k += 1) {
    const key = ownKeys[k]!;
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(row, key);
    } catch {
      return { ok: false, problem: `PostgREST returned unreadable row property at index ${index}` };
    }
    if (!desc) {
      return { ok: false, problem: `PostgREST returned unreadable row property at index ${index}` };
    }
    if ('get' in desc || 'set' in desc) {
      if (typeof desc.get !== 'function') {
        return {
          ok: false,
          problem: `PostgREST returned write-only row property at index ${index}`,
        };
      }
      let value: unknown;
      try {
        value = desc.get.call(row);
      } catch {
        return {
          ok: false,
          problem: `PostgREST returned throwing row getter at index ${index}`,
        };
      }
      if (!hasAccessor) {
        hasAccessor = true;
        copy = {};
        for (let prev = 0; prev < k; prev += 1) {
          const prevKey = ownKeys[prev]!;
          if (typeof prevKey === 'string' && !isUnsafeObjectKey(prevKey)) {
            const prevDesc = Object.getOwnPropertyDescriptor(row, prevKey);
            if (prevDesc && 'value' in prevDesc) {
              defineOwnDataProp(copy, prevKey, prevDesc.value, Boolean(prevDesc.enumerable));
            }
          }
        }
      }
      if (copy && typeof key === 'string' && !isUnsafeObjectKey(key)) {
        defineOwnDataProp(copy, key, value, Boolean(desc.enumerable));
      }
    } else if (copy && typeof key === 'string' && !isUnsafeObjectKey(key)) {
      defineOwnDataProp(copy, key, desc.value, Boolean(desc.enumerable));
    }
  }
  return { ok: true, row: copy ?? row };
}

export interface PostgrestReadEnvelopeValidationOptions {
  readonly maxPageSize?: number;
}

export type PostgrestReadEnvelopeResult =
  | {
      readonly ok: true;
      readonly rows: Row[];
      readonly status: number | undefined;
      readonly nestedStatus: undefined;
      readonly errorCode: null;
      readonly errorMessage: null;
      readonly isOutage: false;
      readonly isMissingGooglePlaceIdColumn: false;
    }
  | {
      readonly ok: false;
      readonly rows: null;
      readonly status: number | undefined;
      readonly nestedStatus: number | undefined;
      readonly errorCode: string | null;
      readonly errorMessage: string;
      readonly isOutage: boolean;
      readonly isMissingGooglePlaceIdColumn: boolean;
    };

function failEnvelope(
  errorMessage: string,
  extra: {
    readonly status?: number | undefined;
    readonly nestedStatus?: number | undefined;
    readonly errorCode?: string | null;
    readonly isOutage?: boolean;
    readonly isMissingGooglePlaceIdColumn?: boolean;
  } = {}
): PostgrestReadEnvelopeResult {
  return {
    ok: false,
    rows: null,
    status: extra.status,
    nestedStatus: extra.nestedStatus,
    errorCode: extra.errorCode ?? null,
    errorMessage,
    isOutage: extra.isOutage ?? false,
    isMissingGooglePlaceIdColumn: extra.isMissingGooglePlaceIdColumn ?? false,
  };
}

/**
 * Validates a PostgREST read response envelope strictly and fail-closed.
 * Allows omitted `status` (`undefined`), `200`, or `206` on clean `{ data: Row[], error: null }`
 * responses while rejecting malformed/revoked/own-`__proto__` envelopes, write-only/throwing
 * accessors, empty envelopes, outage/non-read HTTP statuses, non-null errors (with nested
 * `error.status` outage precedence), missing/non-array/sparse/oversized `data`, and
 * non-plain/own-`__proto__`/throwing-getter rows.
 */
export function validatePostgrestReadEnvelope(
  raw: unknown,
  options?: PostgrestReadEnvelopeValidationOptions
): PostgrestReadEnvelopeResult {
  let maxPageSize = PAGE_SIZE;
  if (options !== undefined) {
    if (!isPlainEnvelope(options)) {
      return failEnvelope('Invalid read envelope validation options');
    }
    const rawMax = readEnvelopePropStrict(options, 'maxPageSize');
    if (rawMax === OWN_PROP_THREW || rawMax === OWN_PROP_WRITE_ONLY) {
      return failEnvelope('Invalid read envelope validation options');
    }
    if (rawMax !== undefined) {
      if (
        typeof rawMax !== 'number' ||
        !Number.isInteger(rawMax) ||
        rawMax < 1 ||
        rawMax > PAGE_SIZE ||
        Object.is(rawMax, -0)
      ) {
        return failEnvelope('Invalid maxPageSize option');
      }
      maxPageSize = rawMax;
    }
  }

  if (!isPlainEnvelope(raw)) {
    return failEnvelope('PostgREST returned a malformed response envelope');
  }

  const hasError = hasOwnStrict(raw, 'error');
  const hasData = hasOwnStrict(raw, 'data');
  const hasStatus = hasOwnStrict(raw, 'status');
  if (hasError === OWN_PROP_THREW || hasData === OWN_PROP_THREW || hasStatus === OWN_PROP_THREW) {
    return failEnvelope('PostgREST returned an unreadable response envelope');
  }

  const rawStatus = hasStatus ? readEnvelopePropStrict(raw, 'status') : undefined;
  if (rawStatus === OWN_PROP_THREW) {
    return failEnvelope('PostgREST response status getter threw', { isOutage: true });
  }
  if (rawStatus === OWN_PROP_WRITE_ONLY) {
    return failEnvelope('PostgREST response status is a write-only accessor', { isOutage: true });
  }

  const rawError = hasError ? readEnvelopePropStrict(raw, 'error') : undefined;
  if (rawError === OWN_PROP_THREW) {
    return failEnvelope('PostgREST response error getter threw');
  }
  if (rawError === OWN_PROP_WRITE_ONLY) {
    return failEnvelope('PostgREST response error is a write-only accessor');
  }

  const rawData = hasData ? readEnvelopePropStrict(raw, 'data') : undefined;
  if (rawData === OWN_PROP_THREW) {
    return failEnvelope('PostgREST response data getter threw');
  }
  if (rawData === OWN_PROP_WRITE_ONLY) {
    return failEnvelope('PostgREST response data is a write-only accessor');
  }

  const topStatus = classifyHttpStatus(rawStatus);

  if (hasError && rawError !== null && rawError !== undefined) {
    const topIsOutage = topStatus.kind === 'outage' || topStatus.kind === 'invalid';
    if (!isPlainEnvelope(rawError)) {
      const msg = readNonPlainErrorMessage(rawError);
      return failEnvelope(
        topIsOutage ? `PostgREST outage (HTTP ${topStatus.described}): ${msg}` : msg,
        {
          status: topStatus.status,
          isOutage: topIsOutage,
          isMissingGooglePlaceIdColumn: false,
        }
      );
    }

    const errHasStatus = hasOwnStrict(rawError, 'status');
    const errHasStatusCode = hasOwnStrict(rawError, 'statusCode');
    const errHasCode = hasOwnStrict(rawError, 'code');
    const errHasMessage = hasOwnStrict(rawError, 'message');
    const errHasDetails = hasOwnStrict(rawError, 'details');
    if (
      errHasStatus === OWN_PROP_THREW ||
      errHasStatusCode === OWN_PROP_THREW ||
      errHasCode === OWN_PROP_THREW ||
      errHasMessage === OWN_PROP_THREW ||
      errHasDetails === OWN_PROP_THREW
    ) {
      return failEnvelope('PostgREST response error object is unreadable', {
        status: topStatus.status,
        isOutage: true,
        isMissingGooglePlaceIdColumn: false,
      });
    }

    const rawNestedStatus = errHasStatus ? readEnvelopePropStrict(rawError, 'status') : undefined;
    if (rawNestedStatus === OWN_PROP_THREW) {
      return failEnvelope('PostgREST error.status getter threw', {
        status: topStatus.status,
        isOutage: true,
        isMissingGooglePlaceIdColumn: false,
      });
    }
    if (rawNestedStatus === OWN_PROP_WRITE_ONLY) {
      return failEnvelope('PostgREST error.status is a write-only accessor', {
        status: topStatus.status,
        isOutage: true,
        isMissingGooglePlaceIdColumn: false,
      });
    }

    const rawNestedStatusCode = errHasStatusCode
      ? readEnvelopePropStrict(rawError, 'statusCode')
      : undefined;
    if (rawNestedStatusCode === OWN_PROP_THREW) {
      return failEnvelope('PostgREST error.statusCode getter threw', {
        status: topStatus.status,
        isOutage: true,
        isMissingGooglePlaceIdColumn: false,
      });
    }
    if (rawNestedStatusCode === OWN_PROP_WRITE_ONLY) {
      return failEnvelope('PostgREST error.statusCode is a write-only accessor', {
        status: topStatus.status,
        isOutage: true,
        isMissingGooglePlaceIdColumn: false,
      });
    }

    const rawCode = errHasCode ? readEnvelopePropStrict(rawError, 'code') : undefined;
    if (rawCode === OWN_PROP_THREW || rawCode === OWN_PROP_WRITE_ONLY) {
      return failEnvelope('PostgREST error.code accessor failed', {
        status: topStatus.status,
        isOutage: topIsOutage,
        isMissingGooglePlaceIdColumn: false,
      });
    }

    const rawMessage = errHasMessage ? readEnvelopePropStrict(rawError, 'message') : undefined;
    if (rawMessage === OWN_PROP_THREW || rawMessage === OWN_PROP_WRITE_ONLY) {
      return failEnvelope('PostgREST error.message accessor failed', {
        status: topStatus.status,
        isOutage: topIsOutage,
        isMissingGooglePlaceIdColumn: false,
      });
    }

    const rawDetails = errHasDetails ? readEnvelopePropStrict(rawError, 'details') : undefined;
    if (rawDetails === OWN_PROP_THREW || rawDetails === OWN_PROP_WRITE_ONLY) {
      return failEnvelope('PostgREST error.details accessor failed', {
        status: topStatus.status,
        isOutage: topIsOutage,
        isMissingGooglePlaceIdColumn: false,
      });
    }

    const nestedStatus = classifyHttpStatus(rawNestedStatus);
    const nestedStatusCode = classifyHttpStatus(rawNestedStatusCode);
    const nestedIsOutage =
      nestedStatus.kind === 'outage' ||
      nestedStatus.kind === 'invalid' ||
      nestedStatusCode.kind === 'outage' ||
      nestedStatusCode.kind === 'invalid';
    const isOutage = topIsOutage || nestedIsOutage;

    const cleanMessage = sanitizeText(rawMessage);
    const cleanDetails = sanitizeText(rawDetails);
    const cleanCode = typeof rawCode === 'string' ? sanitizeText(rawCode, 64) : '';
    const baseMessage = cleanMessage || cleanDetails || cleanCode || 'error';

    const topAllowsMissingColumn = topStatus.kind === 'omitted' || topStatus.status === 400;
    const nestedAllowsMissingColumn =
      (nestedStatus.kind === 'omitted' || nestedStatus.status === 400) &&
      (nestedStatusCode.kind === 'omitted' || nestedStatusCode.status === 400);
    const codeAllowsMissingColumn =
      rawCode === undefined ||
      rawCode === null ||
      (typeof rawCode === 'string' && rawCode === '42703');
    const messageMatchesMissingGooglePlaceId =
      typeof rawMessage === 'string' &&
      !/\brelation\b/i.test(cleanMessage) &&
      MISSING_GOOGLE_PLACE_ID_COLUMN_RE.test(cleanMessage);

    const isMissingGooglePlaceIdColumn =
      !isOutage &&
      topAllowsMissingColumn &&
      nestedAllowsMissingColumn &&
      codeAllowsMissingColumn &&
      messageMatchesMissingGooglePlaceId;

    const outageDesc = topIsOutage
      ? topStatus.described
      : nestedStatus.kind === 'outage' || nestedStatus.kind === 'invalid'
        ? nestedStatus.described
        : nestedStatusCode.kind === 'outage' || nestedStatusCode.kind === 'invalid'
          ? nestedStatusCode.described
          : '';

    return failEnvelope(
      isOutage ? `PostgREST outage (HTTP ${outageDesc}): ${baseMessage}` : baseMessage,
      {
        status: topStatus.status,
        nestedStatus: nestedStatus.status ?? nestedStatusCode.status,
        errorCode: cleanCode || null,
        isOutage,
        isMissingGooglePlaceIdColumn,
      }
    );
  }

  if (hasError && rawError === undefined) {
    return failEnvelope('PostgREST returned an incomplete response envelope with undefined error', {
      status: topStatus.status,
      isOutage: topStatus.kind === 'outage' || topStatus.kind === 'invalid',
    });
  }

  if (topStatus.kind === 'invalid') {
    return failEnvelope(`PostgREST returned invalid HTTP status (${topStatus.described})`, {
      isOutage: true,
    });
  }

  if (topStatus.kind === 'outage') {
    return failEnvelope(`PostgREST returned HTTP status ${topStatus.status}`, {
      status: topStatus.status,
      isOutage: true,
    });
  }

  if (topStatus.kind === 'other_http') {
    return failEnvelope(`PostgREST returned HTTP status ${topStatus.status}`, {
      status: topStatus.status,
      isOutage: false,
    });
  }

  if (!hasData && !hasError) {
    return failEnvelope('PostgREST returned an empty response envelope', {
      status: topStatus.status,
    });
  }

  if (!hasData) {
    return failEnvelope('PostgREST returned missing data', {
      status: topStatus.status,
    });
  }

  if (!isPlainArray(rawData)) {
    const desc = rawData === null ? 'null' : typeof rawData;
    return failEnvelope(`PostgREST returned non-array data (${desc})`, {
      status: topStatus.status,
    });
  }

  let rawLength: unknown;
  try {
    rawLength = rawData.length;
  } catch {
    return failEnvelope('PostgREST returned unreadable data length', {
      status: topStatus.status,
    });
  }
  if (
    typeof rawLength !== 'number' ||
    !Number.isInteger(rawLength) ||
    rawLength < 0 ||
    Object.is(rawLength, -0)
  ) {
    return failEnvelope('PostgREST returned invalid data length', {
      status: topStatus.status,
    });
  }
  if (rawLength > maxPageSize) {
    return failEnvelope(`PostgREST returned oversized page (${rawLength} > ${maxPageSize})`, {
      status: topStatus.status,
    });
  }

  const rows: Row[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    const present = hasOwnStrict(rawData, String(i));
    if (present === OWN_PROP_THREW) {
      return failEnvelope(`PostgREST returned unreadable row at index ${i}`, {
        status: topStatus.status,
      });
    }
    if (!present) {
      return failEnvelope(`PostgREST returned sparse array hole at index ${i}`, {
        status: topStatus.status,
      });
    }
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(rawData, i);
    } catch {
      return failEnvelope(`PostgREST returned unreadable row at index ${i}`, {
        status: topStatus.status,
      });
    }
    if (!desc || (('get' in desc || 'set' in desc) && typeof desc.get !== 'function')) {
      return failEnvelope(`PostgREST returned write-only row at index ${i}`, {
        status: topStatus.status,
      });
    }
    let item: unknown;
    try {
      item = (rawData as Record<number, unknown>)[i];
    } catch {
      return failEnvelope(`PostgREST returned throwing row getter at index ${i}`, {
        status: topStatus.status,
      });
    }
    const rowCheck = validateAndSanitizeRow(item, i);
    if (!rowCheck.ok) {
      return failEnvelope(rowCheck.problem, {
        status: topStatus.status,
      });
    }
    appendArrayElement(rows, rowCheck.row);
  }

  return {
    ok: true,
    rows,
    status: topStatus.status,
    nestedStatus: undefined,
    errorCode: null,
    errorMessage: null,
    isOutage: false,
    isMissingGooglePlaceIdColumn: false,
  };
}

export class PostgrestReadError extends Error {
  readonly page: number;
  readonly status: number | undefined;
  readonly nestedStatus: number | undefined;
  readonly errorCode: string | null;
  readonly isOutage: boolean;
  readonly isMissingGooglePlaceIdColumn: boolean;

  constructor(
    message: string,
    meta: {
      readonly page: number;
      readonly status?: number | undefined;
      readonly nestedStatus?: number | undefined;
      readonly errorCode?: string | null;
      readonly isOutage: boolean;
      readonly isMissingGooglePlaceIdColumn: boolean;
    }
  ) {
    super(message);
    this.name = 'PostgrestReadError';
    this.page = meta.page;
    this.status = meta.status;
    this.nestedStatus = meta.nestedStatus;
    this.errorCode = meta.errorCode ?? null;
    this.isOutage = meta.isOutage;
    this.isMissingGooglePlaceIdColumn = meta.isMissingGooglePlaceIdColumn;
  }
}

export interface ReadAllOptions {
  readonly pageSize?: number;
  readonly maxPages?: number;
  readonly maxTotalRows?: number;
}

function resolveReadAllOptions(options: ReadAllOptions | undefined): {
  readonly pageSize: number;
  readonly maxPages: number;
  readonly maxTotalRows: number;
} {
  if (options === undefined) {
    return { pageSize: PAGE_SIZE, maxPages: MAX_PAGES, maxTotalRows: MAX_TOTAL_ROWS };
  }
  if (!isPlainEnvelope(options)) {
    throw new Error('readAll options must be a plain object');
  }
  const parseBound = (key: string, fallback: number, ceiling: number): number => {
    const raw = readEnvelopePropStrict(options, key);
    if (raw === OWN_PROP_THREW || raw === OWN_PROP_WRITE_ONLY) {
      throw new Error(`Invalid readAll option: ${key}`);
    }
    if (raw === undefined) return fallback;
    if (
      typeof raw !== 'number' ||
      !Number.isInteger(raw) ||
      raw < 1 ||
      raw > ceiling ||
      Object.is(raw, -0)
    ) {
      throw new Error(`Invalid readAll option: ${key}`);
    }
    return raw;
  };
  return {
    pageSize: parseBound('pageSize', PAGE_SIZE, PAGE_SIZE),
    maxPages: parseBound('maxPages', MAX_PAGES, MAX_PAGES),
    maxTotalRows: parseBound('maxTotalRows', MAX_TOTAL_ROWS, MAX_TOTAL_ROWS),
  };
}

export async function readAll(
  label: string,
  page: (from: number, to: number) => unknown,
  options?: ReadAllOptions
): Promise<Row[]> {
  const safeLabel = sanitizeText(label, 160) || 'query';
  if (typeof page !== 'function') {
    throw new Error(`Failed to read ${safeLabel}: page callback must be a function`);
  }
  const { pageSize, maxPages, maxTotalRows } = resolveReadAllOptions(options);
  const out: Row[] = [];
  for (let p = 0; p < maxPages; p += 1) {
    const from = p * pageSize;
    const to = from + pageSize - 1;
    const { raw } = await awaitQueryResult(page(from, to));
    const validated = validatePostgrestReadEnvelope(raw, { maxPageSize: pageSize });
    if (!validated.ok) {
      throw new PostgrestReadError(`Failed to read ${safeLabel}: ${validated.errorMessage}`, {
        page: p,
        status: validated.status,
        nestedStatus: validated.nestedStatus,
        errorCode: validated.errorCode,
        isOutage: validated.isOutage,
        isMissingGooglePlaceIdColumn: validated.isMissingGooglePlaceIdColumn,
      });
    }
    if (out.length + validated.rows.length > maxTotalRows) {
      throw new PostgrestReadError(
        `Failed to read ${safeLabel}: exceeded total row cap (${maxTotalRows})`,
        {
          page: p,
          status: validated.status,
          isOutage: false,
          isMissingGooglePlaceIdColumn: false,
        }
      );
    }
    for (let i = 0; i < validated.rows.length; i += 1) {
      appendArrayElement(out, validated.rows[i]!);
    }
    if (validated.rows.length < pageSize) return out;
  }
  throw new PostgrestReadError(`Failed to read ${safeLabel}: more than ${maxPages} pages`, {
    page: maxPages,
    isOutage: false,
    isMissingGooglePlaceIdColumn: false,
  });
}

const chunks = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

type Raw = Array<{ kind: StrongIdKind; value: unknown }>;

function masterIds(
  kind: EntityKind,
  master: Row,
  detail: Row | undefined,
  googlePlaceId: string | undefined
): Raw {
  const raw: Raw = [];
  const metadata = obj(master, 'metadata');
  const specs = obj(master, 'specifications');
  if (kind === 'place') {
    const sourceIds = detail ? obj(detail, 'source_ids') : {};
    for (const k of PLACE_SOURCE_ID_KINDS) {
      raw.push({ kind: k, value: readSafeOwnProp(sourceIds, k) });
    }
    raw.push({ kind: 'google_place_id', value: googlePlaceId });
  } else if (kind === 'product') {
    raw.push(
      { kind: 'gtin', value: pick(metadata, GTIN_KEYS) },
      { kind: 'gtin', value: pick(specs, GTIN_KEYS) }
    );
  } else {
    raw.push(
      { kind: 'domain', value: pick(metadata, SITE_KEYS) },
      { kind: 'domain', value: pick(specs, SITE_KEYS) }
    );
  }
  return raw;
}

interface MasterRow {
  readonly itemId: string | null;
  readonly audit: AuditMaster;
}

/**
 * `place_details.google_place_id`, a column of its own, nullable and not unique (two catalog rows
 * can describe one Google place). It is read apart so a database that has no such column yet
 * (the migration is a proposal) gives an empty map, and the report shows no master carrying it.
 */
export async function readGooglePlaceIds(
  supabase: RateSupabaseClient
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let rows: Row[];
  try {
    rows = await readAll('Google place ids', (from, to) =>
      supabase
        .from('place_details')
        .select('master_id, google_place_id')
        .not('google_place_id', 'is', null)
        .order('master_id')
        .range(from, to)
    );
  } catch (err) {
    // Only a genuine non-outage missing-column (42703 / google_place_id does not exist) error
    // on page 0 degrades to an empty map; outages, permission errors, malformed envelopes, and
    // mid-pagination failures must fail the run.
    if (
      err instanceof PostgrestReadError &&
      err.page === 0 &&
      !err.isOutage &&
      err.isMissingGooglePlaceIdColumn
    ) {
      return out;
    }
    throw err;
  }
  for (const r of rows) {
    const id = str(r, 'master_id');
    const g = str(r, 'google_place_id');
    if (id !== '' && g !== '') out.set(id, g);
  }
  return out;
}

/** Published masters of the three kinds, with their strong ids, before any counts. */
export async function readPublishedMasters(supabase: RateSupabaseClient): Promise<MasterRow[]> {
  const masters = await readAll('masters', (from, to) =>
    supabase
      .from('master_products')
      .select('id, slug, name, entity_type, created_at, item_id, metadata, specifications')
      .eq('status', 'published')
      .in('entity_type', [...ENTITY_KINDS])
      .order('id')
      .range(from, to)
  );
  const details = await readAll('place_details', (from, to) =>
    supabase
      .from('place_details')
      .select('master_id, source_ids, province_code, address, geo_lat, geo_lng')
      .order('master_id')
      .range(from, to)
  );
  const googleIds = await readGooglePlaceIds(supabase);
  const detailByMaster = new Map<string, Row>();
  for (const d of details) {
    const id = str(d, 'master_id');
    if (id !== '') detailByMaster.set(id, d);
  }
  const out: MasterRow[] = [];
  for (const master of masters) {
    const id = str(master, 'id');
    const kind = str(master, 'entity_type') as EntityKind;
    if (id === '' || !ENTITY_KINDS.includes(kind)) continue;
    const detail = detailByMaster.get(id);
    const audit: AuditMaster = {
      id,
      slug: str(master, 'slug'),
      name: str(master, 'name'),
      entityKind: kind,
      createdAt: str(master, 'created_at'),
      provinceCode: detail ? str(detail, 'province_code') : '',
      address: detail ? strOrNull(detail, 'address') : null,
      lat: detail ? num(detail, 'geo_lat') : null,
      lng: detail ? num(detail, 'geo_lng') : null,
      ids: collectStrongIds(masterIds(kind, master, detail, googleIds.get(id))),
      reviews: 0,
      citations: 0,
      priceAlerts: 0,
      listings: 0,
    };
    out.push({ itemId: strOrNull(master, 'item_id'), audit });
  }
  return out;
}

/**
 * Review, citation, alert and listing counts for the given members only. A listing is a row of
 * `products` under the master's Item; `reviews.product_id` points at a listing, not at a master,
 * so a master's reviews are those of its listings plus any filed on its Item (`reviews.item_id`).
 */
export async function readMemberCounts(
  supabase: RateSupabaseClient,
  members: ReadonlyArray<{ id: string; itemId: string | null }>
): Promise<
  Map<string, { reviews: number; citations: number; priceAlerts: number; listings: number }>
> {
  const counts = new Map<
    string,
    { reviews: number; citations: number; priceAlerts: number; listings: number }
  >();
  const byItem = new Map<string, string[]>();
  for (const m of members) {
    if (typeof m.id !== 'string' || m.id === '' || counts.has(m.id)) continue;
    counts.set(m.id, { reviews: 0, citations: 0, priceAlerts: 0, listings: 0 });
    if (typeof m.itemId === 'string' && m.itemId !== '') {
      const existing = byItem.get(m.itemId);
      if (existing) {
        existing.push(m.id);
      } else {
        byItem.set(m.itemId, [m.id]);
      }
    }
  }
  const ids = [...counts.keys()];
  const itemIds = [...byItem.keys()];
  // Masters that share one Item (variants) are each credited with the Item's listings and
  // reviews, so a copy can look `has_content` because of the survivor's reviews: the safe side.
  const credit = (label: string, itemId: string, field: 'reviews' | 'listings') => {
    const targetIds = byItem.get(itemId);
    if (!targetIds) {
      throw new Error(`Failed to read ${label}: row with missing or unrequested item_id`);
    }
    for (const id of targetIds) {
      const entry = counts.get(id);
      if (!entry) {
        throw new Error(`Failed to read ${label}: missing count bucket for master ${id}`);
      }
      entry[field] += 1;
    }
  };

  for (const chunk of chunks(ids, ID_CHUNK)) {
    const citations = await readAll('expert_citations', (from, to) =>
      supabase
        .from('expert_citations')
        .select('master_product_id')
        .in('master_product_id', chunk)
        .order('id')
        .range(from, to)
    );
    for (const r of citations) {
      const entry = counts.get(str(r, 'master_product_id'));
      if (!entry) {
        throw new Error(
          'Failed to read expert_citations: row with missing or unrequested master_product_id'
        );
      }
      entry.citations += 1;
    }
    const alerts = await readAll('price_alerts', (from, to) =>
      supabase
        .from('price_alerts')
        .select('master_product_id')
        .in('master_product_id', chunk)
        .order('id')
        .range(from, to)
    );
    for (const r of alerts) {
      const entry = counts.get(str(r, 'master_product_id'));
      if (!entry) {
        throw new Error(
          'Failed to read price_alerts: row with missing or unrequested master_product_id'
        );
      }
      entry.priceAlerts += 1;
    }
  }
  const listingItem = new Map<string, string>();
  for (const chunk of chunks(itemIds, ID_CHUNK)) {
    const listings = await readAll('listings', (from, to) =>
      supabase
        .from('products')
        .select('id, item_id')
        .in('item_id', chunk)
        .order('id')
        .range(from, to)
    );
    for (const r of listings) {
      const listingId = str(r, 'id');
      const itemId = str(r, 'item_id');
      if (listingId === '' || itemId === '') {
        throw new Error('Failed to read listings: row with missing id or item_id');
      }
      credit('listings', itemId, 'listings');
      listingItem.set(listingId, itemId);
    }
    const itemReviews = await readAll('item reviews', (from, to) =>
      supabase.from('reviews').select('item_id').in('item_id', chunk).order('id').range(from, to)
    );
    for (const r of itemReviews) {
      credit('item reviews', str(r, 'item_id'), 'reviews');
    }
  }
  for (const chunk of chunks([...listingItem.keys()], ID_CHUNK)) {
    const reviews = await readAll('listing reviews', (from, to) =>
      supabase
        .from('reviews')
        .select('product_id')
        .in('product_id', chunk)
        .order('id')
        .range(from, to)
    );
    for (const r of reviews) {
      const itemId = listingItem.get(str(r, 'product_id'));
      if (itemId === undefined) {
        throw new Error(
          'Failed to read listing reviews: row with missing or unrequested product_id'
        );
      }
      credit('listing reviews', itemId, 'reviews');
    }
  }
  return counts;
}

/** Expert citations on archived masters: how many, on how many masters. Count only. */
export async function readOrphanCitations(supabase: RateSupabaseClient): Promise<OrphanCitations> {
  const archived = await readAll('archived masters', (from, to) =>
    supabase
      .from('master_products')
      .select('id')
      .eq('status', 'archived')
      .order('id')
      .range(from, to)
  );
  const archivedIds = archived.map(r => str(r, 'id')).filter(id => id !== '');
  const archivedIdSet = new Set(archivedIds);
  let count = 0;
  const withCitation = new Set<string>();
  for (const chunk of chunks(archivedIds, ID_CHUNK)) {
    const rows = await readAll('orphan citations', (from, to) =>
      supabase
        .from('expert_citations')
        .select('master_product_id')
        .in('master_product_id', chunk)
        .order('id')
        .range(from, to)
    );
    for (const r of rows) {
      const masterId = str(r, 'master_product_id');
      if (masterId === '' || !archivedIdSet.has(masterId)) {
        throw new Error(
          'Failed to read orphan citations: row with missing or unrequested master_product_id'
        );
      }
      count += 1;
      withCitation.add(masterId);
    }
  }
  return { count, masters: withCitation.size };
}

/**
 * Product masters of every status with their listing counts, the published ones with no listing
 * as candidates, and who holds each listing now (DOS/Rate#3681). A listing is a `products` row;
 * `cluster_id` is the master it sits on, and a master's `metadata` names the listing it was
 * created from (`platform`, `externalId`).
 */
export async function readEmptiedMasterInputs(supabase: RateSupabaseClient): Promise<{
  candidates: EmptiedMasterCandidate[];
  masters: ProductMasterState[];
  listingOwner: Map<string, string>;
}> {
  const rows = await readAll('product masters', (from, to) =>
    supabase
      .from('master_products')
      .select('id, slug, model_key, status, entity_type, metadata')
      .eq('entity_type', 'product')
      .order('id')
      .range(from, to)
  );
  const listings = await readAll('listing owners', (from, to) =>
    supabase
      .from('products')
      .select('id, platform, platform_item_id, cluster_id')
      .order('id')
      .range(from, to)
  );
  const listingOwner = new Map<string, string>();
  const listingCount = new Map<string, number>();
  for (const l of listings) {
    const owner = str(l, 'cluster_id');
    if (owner === '') continue;
    listingCount.set(owner, (listingCount.get(owner) ?? 0) + 1);
    const platform = str(l, 'platform');
    const external = str(l, 'platform_item_id');
    if (platform !== '' && external !== '') listingOwner.set(`${platform}:${external}`, owner);
  }
  const masters: ProductMasterState[] = [];
  const candidates: EmptiedMasterCandidate[] = [];
  for (const r of rows) {
    const id = str(r, 'id');
    const modelKey = str(r, 'model_key');
    if (id === '' || modelKey === '') continue;
    const state: ProductMasterState = {
      id,
      modelKey,
      slug: str(r, 'slug'),
      status: str(r, 'status'),
      listings: listingCount.get(id) ?? 0,
    };
    masters.push(state);
    if (state.status !== 'published' || state.listings > 0) continue;
    const meta = obj(r, 'metadata');
    const platform = str(meta, 'platform');
    const rawExternalId = readSafeOwnProp(meta, 'externalId');
    const external =
      typeof rawExternalId === 'string'
        ? rawExternalId
        : typeof rawExternalId === 'number' && Number.isFinite(rawExternalId)
          ? String(Object.is(rawExternalId, -0) ? 0 : rawExternalId)
          : '';
    const rekeyedInto = strOrNull(meta, 'rekeyed_into');
    candidates.push({
      id,
      modelKey,
      slug: state.slug,
      sourceListing: platform !== '' && external !== '' ? `${platform}:${external}` : null,
      rekeyedInto,
    });
  }
  return { candidates, masters, listingOwner };
}

export async function runDuplicateAudit(
  supabase: RateSupabaseClient,
  now: Date = new Date()
): Promise<DuplicateAuditReport> {
  const rows = await readPublishedMasters(supabase);
  const sets = findSharedIdMemberSets(rows.map(r => r.audit));
  const memberIds = new Set(sets.flatMap(s => s.members.map(m => m.id)));
  const members = rows.filter(r => memberIds.has(r.audit.id));
  const counts = await readMemberCounts(
    supabase,
    members.map(r => ({ id: r.audit.id, itemId: r.itemId }))
  );
  const masters = rows.map(r => {
    const c = counts.get(r.audit.id);
    return c ? { ...r.audit, ...c } : r.audit;
  });
  const orphanCitations = await readOrphanCitations(supabase);
  const emptied = planEmptiedMasters(await readEmptiedMasterInputs(supabase));
  const report = buildReport({
    generatedAt: now.toISOString(),
    masters,
    orphanCitations,
    groups: planDuplicateGroups(masters),
    emptied,
  });
  logger.info(
    'audit_duplicates.done',
    `${report.groups.length} group(s) from ${masters.length} published master(s): ${report.counts.clear_cut} clear-cut, ${report.counts.has_content} with content, ${report.counts.not_provably_same} not provably the same; ${orphanCitations.count} orphan citation(s); ${report.emptiedMasters.length} published master(s) emptied by a re-key`
  );
  return report;
}

export interface AuditDuplicatesEnvConfig {
  readonly url: string;
  readonly host: string;
  readonly key: string;
}

export interface CreateRateSupabaseClientDeps {
  readonly createSupabaseClient?: (
    url: string,
    key: string,
    options: {
      auth: {
        persistSession: false;
        autoRefreshToken: false;
        detectSessionInUrl: false;
      };
    }
  ) => unknown;
}

function readStrictEnvVar(env: Record<string, unknown>, key: string): string | undefined {
  const present = hasOwnStrict(env, key);
  if (present === OWN_PROP_THREW) {
    throw new Error(`Environment variable ${key} could not be inspected.`);
  }
  if (!present) {
    return undefined;
  }
  const value = readEnvelopePropStrict(env, key);
  if (value === OWN_PROP_THREW) {
    throw new Error(`Environment variable ${key} getter threw.`);
  }
  if (value === OWN_PROP_WRITE_ONLY) {
    throw new Error(`Environment variable ${key} is a write-only accessor.`);
  }
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new Error(`Environment variable ${key} must be a string.`);
  }
  return value;
}

function isPlaceholderSupabaseKey(key: string): boolean {
  if (PLACEHOLDER_KEY_EXACT_RE.test(key)) return true;
  if (PLACEHOLDER_KEY_SEGMENT_RE.test(key)) return true;
  if (REPEATED_SINGLE_CHAR_RE.test(key)) return true;
  return false;
}

function validateSupabaseKey(rawKey: string | undefined): string {
  if (rawKey === undefined || rawKey === '') {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }
  if (/\p{Cc}/u.test(rawKey)) {
    throw new Error('SUPABASE_SECRET_KEY contains control characters.');
  }
  if (!isWellFormedUtf16(rawKey)) {
    throw new Error('SUPABASE_SECRET_KEY contains a lone surrogate.');
  }
  if (/\s/.test(rawKey)) {
    throw new Error('SUPABASE_SECRET_KEY must not contain whitespace.');
  }
  if (rawKey.length < MIN_SUPABASE_KEY_LENGTH || rawKey.length > MAX_SUPABASE_KEY_LENGTH) {
    throw new Error(
      `SUPABASE_SECRET_KEY length must be between ${MIN_SUPABASE_KEY_LENGTH} and ${MAX_SUPABASE_KEY_LENGTH} characters.`
    );
  }
  if (!PRINTABLE_ASCII_RE.test(rawKey)) {
    throw new Error('SUPABASE_SECRET_KEY must contain only printable ASCII characters.');
  }
  if (isPlaceholderSupabaseKey(rawKey)) {
    throw new Error('SUPABASE_SECRET_KEY appears to be a placeholder value.');
  }
  return rawKey;
}

function validateRawSupabaseUrl(rawUrl: string | undefined): { url: string; host: string } {
  if (rawUrl === undefined || rawUrl === '') {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY in environment.');
  }
  if (/\p{Cc}/u.test(rawUrl)) {
    throw new Error('SUPABASE_URL contains control characters.');
  }
  if (!isWellFormedUtf16(rawUrl)) {
    throw new Error('SUPABASE_URL contains a lone surrogate.');
  }
  if (/\s/.test(rawUrl)) {
    throw new Error('SUPABASE_URL must not contain whitespace.');
  }
  return resolveBackfillSupabaseTarget(rawUrl);
}

/**
 * Validates and resolves the Supabase target URL and secret/key from an injectable env record.
 * Rejects non-plain/revoked/own-`__proto__` env objects, write-only/throwing accessors,
 * inherited `Object.prototype` properties, whitespace, control characters, lone surrogates,
 * malformed/SSRF URLs, and placeholder or malformed secret keys.
 */
export function resolveAuditDuplicatesEnv(
  env: Record<string, string | undefined> = process.env
): AuditDuplicatesEnvConfig {
  if (!isProcessEnvOrPlainRecord(env)) {
    throw new Error('Environment record must be a plain object.');
  }

  const primaryUrl = readStrictEnvVar(env, 'SUPABASE_URL');
  const rawUrl =
    primaryUrl !== undefined && primaryUrl !== ''
      ? primaryUrl
      : readStrictEnvVar(env, 'NEXT_PUBLIC_SUPABASE_URL');

  const primaryKey = readStrictEnvVar(env, 'SUPABASE_SECRET_KEY');
  const rawKey =
    primaryKey !== undefined && primaryKey !== ''
      ? primaryKey
      : readStrictEnvVar(env, 'SUPABASE_KEY');

  const { url, host } = validateRawSupabaseUrl(rawUrl);
  const key = validateSupabaseKey(rawKey);
  return { url, host, key };
}

export async function createRateSupabaseClientFromEnv(
  env: Record<string, string | undefined> = process.env,
  deps?: CreateRateSupabaseClientDeps
): Promise<RateSupabaseClient> {
  const { url, key } = resolveAuditDuplicatesEnv(env);
  let factory: CreateRateSupabaseClientDeps['createSupabaseClient'];
  if (deps !== undefined) {
    if (!isPlainEnvelope(deps)) {
      throw new Error('Client deps must be a plain object.');
    }
    factory = readOptionalOwnFunction<
      NonNullable<CreateRateSupabaseClientDeps['createSupabaseClient']>
    >(deps as Record<string, unknown>, 'createSupabaseClient', 'deps.createSupabaseClient');
  }
  const createClient = factory ?? (await import('@supabase/supabase-js')).createClient;
  const client = createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
  if (typeof client !== 'object' || client === null || safeIsArray(client)) {
    throw new Error('Supabase client factory returned an invalid client.');
  }
  const schemaFn = resolveObjectMethod<(schemaName: 'rate') => RateSupabaseClient>(
    client,
    'schema'
  );
  if (!schemaFn) {
    throw new Error('scopeSupabaseToRate requires a valid SupabaseClient with a .schema() method');
  }
  return scopeSupabaseToRate(client as Parameters<typeof scopeSupabaseToRate>[0]);
}

const entryArg =
  typeof process !== 'undefined' &&
  safeIsArray(process.argv) &&
  hasOwnStrict(process.argv, '1') === true
    ? process.argv[1]
    : undefined;
const isDirectExecution =
  typeof entryArg === 'string' &&
  entryArg.length > 0 &&
  import.meta.url === pathToFileURL(entryArg).href;

if (isDirectExecution) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: '../../.env', quiet: true });
  void (async () => {
    const rawArgv = typeof process !== 'undefined' && safeIsArray(process.argv) ? process.argv : [];
    const { format } = parseArgs(rawArgv.slice(2));
    const report = await runDuplicateAudit(await createRateSupabaseClientFromEnv(process.env));
    const text =
      format === 'json'
        ? JSON.stringify(report, null, 2)
        : format === 'pairs'
          ? formatPairs(report)
          : format === 'rekey-pairs'
            ? formatRekeyPairs(report)
            : formatMarkdown(report);
    process.stdout.write(`${text}\n`);
  })().catch((err: unknown) => {
    logger.error(
      'audit_duplicates.fatal',
      `Duplicate audit failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
