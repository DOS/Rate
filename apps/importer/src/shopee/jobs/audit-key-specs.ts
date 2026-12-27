/**
 * `audit:key-specs` (DOS/Rate#3675): coverage of the required key specs per category, and the
 * pinned plan that fills what the importer can fill without guessing. Read-only (no write call)
 * and a report, not a gate: findings never change the exit code (0); only a failure to run
 * (missing env, failed read) exits 1. The rule is `REQUIRED_KEY_SPECS_BY_CATEGORY` in
 * `@repo/shared-data/rules`.
 *
 * The plan is `planBackfill` of `backfill-custom-fields` run in memory over the masters that miss
 * a custom-field key, so its count is the count `backfill-custom-fields --only <keys>
 * --include-non-thin --expect <n>` will see. Masters missing a `key_specs` key (the tech
 * categories) are listed as needing a sourced seed: a title does not state a chip or a battery.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm exec tsx src/shopee/jobs/audit-key-specs.ts [--format markdown|json|only]
 * `only` prints the `--only` list of the fillable plan, one comma-separated line.
 */
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { REQUIRED_KEY_SPECS_BY_CATEGORY } from '@repo/shared-data/rules';
import {
  buildKeySpecReport,
  formatKeySpecMarkdown,
  type KeySpecMaster,
  type KeySpecReport,
} from '../key-spec-audit.js';
import type { GapListing } from '../custom-field-gap.js';
import { createImporterLogger } from '../logger.js';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';
import { planBackfill, type MasterRow } from './backfill-custom-fields.js';

const logger = createImporterLogger('AuditKeySpecsJob');

type Row = Record<string, unknown>;

export const PAGE_SIZE = 1000;
export const MAX_PAGES = 1000;
export const MAX_TOTAL_ROWS = 500_000;
const ID_CHUNK = 100;
const MAX_CLI_ARGS = 64;
const MAX_CLI_ARG_LENGTH = 1024;
const MAX_IDENTIFIER_LENGTH = 256;
const MAX_MODEL_KEY_LENGTH = 1024;
const MAX_SUPABASE_URL_LENGTH = 2048;
const MAX_SUPABASE_KEY_LENGTH = 4096;

const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const OWN_PROP_WRITE_ONLY = Symbol('OWN_PROP_WRITE_ONLY');
const MALFORMED_ENVELOPE = Symbol('MALFORMED_ENVELOPE');

const READ_ALLOWED_HTTP_STATUSES: ReadonlySet<number> = new Set([200, 206]);
const PRINTABLE_ASCII_RE = /^[\x21-\x7E]+$/;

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

export type OutputFormat = 'markdown' | 'json' | 'only';

/* -------------------------------------------------------------------------- */
/* Guards & Strict Readers                                                     */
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
    return !Object.prototype.hasOwnProperty.call(value, '__proto__');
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

function resolveMethod(obj: unknown, name: string): ((...a: unknown[]) => unknown) | null {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(name)) {
    return null;
  }
  try {
    let cur: object | null = obj;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, name)) {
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
  if (!fn) {
    throw new Error(`Supabase client method "${methodName}" is not available`);
  }
  return fn(...args);
}

/* -------------------------------------------------------------------------- */
/* CLI Argument Parsing                                                        */
/* -------------------------------------------------------------------------- */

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
  if (!isPlainArray(argv)) {
    throw new Error('Arguments must be a plain array');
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
      if (value !== 'markdown' && value !== 'json' && value !== 'only') {
        throw new Error(`--format must be markdown, json or only, got ${JSON.stringify(value)}`);
      }
      format = value;
      formatSeen = true;
    } else {
      throw new Error(`Unknown argument ${JSON.stringify(arg)}`);
    }
  }
  return { format };
}

/* -------------------------------------------------------------------------- */
/* Row Field Readers                                                           */
/* -------------------------------------------------------------------------- */

export function str(row: Row, key: string): string {
  if (!isPlainEnvelope(row) || isUnsafeObjectKey(key)) {
    return '';
  }
  const value = readOwnPropStrict(row, key);
  if (value === OWN_PROP_THREW || value === OWN_PROP_WRITE_ONLY) {
    return '';
  }
  return typeof value === 'string' ? value : '';
}

function readStrictRowProp(row: Row, key: string, label: string, rowIndex: number): unknown {
  if (!isPlainEnvelope(row)) {
    throw new Error(`Failed to read ${label}: row at index ${rowIndex} is not a plain object`);
  }
  if (isUnsafeObjectKey(key)) {
    throw new Error(`Failed to read ${label}: unsafe property key "${key}"`);
  }
  const value = readOwnPropStrict(row, key);
  if (value === OWN_PROP_WRITE_ONLY) {
    throw new Error(
      `Failed to read ${label}: row at index ${rowIndex} has write-only property "${key}"`
    );
  }
  if (value === OWN_PROP_THREW) {
    throw new Error(
      `Failed to read ${label}: row at index ${rowIndex} getter threw for property "${key}"`
    );
  }
  return value;
}

function readRequiredRowId(row: Row, key: string, label: string, rowIndex: number): string {
  const value = readStrictRowProp(row, key, label, rowIndex);
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_IDENTIFIER_LENGTH ||
    /[\s\p{Cc}]/u.test(value) ||
    !isWellFormedUtf16(value)
  ) {
    throw new Error(
      `Failed to read ${label}: row at index ${rowIndex} has missing or invalid ${key}`
    );
  }
  return value;
}

function readRequiredModelKey(row: Row, label: string, rowIndex: number): string {
  const value = readStrictRowProp(row, 'model_key', label, rowIndex);
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_MODEL_KEY_LENGTH ||
    value.trim() !== value ||
    /\p{Cc}/u.test(value) ||
    !isWellFormedUtf16(value)
  ) {
    throw new Error(
      `Failed to read ${label}: row at index ${rowIndex} has missing or invalid model_key`
    );
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* PostgREST Thenable Isolation & Envelope Validation                          */
/* -------------------------------------------------------------------------- */

function wrapResolvedRaw(raw: unknown): { readonly raw: unknown } {
  const box = Object.create(null) as { raw: unknown };
  box.raw = raw;
  return box;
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

type ThenHandlerResult =
  | {
      readonly kind: 'fn';
      readonly fn: (
        onFulfilled: (v: unknown) => void,
        onRejected: (err: unknown) => void
      ) => unknown;
    }
  | { readonly kind: 'none' }
  | { readonly kind: 'malformed' };

function resolveThenHandler(value: unknown): ThenHandlerResult {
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
        if (!desc) return { kind: 'malformed' };
        if ('get' in desc || 'set' in desc) {
          if (typeof desc.get !== 'function') return { kind: 'malformed' };
          const candidate = desc.get.call(value);
          if (typeof candidate !== 'function') return { kind: 'malformed' };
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
  | { readonly kind: 'http_error'; readonly status: number; readonly described: string }
  | { readonly kind: 'invalid'; readonly status: undefined; readonly described: string };

function describeInvalidStatus(raw: unknown): string {
  if (Object.is(raw, -0)) return '-0';
  if (typeof raw === 'number') return String(raw);
  if (typeof raw === 'string') {
    const cleaned = sanitizeText(raw, 64);
    return cleaned ? `string ${JSON.stringify(cleaned)}` : 'empty string';
  }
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
    return { kind: 'http_error', status: 0, described: '0' };
  }
  if (rawStatus < 100) {
    return { kind: 'invalid', status: undefined, described: String(rawStatus) };
  }
  if (READ_ALLOWED_HTTP_STATUSES.has(rawStatus)) {
    return { kind: 'ok_read', status: rawStatus };
  }
  return { kind: 'http_error', status: rawStatus, described: String(rawStatus) };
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

function validateAndMaterializeRow(
  rawRow: unknown,
  index: number
): { ok: true; row: Row } | { ok: false; problem: string } {
  if (!isPlainEnvelope(rawRow)) {
    return { ok: false, problem: `PostgREST returned non-plain row at index ${index}` };
  }
  let ownKeys: Array<string | symbol>;
  try {
    ownKeys = Reflect.ownKeys(rawRow);
  } catch {
    return { ok: false, problem: `PostgREST returned unreadable row at index ${index}` };
  }
  const materialized: Row = {};
  for (let k = 0; k < ownKeys.length; k += 1) {
    const key = ownKeys[k]!;
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(rawRow, key);
    } catch {
      return { ok: false, problem: `PostgREST returned unreadable row property at index ${index}` };
    }
    if (!desc) {
      return { ok: false, problem: `PostgREST returned unreadable row property at index ${index}` };
    }
    let value: unknown;
    if ('get' in desc || 'set' in desc) {
      if (typeof desc.get !== 'function') {
        return {
          ok: false,
          problem: `PostgREST returned write-only row property at index ${index}`,
        };
      }
      try {
        value = desc.get.call(rawRow);
      } catch {
        return {
          ok: false,
          problem: `PostgREST returned throwing row getter at index ${index}`,
        };
      }
    } else {
      value = desc.value;
    }
    if (typeof key === 'string' && !isUnsafeObjectKey(key)) {
      defineOwnDataProp(materialized, key, value, Boolean(desc.enumerable));
    }
  }
  return { ok: true, row: materialized };
}

export interface PostgrestReadEnvelopeValidationOptions {
  readonly maxPageSize?: number;
}

export type PostgrestReadEnvelopeResult =
  | { readonly ok: true; readonly rows: Row[]; readonly status: number | undefined }
  | { readonly ok: false; readonly rows: null; readonly errorMessage: string };

/**
 * Strictly validates a PostgREST read response envelope and materializes dense plain rows.
 * Allows omitted `status` (`undefined`), `200`, or `206` on clean `{ data: Row[], error: null }`
 * responses while failing closed on non-plain/revoked/own-`__proto__` envelopes, write-only or
 * throwing accessors, invalid or non-read HTTP statuses, nested `error.status`, contradictory
 * `2xx + error`, missing/null/non-array/subclass/sparse/oversized `data`, and non-plain rows.
 */
export function validatePostgrestReadEnvelope(
  raw: unknown,
  options?: PostgrestReadEnvelopeValidationOptions
): PostgrestReadEnvelopeResult {
  let maxPageSize = PAGE_SIZE;
  if (options !== undefined) {
    if (!isPlainEnvelope(options)) {
      return { ok: false, rows: null, errorMessage: 'Invalid read envelope validation options' };
    }
    const rawMax = readOwnPropStrict(options, 'maxPageSize');
    if (rawMax === OWN_PROP_THREW || rawMax === OWN_PROP_WRITE_ONLY) {
      return { ok: false, rows: null, errorMessage: 'Invalid read envelope validation options' };
    }
    if (rawMax !== undefined) {
      if (
        typeof rawMax !== 'number' ||
        !Number.isInteger(rawMax) ||
        Object.is(rawMax, -0) ||
        rawMax < 1 ||
        rawMax > PAGE_SIZE
      ) {
        return { ok: false, rows: null, errorMessage: 'Invalid maxPageSize option' };
      }
      maxPageSize = rawMax;
    }
  }

  if (!isPlainEnvelope(raw)) {
    return {
      ok: false,
      rows: null,
      errorMessage: 'PostgREST returned a malformed response envelope',
    };
  }

  const hasStatus = hasOwnStrict(raw, 'status');
  const hasError = hasOwnStrict(raw, 'error');
  const hasData = hasOwnStrict(raw, 'data');
  if (hasStatus === OWN_PROP_THREW || hasError === OWN_PROP_THREW || hasData === OWN_PROP_THREW) {
    return {
      ok: false,
      rows: null,
      errorMessage: 'PostgREST returned an unreadable response envelope',
    };
  }

  const rawStatus = hasStatus ? readOwnPropStrict(raw, 'status') : undefined;
  if (rawStatus === OWN_PROP_WRITE_ONLY) {
    return {
      ok: false,
      rows: null,
      errorMessage: 'PostgREST response status is a write-only accessor',
    };
  }
  if (rawStatus === OWN_PROP_THREW) {
    return { ok: false, rows: null, errorMessage: 'PostgREST response status getter threw' };
  }

  const rawError = hasError ? readOwnPropStrict(raw, 'error') : undefined;
  if (rawError === OWN_PROP_WRITE_ONLY) {
    return {
      ok: false,
      rows: null,
      errorMessage: 'PostgREST response error is a write-only accessor',
    };
  }
  if (rawError === OWN_PROP_THREW) {
    return { ok: false, rows: null, errorMessage: 'PostgREST response error getter threw' };
  }

  const rawData = hasData ? readOwnPropStrict(raw, 'data') : undefined;
  if (rawData === OWN_PROP_WRITE_ONLY) {
    return {
      ok: false,
      rows: null,
      errorMessage: 'PostgREST response data is a write-only accessor',
    };
  }
  if (rawData === OWN_PROP_THREW) {
    return { ok: false, rows: null, errorMessage: 'PostgREST response data getter threw' };
  }

  const topStatus = classifyHttpStatus(rawStatus);

  if (hasError && rawError !== null && rawError !== undefined) {
    if (!isPlainEnvelope(rawError)) {
      const msg = readNonPlainErrorMessage(rawError);
      if (topStatus.kind === 'ok_read') {
        return {
          ok: false,
          rows: null,
          errorMessage: `PostgREST returned contradictory HTTP ${topStatus.status} with error: ${msg}`,
        };
      }
      if (topStatus.kind === 'http_error' || topStatus.kind === 'invalid') {
        return {
          ok: false,
          rows: null,
          errorMessage: `PostgREST returned HTTP status ${topStatus.described}: ${msg}`,
        };
      }
      return { ok: false, rows: null, errorMessage: msg };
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
      return {
        ok: false,
        rows: null,
        errorMessage: 'PostgREST response error object is unreadable',
      };
    }

    const rawNestedStatus = errHasStatus ? readOwnPropStrict(rawError, 'status') : undefined;
    if (rawNestedStatus === OWN_PROP_WRITE_ONLY) {
      return {
        ok: false,
        rows: null,
        errorMessage: 'PostgREST error.status is a write-only accessor',
      };
    }
    if (rawNestedStatus === OWN_PROP_THREW) {
      return { ok: false, rows: null, errorMessage: 'PostgREST error.status getter threw' };
    }

    const rawNestedStatusCode = errHasStatusCode
      ? readOwnPropStrict(rawError, 'statusCode')
      : undefined;
    if (rawNestedStatusCode === OWN_PROP_WRITE_ONLY) {
      return {
        ok: false,
        rows: null,
        errorMessage: 'PostgREST error.statusCode is a write-only accessor',
      };
    }
    if (rawNestedStatusCode === OWN_PROP_THREW) {
      return { ok: false, rows: null, errorMessage: 'PostgREST error.statusCode getter threw' };
    }

    const rawCode = errHasCode ? readOwnPropStrict(rawError, 'code') : undefined;
    if (rawCode === OWN_PROP_WRITE_ONLY || rawCode === OWN_PROP_THREW) {
      return { ok: false, rows: null, errorMessage: 'PostgREST error.code accessor failed' };
    }

    const rawMessage = errHasMessage ? readOwnPropStrict(rawError, 'message') : undefined;
    if (rawMessage === OWN_PROP_WRITE_ONLY || rawMessage === OWN_PROP_THREW) {
      return { ok: false, rows: null, errorMessage: 'PostgREST error.message accessor failed' };
    }

    const rawDetails = errHasDetails ? readOwnPropStrict(rawError, 'details') : undefined;
    if (rawDetails === OWN_PROP_WRITE_ONLY || rawDetails === OWN_PROP_THREW) {
      return { ok: false, rows: null, errorMessage: 'PostgREST error.details accessor failed' };
    }

    const nestedStatus = classifyHttpStatus(rawNestedStatus);
    const nestedStatusCode = classifyHttpStatus(rawNestedStatusCode);
    const cleanMessage = sanitizeText(rawMessage);
    const cleanDetails = sanitizeText(rawDetails);
    const cleanCode = typeof rawCode === 'string' ? sanitizeText(rawCode, 64) : '';
    const baseMessage = cleanMessage || cleanDetails || cleanCode || 'error';
    const nestedDesc =
      nestedStatus.kind !== 'omitted'
        ? nestedStatus.kind === 'ok_read'
          ? String(nestedStatus.status)
          : nestedStatus.described
        : nestedStatusCode.kind !== 'omitted'
          ? nestedStatusCode.kind === 'ok_read'
            ? String(nestedStatusCode.status)
            : nestedStatusCode.described
          : '';

    if (topStatus.kind === 'ok_read') {
      const nestedSuffix = nestedDesc ? ` (error.status ${nestedDesc})` : '';
      return {
        ok: false,
        rows: null,
        errorMessage: `PostgREST returned contradictory HTTP ${topStatus.status}${nestedSuffix} with error: ${baseMessage}`,
      };
    }
    if (topStatus.kind === 'http_error' || topStatus.kind === 'invalid') {
      return {
        ok: false,
        rows: null,
        errorMessage: `PostgREST returned HTTP status ${topStatus.described}: ${baseMessage}`,
      };
    }
    if (nestedDesc) {
      return {
        ok: false,
        rows: null,
        errorMessage: `PostgREST error (HTTP ${nestedDesc}): ${baseMessage}`,
      };
    }
    return { ok: false, rows: null, errorMessage: baseMessage };
  }

  if (hasError && rawError === undefined) {
    return {
      ok: false,
      rows: null,
      errorMessage: 'PostgREST returned an incomplete response envelope with undefined error',
    };
  }

  if (topStatus.kind === 'invalid') {
    return {
      ok: false,
      rows: null,
      errorMessage: `PostgREST returned invalid HTTP status (${topStatus.described})`,
    };
  }

  if (topStatus.kind === 'http_error') {
    return {
      ok: false,
      rows: null,
      errorMessage: `PostgREST returned HTTP status ${topStatus.described}`,
    };
  }

  if (!hasData && !hasError) {
    return {
      ok: false,
      rows: null,
      errorMessage: 'PostgREST returned an empty response envelope',
    };
  }

  if (!hasError) {
    return {
      ok: false,
      rows: null,
      errorMessage: 'PostgREST returned an incomplete response envelope missing error',
    };
  }

  if (!hasData) {
    return { ok: false, rows: null, errorMessage: 'PostgREST returned missing data' };
  }

  if (!isPlainArray(rawData)) {
    const desc = rawData === null ? 'null' : typeof rawData;
    return { ok: false, rows: null, errorMessage: `PostgREST returned non-array data (${desc})` };
  }

  let rawLength: unknown;
  try {
    rawLength = rawData.length;
  } catch {
    return { ok: false, rows: null, errorMessage: 'PostgREST returned unreadable data length' };
  }
  if (
    typeof rawLength !== 'number' ||
    !Number.isInteger(rawLength) ||
    rawLength < 0 ||
    Object.is(rawLength, -0)
  ) {
    return { ok: false, rows: null, errorMessage: 'PostgREST returned invalid data length' };
  }
  if (rawLength > maxPageSize) {
    return {
      ok: false,
      rows: null,
      errorMessage: `PostgREST returned oversized page (${rawLength} > ${maxPageSize})`,
    };
  }

  const rows: Row[] = [];
  for (let i = 0; i < rawLength; i += 1) {
    const present = hasOwnStrict(rawData, String(i));
    if (present === OWN_PROP_THREW) {
      return {
        ok: false,
        rows: null,
        errorMessage: `PostgREST returned unreadable row at index ${i}`,
      };
    }
    if (!present) {
      return {
        ok: false,
        rows: null,
        errorMessage: `PostgREST returned sparse array hole at index ${i}`,
      };
    }
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(rawData, i);
    } catch {
      return {
        ok: false,
        rows: null,
        errorMessage: `PostgREST returned unreadable row at index ${i}`,
      };
    }
    if (!desc || (('get' in desc || 'set' in desc) && typeof desc.get !== 'function')) {
      return {
        ok: false,
        rows: null,
        errorMessage: `PostgREST returned write-only row at index ${i}`,
      };
    }
    let item: unknown;
    try {
      item = (rawData as Record<number, unknown>)[i];
    } catch {
      return {
        ok: false,
        rows: null,
        errorMessage: `PostgREST returned throwing row getter at index ${i}`,
      };
    }
    const rowCheck = validateAndMaterializeRow(item, i);
    if (!rowCheck.ok) {
      return { ok: false, rows: null, errorMessage: rowCheck.problem };
    }
    appendArrayElement(rows, rowCheck.row);
  }

  return { ok: true, rows, status: topStatus.status };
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
    const raw = readOwnPropStrict(options, key);
    if (raw === OWN_PROP_THREW || raw === OWN_PROP_WRITE_ONLY) {
      throw new Error(`Invalid readAll option: ${key}`);
    }
    if (raw === undefined) return fallback;
    if (
      typeof raw !== 'number' ||
      !Number.isInteger(raw) ||
      Object.is(raw, -0) ||
      raw < 1 ||
      raw > ceiling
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
      throw new Error(`Failed to read ${safeLabel}: ${validated.errorMessage}`);
    }
    if (out.length + validated.rows.length > maxTotalRows) {
      throw new Error(`Failed to read ${safeLabel}: exceeded total row cap (${maxTotalRows})`);
    }
    for (let i = 0; i < validated.rows.length; i += 1) {
      appendArrayElement(out, validated.rows[i]!);
    }
    if (validated.rows.length < pageSize) return out;
  }
  throw new Error(`Failed to read ${safeLabel}: more than ${maxPages} pages`);
}

/* -------------------------------------------------------------------------- */
/* Database Reads & Audit                                                      */
/* -------------------------------------------------------------------------- */

interface ReadMaster extends KeySpecMaster {
  readonly name: string;
  readonly specifications: unknown;
  readonly metadata: unknown;
  readonly updatedAt: string | null;
}

/** Published product masters in the categories that have a rule, with the stores the rule reads. */
export async function readRuleMasters(supabase: RateSupabaseClient): Promise<ReadMaster[]> {
  const ruleSlugs = Object.keys(REQUIRED_KEY_SPECS_BY_CATEGORY);
  const ruleSlugSet = new Set(ruleSlugs);
  const cats = await readAll('categories', (from, to) => {
    let q = callClientMethod(
      callClientMethod(supabase, 'from', 'categories'),
      'select',
      'id, slug'
    );
    q = callClientMethod(q, 'in', 'slug', ruleSlugs);
    q = callClientMethod(q, 'order', 'id');
    return callClientMethod(q, 'range', from, to);
  });
  const slugById = new Map<string, string>();
  for (let i = 0; i < cats.length; i += 1) {
    const c = cats[i]!;
    const id = readRequiredRowId(c, 'id', 'categories', i);
    const slug = readRequiredRowId(c, 'slug', 'categories', i);
    if (!ruleSlugSet.has(slug)) {
      throw new Error(
        `Failed to read categories: row at index ${i} has unrequested slug ${JSON.stringify(slug)}`
      );
    }
    const existingSlug = slugById.get(id);
    if (existingSlug !== undefined && existingSlug !== slug) {
      throw new Error(`Failed to read categories: conflicting slug for category id "${id}"`);
    }
    slugById.set(id, slug);
  }
  if (slugById.size === 0) return [];
  const categoryIds = [...slugById.keys()];
  const rows = await readAll('masters', (from, to) => {
    let q = callClientMethod(
      callClientMethod(supabase, 'from', 'master_products'),
      'select',
      'id, model_key, name, brand, category_id, key_specs, specifications, metadata, updated_at'
    );
    q = callClientMethod(q, 'eq', 'status', 'published');
    q = callClientMethod(q, 'eq', 'entity_type', 'product');
    q = callClientMethod(q, 'in', 'category_id', categoryIds);
    q = callClientMethod(q, 'order', 'id');
    return callClientMethod(q, 'range', from, to);
  });
  const out: ReadMaster[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]!;
    const id = readRequiredRowId(r, 'id', 'masters', i);
    const modelKey = readRequiredModelKey(r, 'masters', i);
    const categoryId = readRequiredRowId(r, 'category_id', 'masters', i);
    const categorySlug = slugById.get(categoryId);
    if (categorySlug === undefined) {
      throw new Error(`Failed to read masters: row at index ${i} has unrequested category_id`);
    }
    const specifications = readStrictRowProp(r, 'specifications', 'masters', i);
    let customFields: unknown = undefined;
    if (
      typeof specifications === 'object' &&
      specifications !== null &&
      !safeIsArray(specifications)
    ) {
      if (!isPlainEnvelope(specifications)) {
        throw new Error(`Failed to read masters: row at index ${i} has malformed specifications`);
      }
      const rawCustomFields = readOwnPropStrict(specifications, 'custom_fields');
      if (rawCustomFields === OWN_PROP_WRITE_ONLY || rawCustomFields === OWN_PROP_THREW) {
        throw new Error(
          `Failed to read masters: row at index ${i} has unreadable specifications.custom_fields`
        );
      }
      customFields = rawCustomFields;
    }
    const keySpecs = readStrictRowProp(r, 'key_specs', 'masters', i);
    const metadata = readStrictRowProp(r, 'metadata', 'masters', i);
    out.push({
      id,
      modelKey,
      name: str(r, 'name'),
      categorySlug,
      brand: str(r, 'brand') || null,
      keySpecs,
      customFields,
      specifications,
      metadata,
      updatedAt: str(r, 'updated_at') || null,
    });
  }
  return out;
}

function normalizeMasterIds(masterIds: readonly string[]): string[] {
  if (!isPlainArray(masterIds)) {
    throw new Error('masterIds must be a plain array');
  }
  let len: unknown;
  try {
    len = masterIds.length;
  } catch {
    throw new Error('masterIds length could not be read');
  }
  if (typeof len !== 'number' || !Number.isInteger(len) || len < 0 || Object.is(len, -0)) {
    throw new Error('masterIds length is invalid');
  }
  const seen = new Set<string>();
  const unique: string[] = [];
  for (let i = 0; i < len; i += 1) {
    const present = hasOwnStrict(masterIds, String(i));
    if (present === OWN_PROP_THREW) {
      throw new Error(`masterIds element at index ${i} could not be inspected`);
    }
    if (!present) {
      throw new Error(`masterIds contains a sparse hole at index ${i}`);
    }
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(masterIds, i);
    } catch {
      throw new Error(`masterIds element at index ${i} could not be read`);
    }
    if (!desc || (('get' in desc || 'set' in desc) && typeof desc.get !== 'function')) {
      throw new Error(`masterIds element at index ${i} is a write-only accessor`);
    }
    let value: unknown;
    try {
      value = (masterIds as Record<number, unknown>)[i];
    } catch {
      throw new Error(`masterIds element at index ${i} getter threw`);
    }
    if (
      typeof value !== 'string' ||
      value.length === 0 ||
      value.length > MAX_IDENTIFIER_LENGTH ||
      /[\s\p{Cc}]/u.test(value) ||
      !isWellFormedUtf16(value)
    ) {
      throw new Error(`masterIds element at index ${i} is missing or invalid`);
    }
    if (!seen.has(value)) {
      seen.add(value);
      appendArrayElement(unique, value);
    }
  }
  return unique;
}

/** The listings of the given masters, in the shape the gap planner reads. */
export async function readGapListings(
  supabase: RateSupabaseClient,
  masterIds: readonly string[]
): Promise<Map<string, GapListing[]>> {
  const uniqueMasterIds = normalizeMasterIds(masterIds);
  const out = new Map<string, GapListing[]>();
  for (let i = 0; i < uniqueMasterIds.length; i += ID_CHUNK) {
    const chunk = uniqueMasterIds.slice(i, i + ID_CHUNK);
    const chunkSet = new Set(chunk);
    const rows = await readAll('listings', (from, to) => {
      let q = callClientMethod(
        callClientMethod(supabase, 'from', 'products'),
        'select',
        'id, cluster_id, title, metadata, attributes'
      );
      q = callClientMethod(q, 'in', 'cluster_id', chunk);
      q = callClientMethod(q, 'order', 'id');
      return callClientMethod(q, 'range', from, to);
    });
    for (let rowIdx = 0; rowIdx < rows.length; rowIdx += 1) {
      const r = rows[rowIdx]!;
      readRequiredRowId(r, 'id', 'listings', rowIdx);
      const clusterId = readRequiredRowId(r, 'cluster_id', 'listings', rowIdx);
      if (!chunkSet.has(clusterId)) {
        throw new Error(
          `Failed to read listings: row at index ${rowIdx} has cluster_id not in requested chunk`
        );
      }
      const rawTitle = readStrictRowProp(r, 'title', 'listings', rowIdx);
      const rawMetadata = readStrictRowProp(r, 'metadata', 'listings', rowIdx);
      const rawAttributes = readStrictRowProp(r, 'attributes', 'listings', rowIdx);
      const list = out.get(clusterId) ?? [];
      list.push({
        title: typeof rawTitle === 'string' ? rawTitle : null,
        metadata: rawMetadata ?? null,
        attributes: rawAttributes ?? null,
      });
      out.set(clusterId, list);
    }
  }
  return out;
}

export interface KeySpecAudit {
  readonly report: KeySpecReport;
  /** `--expect` of the pinned plan: what `planBackfill` changes for `report.onlyKeys`. */
  readonly expect: number;
}

function validateAuditNow(now: unknown): string {
  let isDate = false;
  try {
    isDate = now instanceof Date;
  } catch {
    throw new Error('runKeySpecAudit requires a valid Date instance for now.');
  }
  if (!isDate) {
    throw new Error('runKeySpecAudit requires a valid Date instance for now.');
  }
  let methodTime: number;
  let internalTime: number;
  try {
    methodTime = (now as Date).getTime();
    internalTime = Date.prototype.getTime.call(now);
  } catch {
    throw new Error('runKeySpecAudit requires a valid Date instance for now.');
  }
  if (
    typeof methodTime !== 'number' ||
    !Number.isFinite(methodTime) ||
    !Number.isFinite(internalTime)
  ) {
    throw new Error('runKeySpecAudit requires a valid Date instance for now.');
  }
  return new Date(internalTime).toISOString();
}

export async function runKeySpecAudit(
  supabase: RateSupabaseClient,
  now: Date = new Date()
): Promise<KeySpecAudit> {
  const generatedAt = validateAuditNow(now);
  const masters = await readRuleMasters(supabase);
  // First pass: which custom-field masters miss a key at all (the cheap check, no listings;
  // with no plan yet every one of them reads as not fillable, so both lists are candidates).
  const firstPass = buildKeySpecReport({
    generatedAt,
    masters,
    plannedAdds: new Map(),
  });
  const candidates = new Set([
    ...firstPass.fillable.map(m => m.modelKey),
    ...firstPass.unfillable.map(m => m.modelKey),
  ]);
  const scoped = masters.filter(m => candidates.has(m.modelKey));
  const listings = await readGapListings(
    supabase,
    scoped.map(m => m.id)
  );
  const rows: MasterRow[] = scoped.map(m => ({
    id: m.id,
    model_key: m.modelKey,
    name: m.name,
    categorySlug: m.categorySlug,
    key_specs: m.keySpecs,
    specifications: m.specifications,
    metadata: m.metadata,
    updatedAt: m.updatedAt,
  }));
  const plan = planBackfill(rows, listings, [...candidates], { includeNonThin: true });
  const plannedAdds = new Map(plan.planned.map(p => [p.modelKey, Object.keys(p.plan.add)]));
  const report = buildKeySpecReport({ generatedAt, masters, plannedAdds });
  // The pinned plan is the masters that gain a required key; recount it the way the job will.
  const pinned = planBackfill(rows, listings, [...report.onlyKeys], { includeNonThin: true });
  logger.info(
    'audit_key_specs.done',
    `${report.totalMissing} of ${report.totalMasters} published master(s) miss a required key: ${report.fillable.length} fillable, ${report.unfillable.length} not fillable, ${report.needsSeed.length} need a sourced seed`
  );
  return { report, expect: pinned.planned.length };
}

/* -------------------------------------------------------------------------- */
/* Env & Supabase Client Resolution                                            */
/* -------------------------------------------------------------------------- */

export interface AuditKeySpecsEnvConfig {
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
  }
) => unknown;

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
  return rawKey;
}

/**
 * Validates and resolves the Supabase target URL and secret key from an injectable env record.
 * Rejects non-plain/revoked/own-`__proto__` env objects, inherited `Object.prototype` properties,
 * write-only or throwing accessors (without letting fallbacks mask them), non-string values,
 * whitespace, control characters, lone surrogates, oversized values, and unsafe/SSRF URLs.
 */
export function resolveAuditKeySpecsEnv(
  env: Record<string, string | undefined> = process.env
): AuditKeySpecsEnvConfig {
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

export async function createRateSupabaseClientFromEnv(
  env: Record<string, string | undefined> = process.env,
  createClientFn?: SupabaseClientFactory
): Promise<RateSupabaseClient> {
  const { url, key } = resolveAuditKeySpecsEnv(env);
  if (createClientFn !== undefined && typeof createClientFn !== 'function') {
    throw new Error('createClientFn must be a function.');
  }
  const createClient = createClientFn ?? (await import('@supabase/supabase-js')).createClient;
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
  const schemaFn = resolveMethod(client, 'schema');
  if (!schemaFn) {
    throw new Error('scopeSupabaseToRate requires a valid SupabaseClient with a .schema() method');
  }
  const scoped = scopeSupabaseToRate(client as Parameters<typeof scopeSupabaseToRate>[0]);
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
    const { report, expect } = await runKeySpecAudit(
      await createRateSupabaseClientFromEnv(process.env)
    );
    const only = report.onlyKeys.join(',');
    const text =
      format === 'json'
        ? JSON.stringify({ ...report, pinnedPlan: { only, expect } }, null, 2)
        : format === 'only'
          ? only
          : formatKeySpecMarkdown(report);
    process.stdout.write(`${text}\n`);
  })().catch((err: unknown) => {
    logger.error(
      'audit_key_specs.fatal',
      `Key spec audit failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
