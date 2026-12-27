/**
 * `audit:listing-categories` (DOS/Rate#3658): a read-only report of listings whose category
 * differs from the category of their master. Nothing is written (no write call is made). A
 * report, not a gate: findings never change the exit code; only a failed run exits 1.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm exec tsx src/shopee/jobs/audit-listing-categories.ts [--format markdown|json|ids]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import {
  buildListingCategoryReport,
  findCategoryMismatches,
  formatListingCategoryMarkdown,
  formatListingIds,
  type AuditListing,
  type AuditListingMaster,
  type ListingCategoryReport,
} from '../listing-category-audit.js';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('AuditListingCategoriesJob');

type Row = Record<string, unknown>;

export const PAGE_SIZE = 1000;
export const MAX_PAGES = 2000;
export const MAX_ROWS = 500_000;
export const DEFAULT_PAGE_TIMEOUT_MS = 30_000;
export const MAX_PAGE_TIMEOUT_MS = 120_000;
export const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
export const MAX_FETCH_TIMEOUT_MS = 120_000;

const MAX_CLI_ARGS = 64;
const MAX_CLI_ARG_LENGTH = 1024;
const MAX_IDENTIFIER_LENGTH = 256;
const MAX_TEXT_LENGTH = 4096;
const MAX_PATH_LENGTH = 4096;
const MAX_SUPABASE_URL_LENGTH = 2048;
const MAX_SUPABASE_KEY_LENGTH = 4096;

const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const OWN_PROP_WRITE_ONLY = Symbol('OWN_PROP_WRITE_ONLY');
const MALFORMED_ENVELOPE = Symbol('MALFORMED_ENVELOPE');

const READ_ALLOWED_HTTP_STATUSES: ReadonlySet<number> = new Set([200, 206]);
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

export type OutputFormat = 'markdown' | 'json' | 'ids';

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

function callClientMethod(target: unknown, methodName: string, ...args: unknown[]): unknown {
  const fn = resolveMethod(target, methodName);
  if (!fn) {
    throw new Error(`Supabase client method "${methodName}" is not available`);
  }
  return fn(...args);
}

/**
 * Redacts credentials, Bearer tokens, JWTs, Supabase keys, embedded URL credentials,
 * sensitive query/header values, and optional explicit secrets before logging or
 * surfacing fatal errors. Strips control characters and preserves well-formed UTF-16.
 */
export function redactSecrets(
  raw: unknown,
  extraSecrets?: readonly (string | undefined)[]
): string {
  let text = '';
  if (typeof raw === 'string') {
    text = raw;
  } else {
    let isErr = false;
    try {
      isErr = raw instanceof Error;
    } catch {
      isErr = false;
    }
    if (isErr) {
      try {
        const msg = (raw as Error).message;
        text = typeof msg === 'string' ? msg : 'unknown error';
      } catch {
        text = 'unknown error';
      }
    } else {
      try {
        text = String(raw);
      } catch {
        text = 'unknown error';
      }
    }
  }

  let out = toWellFormedUtf16(text)
    .replace(/\p{Cc}+/gu, ' ')
    .trim();
  if (safeIsArray(extraSecrets)) {
    for (let i = 0; i < extraSecrets.length; i += 1) {
      let secret: unknown;
      try {
        secret = Object.hasOwn(extraSecrets, String(i)) ? extraSecrets[i] : undefined;
      } catch {
        secret = undefined;
      }
      if (typeof secret === 'string') {
        const trimmed = secret.trim();
        if (trimmed.length >= 6) {
          out = out.split(trimmed).join('[REDACTED]');
        }
      }
    }
  }

  out = out
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^:\s/@]+):([^@\s/]+)@/gi, '$1[REDACTED]:[REDACTED]@')
    .replace(/Bearer\s+[^\s"'`,;)}]+/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, '[REDACTED]')
    .replace(
      /\b(?:sb_secret|sb_publishable|sbp|dos_sk|sk_live|sk_test)_[A-Za-z0-9_-]+/gi,
      '[REDACTED]'
    )
    .replace(
      /([?&](?:apikey|api_key|access_token|token|secret|key|password)=)[^&\s"'`,;)}]+/gi,
      '$1[REDACTED]'
    )
    .replace(
      /(\b(?:apikey|api_key|x-api-key|supabase_secret_key|supabase_key)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}"']+)/gi,
      '$1[REDACTED]'
    )
    .replace(
      /(\bauthorization\s*[:=]\s*)(?:bearer\s+|basic\s+)?(?:"[^"]*"|'[^']*'|[^\s,;}"']+)/gi,
      '$1[REDACTED]'
    );

  return sliceWellFormedUtf16(out, 1000).trimEnd() || 'unknown error';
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
  let seenFormat = false;

  for (let i = 0; i < len; i += 1) {
    const arg = readCliArg(argv, i);
    const eqIndex = arg.indexOf('=');
    const hasEq = eqIndex !== -1;
    const name = hasEq ? arg.slice(0, eqIndex) : arg;
    if (name !== '--format') {
      throw new Error(`Unknown argument ${JSON.stringify(arg)}`);
    }
    if (seenFormat) {
      throw new Error('--format is repeated');
    }
    seenFormat = true;

    let value: string;
    if (hasEq) {
      value = arg.slice(eqIndex + 1);
    } else {
      if (i + 1 >= len) {
        throw new Error('--format must be markdown, json or ids, missing value');
      }
      const next = readCliArg(argv, i + 1);
      if (next.startsWith('-')) {
        throw new Error(`--format must be markdown, json or ids, got flag ${JSON.stringify(next)}`);
      }
      value = next;
      i += 1;
    }

    if (value !== 'markdown' && value !== 'json' && value !== 'ids') {
      throw new Error(`--format must be markdown, json or ids, got ${JSON.stringify(value)}`);
    }
    format = value;
  }
  return { format };
}

/* -------------------------------------------------------------------------- */
/* Row Field Readers                                                           */
/* -------------------------------------------------------------------------- */

function readStrictRowProp(
  row: unknown,
  key: string,
  errPrefix: string,
  rowIndex: number
): unknown {
  if (!isPlainEnvelope(row)) {
    throw new Error(`${errPrefix}: row at index ${rowIndex} is not a plain object`);
  }
  if (isUnsafeObjectKey(key)) {
    throw new Error(`${errPrefix}: unsafe property key "${key}"`);
  }
  const value = readOwnPropStrict(row, key);
  if (value === OWN_PROP_WRITE_ONLY) {
    throw new Error(`${errPrefix}: row at index ${rowIndex} has write-only property "${key}"`);
  }
  if (value === OWN_PROP_THREW) {
    throw new Error(`${errPrefix}: row at index ${rowIndex} getter threw for property "${key}"`);
  }
  return value;
}

function readRequiredRowId(row: unknown, key: string, errPrefix: string, rowIndex: number): string {
  const value = readStrictRowProp(row, key, errPrefix, rowIndex);
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_IDENTIFIER_LENGTH ||
    /[\s\p{Cc}]/u.test(value) ||
    !isWellFormedUtf16(value)
  ) {
    throw new Error(`${errPrefix}: row at index ${rowIndex} has missing or invalid ${key}`);
  }
  return value;
}

function readNullableRowId(
  row: unknown,
  key: string,
  errPrefix: string,
  rowIndex: number
): string | null {
  const value = readStrictRowProp(row, key, errPrefix, rowIndex);
  if (value === null) {
    return null;
  }
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_IDENTIFIER_LENGTH ||
    /[\s\p{Cc}]/u.test(value) ||
    !isWellFormedUtf16(value)
  ) {
    throw new Error(`${errPrefix}: row at index ${rowIndex} has missing or invalid ${key}`);
  }
  return value;
}

function readOptionalRowId(
  row: unknown,
  key: string,
  errPrefix: string,
  rowIndex: number
): string | null {
  const value = readStrictRowProp(row, key, errPrefix, rowIndex);
  if (value === undefined || value === null) {
    return null;
  }
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_IDENTIFIER_LENGTH ||
    /[\s\p{Cc}]/u.test(value) ||
    !isWellFormedUtf16(value)
  ) {
    throw new Error(`${errPrefix}: row at index ${rowIndex} has invalid ${key}`);
  }
  return value;
}

function readRequiredTextField(
  row: unknown,
  key: string,
  maxLength: number,
  errPrefix: string,
  rowIndex: number
): string {
  const value = readStrictRowProp(row, key, errPrefix, rowIndex);
  if (typeof value !== 'string') {
    throw new Error(`${errPrefix}: row at index ${rowIndex} has missing or invalid ${key}`);
  }
  return sanitizeText(value, maxLength);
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
      if (Object.hasOwn(cur, 'then')) {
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
      if (Object.hasOwn(cur, 'then')) {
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
    return redactSecrets(sanitizeText(rawError) || 'error');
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
      return redactSecrets(sanitizeText(rawError.message) || 'malformed non-plain error');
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
 * Keeps `status === undefined` valid for existing unit-test mocks while failing closed on
 * non-plain/revoked/own-`__proto__` envelopes, write-only or throwing accessors, any present
 * non-read HTTP status (`1xx`, `204`, `205`, `3xx`, `4xx`, `429`, `5xx`, `0`, `-0`, non-integer
 * or invalid), non-null `error` (including contradictory `2xx + error` and nested `error.status`),
 * missing/null/non-array/subclass/sparse/oversized `data`, and non-plain rows.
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
    const rawBase = cleanMessage || cleanDetails || cleanCode || 'error';
    const baseMessage = redactSecrets(rawBase);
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

/* -------------------------------------------------------------------------- */
/* Bounded Paginated Reader                                                    */
/* -------------------------------------------------------------------------- */

export interface ReadAllOptions {
  readonly pageSize?: number;
  readonly maxPages?: number;
  readonly maxRows?: number;
  readonly pageTimeoutMs?: number;
}

function resolveReadAllOptions(options: ReadAllOptions | undefined): {
  readonly pageSize: number;
  readonly maxPages: number;
  readonly maxRows: number;
  readonly pageTimeoutMs: number;
} {
  if (options === undefined) {
    return {
      pageSize: PAGE_SIZE,
      maxPages: MAX_PAGES,
      maxRows: MAX_ROWS,
      pageTimeoutMs: DEFAULT_PAGE_TIMEOUT_MS,
    };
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
    maxRows: parseBound('maxRows', MAX_ROWS, MAX_ROWS),
    pageTimeoutMs: parseBound('pageTimeoutMs', DEFAULT_PAGE_TIMEOUT_MS, MAX_PAGE_TIMEOUT_MS),
  };
}

async function awaitPageWithTimeout(
  page: (from: number, to: number) => unknown,
  from: number,
  to: number,
  timeoutMs: number,
  errPrefix: string,
  pageIndex: number
): Promise<{ readonly raw: unknown }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return await new Promise<{ readonly raw: unknown }>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const finish = (value: { readonly raw: unknown }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    timer = setTimeout(() => {
      fail(new Error(`${errPrefix}: page ${pageIndex} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    try {
      const query = page(from, to);
      void awaitQueryResult(query).then(finish, fail);
    } catch (err) {
      fail(err);
    }
  });
}

export async function readAll(
  label: string,
  page: (from: number, to: number) => unknown,
  options?: ReadAllOptions
): Promise<Row[]> {
  const safeLabel = sanitizeText(label, 160) || 'query';
  const errPrefix = `Failed to read ${safeLabel}`;
  if (typeof page !== 'function') {
    throw new Error(`${errPrefix}: page callback must be a function`);
  }
  const { pageSize, maxPages, maxRows, pageTimeoutMs } = resolveReadAllOptions(options);
  const out: Row[] = [];
  const seenIds = new Set<string>();
  let prevPageMaxId: string | null = null;

  for (let p = 0; p < maxPages; p += 1) {
    const from = p * pageSize;
    const to = from + pageSize - 1;
    let raw: unknown;
    try {
      ({ raw } = await awaitPageWithTimeout(page, from, to, pageTimeoutMs, errPrefix, p));
    } catch (err) {
      const msg = redactSecrets(err);
      if (msg.startsWith(`${errPrefix}:`)) {
        throw new Error(msg);
      }
      throw new Error(`${errPrefix}: ${msg}`);
    }
    const validated = validatePostgrestReadEnvelope(raw, { maxPageSize: pageSize });
    if (!validated.ok) {
      throw new Error(`${errPrefix}: ${validated.errorMessage}`);
    }
    if (out.length + validated.rows.length > maxRows) {
      throw new Error(`${errPrefix}: exceeded total row cap (${maxRows})`);
    }
    let pageMaxId: string | null = null;
    for (let i = 0; i < validated.rows.length; i += 1) {
      const row = validated.rows[i]!;
      const id = readRequiredRowId(row, 'id', errPrefix, out.length);
      if (seenIds.has(id)) {
        throw new Error(`${errPrefix}: duplicate id ${JSON.stringify(id)}`);
      }
      if (prevPageMaxId !== null && id < prevPageMaxId) {
        throw new Error(
          `${errPrefix}: non-monotonic id ${JSON.stringify(id)} across pages after ${JSON.stringify(prevPageMaxId)}`
        );
      }
      seenIds.add(id);
      if (pageMaxId === null || id > pageMaxId) {
        pageMaxId = id;
      }
      appendArrayElement(out, row);
    }
    if (pageMaxId !== null) {
      prevPageMaxId = pageMaxId;
    }
    if (validated.rows.length < pageSize) return out;
  }
  throw new Error(`${errPrefix}: more than ${maxPages} pages`);
}

/* -------------------------------------------------------------------------- */
/* Audit Runner                                                                */
/* -------------------------------------------------------------------------- */

function validateAuditNow(now: unknown): string {
  let isDate = false;
  try {
    isDate = now instanceof Date;
  } catch {
    throw new Error('runListingCategoryAudit requires a valid Date instance for now.');
  }
  if (!isDate) {
    throw new Error('runListingCategoryAudit requires a valid Date instance for now.');
  }
  let methodTime: number;
  let internalTime: number;
  try {
    methodTime = (now as Date).getTime();
    internalTime = Date.prototype.getTime.call(now);
  } catch {
    throw new Error('runListingCategoryAudit requires a valid Date instance for now.');
  }
  if (
    typeof methodTime !== 'number' ||
    !Number.isFinite(methodTime) ||
    !Number.isFinite(internalTime)
  ) {
    throw new Error('runListingCategoryAudit requires a valid Date instance for now.');
  }
  return new Date(internalTime).toISOString();
}

export async function runListingCategoryAudit(
  supabase: RateSupabaseClient,
  now: Date = new Date(),
  options?: ReadAllOptions
): Promise<ListingCategoryReport> {
  if (!resolveMethod(supabase, 'from')) {
    throw new Error(
      'runListingCategoryAudit requires a valid Supabase client with a .from() method.'
    );
  }
  const generatedAt = validateAuditNow(now);
  if (options !== undefined) {
    resolveReadAllOptions(options);
  }

  const categories = await readAll(
    'categories',
    (from, to) => {
      let q = callClientMethod(
        callClientMethod(supabase, 'from', 'categories'),
        'select',
        'id, slug'
      );
      q = callClientMethod(q, 'order', 'id');
      return callClientMethod(q, 'range', from, to);
    },
    options
  );
  const categorySlugById = new Map<string, string>();
  for (let i = 0; i < categories.length; i += 1) {
    const c = categories[i]!;
    const id = readRequiredRowId(c, 'id', 'Failed to read categories', i);
    const slug = readRequiredRowId(c, 'slug', 'Failed to read categories', i);
    if (categorySlugById.has(id)) {
      throw new Error(`Failed to read categories: duplicate id ${JSON.stringify(id)}`);
    }
    categorySlugById.set(id, slug);
  }

  const masterRows = await readAll(
    'master_products',
    (from, to) => {
      let q = callClientMethod(
        callClientMethod(supabase, 'from', 'master_products'),
        'select',
        'id, status, category_id'
      );
      q = callClientMethod(q, 'order', 'id');
      return callClientMethod(q, 'range', from, to);
    },
    options
  );
  const masters: AuditListingMaster[] = [];
  const masterIds = new Set<string>();
  for (let i = 0; i < masterRows.length; i += 1) {
    const r = masterRows[i]!;
    const id = readRequiredRowId(r, 'id', 'Failed to read master_products', i);
    const status = readNullableRowId(r, 'status', 'Failed to read master_products', i) ?? '';
    const categoryId = readOptionalRowId(r, 'category_id', 'Failed to read master_products', i);
    if (masterIds.has(id)) {
      throw new Error(`Failed to read master_products: duplicate id ${JSON.stringify(id)}`);
    }
    masterIds.add(id);
    appendArrayElement(masters, {
      id,
      status,
      categoryId,
    });
  }

  const listingRows = await readAll(
    'listings',
    (from, to) => {
      let q = callClientMethod(
        callClientMethod(supabase, 'from', 'products'),
        'select',
        'id, platform, title, cluster_id, category_id'
      );
      q = callClientMethod(q, 'not', 'cluster_id', 'is', null);
      q = callClientMethod(q, 'order', 'id');
      return callClientMethod(q, 'range', from, to);
    },
    options
  );
  const listings: AuditListing[] = [];
  const listingIds = new Set<string>();
  for (let i = 0; i < listingRows.length; i += 1) {
    const r = listingRows[i]!;
    const id = readRequiredRowId(r, 'id', 'Failed to read listings', i);
    const platform = readRequiredRowId(r, 'platform', 'Failed to read listings', i);
    const title = readRequiredTextField(r, 'title', MAX_TEXT_LENGTH, 'Failed to read listings', i);
    const masterId = readRequiredRowId(r, 'cluster_id', 'Failed to read listings', i);
    const categoryId = readOptionalRowId(r, 'category_id', 'Failed to read listings', i);
    if (listingIds.has(id)) {
      throw new Error(`Failed to read listings: duplicate id ${JSON.stringify(id)}`);
    }
    listingIds.add(id);
    appendArrayElement(listings, {
      id,
      platform,
      title,
      masterId,
      categoryId,
    });
  }

  const mismatches = findCategoryMismatches(listings, masters, categorySlugById);
  const report = buildListingCategoryReport({
    generatedAt,
    listingsChecked: listings.length,
    mismatches,
  });
  logger.info(
    'audit_listing_categories.done',
    `${mismatches.length} of ${listings.length} linked listing(s) differ from their master's category`
  );
  return report;
}

/* -------------------------------------------------------------------------- */
/* Env, Bounded Fetch & Supabase Client Resolution                             */
/* -------------------------------------------------------------------------- */

export interface AuditEnvConfig {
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

function selectEnvVarTrimFirst(
  env: Record<string, unknown>,
  primaryName: string,
  fallbackName: string,
  maxLength: number
): { readonly envName: string; readonly value: string | undefined } {
  const primary = readStrictEnvVar(env, primaryName);
  if (primary !== undefined) {
    if (primary.length > maxLength) {
      throw new Error(`${primaryName} exceeds maximum length (${maxLength}).`);
    }
    if (/\p{Cc}/u.test(primary)) {
      throw new Error(`${primaryName} contains control characters.`);
    }
    if (!isWellFormedUtf16(primary)) {
      throw new Error(`${primaryName} contains a lone surrogate.`);
    }
    if (primary.trim() !== '') {
      return { envName: primaryName, value: primary };
    }
  }

  const fallback = readStrictEnvVar(env, fallbackName);
  if (fallback !== undefined) {
    if (fallback.length > maxLength) {
      throw new Error(`${fallbackName} exceeds maximum length (${maxLength}).`);
    }
    if (/\p{Cc}/u.test(fallback)) {
      throw new Error(`${fallbackName} contains control characters.`);
    }
    if (!isWellFormedUtf16(fallback)) {
      throw new Error(`${fallbackName} contains a lone surrogate.`);
    }
    if (fallback.trim() !== '') {
      return { envName: fallbackName, value: fallback };
    }
  }

  return { envName: primaryName, value: undefined };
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
 * Uses trim-first fallback so whitespace-only primary env vars do not mask valid fallbacks,
 * while rejecting non-plain/revoked/own-`__proto__` env objects, inherited properties, write-only
 * or throwing accessors, non-string values, control characters, whitespace, lone surrogates,
 * non-ASCII/oversized values, `sb_publishable_` and JWT `role: "anon"` keys, and unsafe URLs.
 */
export function resolveAuditEnv(
  env: Record<string, string | undefined> = process.env
): AuditEnvConfig {
  if (!isProcessEnvOrPlainRecord(env)) {
    throw new Error('Environment record must be a plain object.');
  }

  const selectedUrl = selectEnvVarTrimFirst(
    env,
    'SUPABASE_URL',
    'NEXT_PUBLIC_SUPABASE_URL',
    MAX_SUPABASE_URL_LENGTH
  );
  const selectedKey = selectEnvVarTrimFirst(
    env,
    'SUPABASE_SECRET_KEY',
    'SUPABASE_KEY',
    MAX_SUPABASE_KEY_LENGTH
  );

  const { url, host } = validateRawSupabaseUrl(selectedUrl.value, selectedUrl.envName);
  const key = validateSupabaseKey(selectedKey.value, selectedKey.envName);
  return { url, host, key };
}

/**
 * Wraps `fetch` with a bounded per-request AbortController timeout so hung Supabase
 * HTTP requests cannot stall the audit indefinitely.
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
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (callerSignal && onCallerAbort) {
        callerSignal.removeEventListener('abort', onCallerAbort);
        onCallerAbort = undefined;
      }
    };

    const nextInit: RequestInit =
      init !== undefined ? { ...init, signal: controller.signal } : { signal: controller.signal };

    return await new Promise<Response>((resolve, reject) => {
      let settled = false;
      const finish = (response: Response) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(response);
      };
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      timer = setTimeout(() => {
        const timeoutErr = new Error(`Supabase HTTP request timed out after ${timeoutMs}ms`);
        controller.abort(timeoutErr);
        fail(timeoutErr);
      }, timeoutMs);

      try {
        Promise.resolve(baseFetch(input, nextInit)).then(finish, fail);
      } catch (err) {
        fail(err);
      }
    });
  };
}

export async function createRateSupabaseClientFromEnv(
  env: Record<string, string | undefined> = process.env,
  createClientFn?: SupabaseClientFactory,
  options?: CreateRateSupabaseClientOptions
): Promise<RateSupabaseClient> {
  const { url, key } = resolveAuditEnv(env);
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
  const client = createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: {
      fetch: boundedFetch,
    },
  });
  if (typeof client !== 'object' || client === null || safeIsArray(client)) {
    throw new Error('Supabase client factory returned an invalid client.');
  }
  if (!resolveMethod(client, 'schema')) {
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
export function isDirectExecution(
  argv: unknown = typeof process !== 'undefined' ? process.argv : undefined,
  moduleUrl: unknown = import.meta.url
): boolean {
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

if (isDirectExecution()) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: '../../.env', quiet: true });
  void (async () => {
    const rawArgv = typeof process !== 'undefined' && safeIsArray(process.argv) ? process.argv : [];
    const { format } = parseArgs(rawArgv.slice(2));
    const report = await runListingCategoryAudit(
      await createRateSupabaseClientFromEnv(process.env)
    );
    const text =
      format === 'json'
        ? JSON.stringify(report, null, 2)
        : format === 'ids'
          ? formatListingIds(report)
          : formatListingCategoryMarkdown(report);
    process.stdout.write(`${text}\n`);
  })().catch((err: unknown) => {
    const extraSecrets: Array<string | undefined> = [];
    if (typeof process !== 'undefined' && process.env) {
      try {
        extraSecrets.push(process.env.SUPABASE_SECRET_KEY, process.env.SUPABASE_KEY);
      } catch {
        // Ignore inaccessible process.env during fatal cleanup.
      }
    }
    logger.error(
      'audit_listing_categories.fatal',
      `Listing category audit failed: ${redactSecrets(err, extraSecrets)}`
    );
    process.exit(1);
  });
}
