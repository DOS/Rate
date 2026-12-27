/**
 * `audit:variant-mix` (DOS/Rate#3670): a read-only report of masters whose linked listings, keyed
 * again from their titles with today's normalizer, land on 2 or more distinct keys (a laptop with
 * mixed RAM, a phone with mixed storage, a watch with mixed size, a tablet with mixed Wi-Fi/LTE).
 * Nothing is written (no write call is made). A report, not a gate: findings never change the
 * exit code; only a failed run exits 1.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm run audit:variant-mix [--format markdown|json|moves] [--status published|all]
 *     [--category <slug>]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { ProductNormalizer } from '../product-normalizer.js';
import {
  buildVariantMixReport,
  findVariantMixes,
  formatVariantMixMarkdown,
  formatVariantMixMoves,
  type MixKeyOf,
  type MixListing,
  type MixMaster,
  type VariantMixReport,
} from '../variant-mix-audit.js';
import { normalizedCandidateOf } from './item-inventory-report.js';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import { createImporterLogger } from '../logger.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('AuditVariantMixJob');

type Row = Record<string, unknown>;

export const PAGE_SIZE = 1000;
export const MAX_PAGES = 2000;
export const MAX_TOTAL_ROWS = 500_000;

const MAX_CLI_ARGS = 64;
const MAX_CLI_ARG_LENGTH = 1024;
const MAX_IDENTIFIER_LENGTH = 256;
const MAX_CATEGORY_SLUG_LENGTH = 128;
const MAX_MODEL_KEY_LENGTH = 1024;
const MAX_TEXT_LENGTH = 4096;
const MAX_PATH_LENGTH = 4096;
const MAX_SUPABASE_URL_LENGTH = 2048;
const MAX_SUPABASE_KEY_LENGTH = 4096;

const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const OWN_PROP_WRITE_ONLY = Symbol('OWN_PROP_WRITE_ONLY');
const MALFORMED_ENVELOPE = Symbol('MALFORMED_ENVELOPE');

const READ_ALLOWED_HTTP_STATUSES: ReadonlySet<number> = new Set([200, 206]);
const CATEGORY_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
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

export type OutputFormat = 'markdown' | 'json' | 'moves';
export type StatusScope = 'published' | 'all';

export interface VariantMixArgs {
  readonly format: OutputFormat;
  readonly status: StatusScope;
  readonly category: string | null;
}

/* -------------------------------------------------------------------------- */
/* Guards & Strict Property Readers                                            */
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

// Reject C0/C1 control characters except tab/LF/CR for free-text title/name fields.
function hasDisallowedTextControl(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      (code >= 0x7f && code <= 0x9f)
    ) {
      return true;
    }
  }
  return false;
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

function isValidCategorySlug(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_CATEGORY_SLUG_LENGTH &&
    !/\p{Cc}/u.test(value) &&
    isWellFormedUtf16(value) &&
    CATEGORY_SLUG_RE.test(value)
  );
}

function missingFlagValueError(
  name: '--format' | '--status' | '--category',
  gotFlag?: string
): Error {
  const suffix = gotFlag !== undefined ? `got flag ${JSON.stringify(gotFlag)}` : 'missing value';
  if (name === '--format') {
    return new Error(`--format must be markdown, json or moves, ${suffix}`);
  }
  if (name === '--status') {
    return new Error(`--status must be published or all, ${suffix}`);
  }
  return new Error(`--category must be a category slug, ${suffix}`);
}

export function parseArgs(argv: readonly string[]): VariantMixArgs {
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
  let status: StatusScope = 'published';
  let category: string | null = null;
  const seen = new Set<string>();

  for (let i = 0; i < len; i += 1) {
    const arg = readCliArg(argv, i);
    const eqIndex = arg.indexOf('=');
    const hasEq = eqIndex !== -1;
    const name = hasEq ? arg.slice(0, eqIndex) : arg;
    if (name !== '--format' && name !== '--status' && name !== '--category') {
      throw new Error(`Unknown argument ${JSON.stringify(arg)}`);
    }
    if (seen.has(name)) {
      throw new Error(`${name} is repeated`);
    }
    seen.add(name);

    let value: string;
    if (hasEq) {
      value = arg.slice(eqIndex + 1);
    } else {
      if (i + 1 >= len) {
        throw missingFlagValueError(name);
      }
      const next = readCliArg(argv, i + 1);
      if (next.startsWith('-')) {
        throw missingFlagValueError(name, next);
      }
      value = next;
      i += 1;
    }

    if (name === '--format') {
      if (value !== 'markdown' && value !== 'json' && value !== 'moves') {
        throw new Error(`--format must be markdown, json or moves, got ${JSON.stringify(value)}`);
      }
      format = value;
    } else if (name === '--status') {
      if (value !== 'published' && value !== 'all') {
        throw new Error(`--status must be published or all, got ${JSON.stringify(value)}`);
      }
      status = value;
    } else {
      if (!isValidCategorySlug(value)) {
        throw new Error(`--category must be a category slug, got ${JSON.stringify(value)}`);
      }
      category = value;
    }
  }
  return { format, status, category };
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

function readRequiredModelKey(row: unknown, errPrefix: string, rowIndex: number): string {
  const value = readStrictRowProp(row, 'model_key', errPrefix, rowIndex);
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_MODEL_KEY_LENGTH ||
    value.trim() !== value ||
    /\p{Cc}/u.test(value) ||
    !isWellFormedUtf16(value)
  ) {
    throw new Error(`${errPrefix}: row at index ${rowIndex} has missing or invalid model_key`);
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
  if (
    typeof value !== 'string' ||
    value.length > maxLength ||
    hasDisallowedTextControl(value) ||
    !isWellFormedUtf16(value)
  ) {
    throw new Error(`${errPrefix}: row at index ${rowIndex} has missing or invalid ${key}`);
  }
  return value;
}

function readOptionalTextField(
  row: unknown,
  key: string,
  maxLength: number,
  errPrefix: string,
  rowIndex: number
): string | null {
  const value = readStrictRowProp(row, key, errPrefix, rowIndex);
  if (value === undefined || value === null) {
    return null;
  }
  if (
    typeof value !== 'string' ||
    value.length > maxLength ||
    hasDisallowedTextControl(value) ||
    !isWellFormedUtf16(value)
  ) {
    throw new Error(`${errPrefix}: row at index ${rowIndex} has invalid ${key}`);
  }
  return value;
}

function readOptionalVariantSource(
  row: unknown,
  errPrefix: string,
  rowIndex: number
): string | null {
  const value = readStrictRowProp(row, 'variant_source', errPrefix, rowIndex);
  if (value === undefined || value === null) {
    return null;
  }
  if (
    typeof value !== 'string' ||
    value.length > MAX_IDENTIFIER_LENGTH ||
    /\p{Cc}/u.test(value) ||
    !isWellFormedUtf16(value)
  ) {
    throw new Error(`${errPrefix}: row at index ${rowIndex} has invalid variant_source`);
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
 * Keeps `status === undefined` valid for existing unit-test mocks while failing closed on
 * non-plain/revoked/own-`__proto__` envelopes, write-only or throwing accessors, any present
 * non-read HTTP status (`204`, `205`, `0`, `-0`, non-2xx, non-integer/invalid), non-null `error`
 * (including contradictory `2xx + error` and nested `error.status`), missing/null/non-array/
 * subclass/sparse/oversized `data`, and non-plain rows.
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
  const errPrefix = `Failed to read ${safeLabel}`;
  if (typeof page !== 'function') {
    throw new Error(`${errPrefix}: page callback must be a function`);
  }
  const { pageSize, maxPages, maxTotalRows } = resolveReadAllOptions(options);
  const out: Row[] = [];
  const seenIds = new Set<string>();
  let prevId: string | null = null;

  for (let p = 0; p < maxPages; p += 1) {
    const from = p * pageSize;
    const to = from + pageSize - 1;
    const { raw } = await awaitQueryResult(page(from, to));
    const validated = validatePostgrestReadEnvelope(raw, { maxPageSize: pageSize });
    if (!validated.ok) {
      throw new Error(`${errPrefix}: ${validated.errorMessage}`);
    }
    if (out.length + validated.rows.length > maxTotalRows) {
      throw new Error(`${errPrefix}: exceeded total row cap (${maxTotalRows})`);
    }
    for (let i = 0; i < validated.rows.length; i += 1) {
      const row = validated.rows[i]!;
      const id = readRequiredRowId(row, 'id', errPrefix, out.length);
      if (seenIds.has(id)) {
        throw new Error(`${errPrefix}: duplicate id ${JSON.stringify(id)}`);
      }
      if (prevId !== null && id < prevId) {
        throw new Error(
          `${errPrefix}: non-monotonic id ${JSON.stringify(id)} after ${JSON.stringify(prevId)}`
        );
      }
      seenIds.add(id);
      prevId = id;
      appendArrayElement(out, row);
    }
    if (validated.rows.length < pageSize) return out;
  }
  throw new Error(`${errPrefix}: more than ${maxPages} pages`);
}

/* -------------------------------------------------------------------------- */
/* Normalizer Key Helper & Audit Runner                                        */
/* -------------------------------------------------------------------------- */

/** The key today's normalizer gives a bare title in a category ('' when it gives none). */
export function normalizerKeyOf(normalizer: ProductNormalizer = new ProductNormalizer()): MixKeyOf {
  if (!resolveMethod(normalizer, 'normalize')) {
    throw new Error(
      'normalizerKeyOf requires a valid ProductNormalizer with a .normalize() method'
    );
  }
  return (title, categorySlug) => {
    if (typeof title !== 'string' || title.length === 0) {
      return '';
    }
    const safeCategory =
      typeof categorySlug === 'string' && categorySlug.length > 0 ? categorySlug : null;
    const result = normalizedCandidateOf(normalizer, title, safeCategory);
    if (!isPlainEnvelope(result)) {
      return '';
    }
    const key = readOwnPropStrict(result, 'model_key');
    if (key === OWN_PROP_THREW || key === OWN_PROP_WRITE_ONLY) {
      return '';
    }
    if (typeof key !== 'string' || /\p{Cc}/u.test(key) || !isWellFormedUtf16(key)) {
      return '';
    }
    return key;
  };
}

function validateAuditNow(now: unknown): string {
  let isDate = false;
  try {
    isDate = now instanceof Date;
  } catch {
    throw new Error('runVariantMixAudit requires a valid Date instance for now.');
  }
  if (!isDate) {
    throw new Error('runVariantMixAudit requires a valid Date instance for now.');
  }
  let methodTime: number;
  let internalTime: number;
  try {
    methodTime = (now as Date).getTime();
    internalTime = Date.prototype.getTime.call(now);
  } catch {
    throw new Error('runVariantMixAudit requires a valid Date instance for now.');
  }
  if (
    typeof methodTime !== 'number' ||
    !Number.isFinite(methodTime) ||
    !Number.isFinite(internalTime)
  ) {
    throw new Error('runVariantMixAudit requires a valid Date instance for now.');
  }
  return new Date(internalTime).toISOString();
}

function validateAuditArgs(args: unknown): Pick<VariantMixArgs, 'status' | 'category'> {
  if (!isPlainEnvelope(args)) {
    throw new Error('runVariantMixAudit requires a plain args object.');
  }
  const hasStatus = hasOwnStrict(args, 'status');
  const hasCategory = hasOwnStrict(args, 'category');
  if (hasStatus === OWN_PROP_THREW || hasCategory === OWN_PROP_THREW) {
    throw new Error('runVariantMixAudit args object is unreadable.');
  }
  if (!hasStatus) {
    throw new Error('--status must be published or all, got undefined');
  }
  const rawStatus = readOwnPropStrict(args, 'status');
  if (rawStatus === OWN_PROP_WRITE_ONLY || rawStatus === OWN_PROP_THREW) {
    throw new Error('runVariantMixAudit args.status accessor failed.');
  }
  if (rawStatus !== 'published' && rawStatus !== 'all') {
    throw new Error(`--status must be published or all, got ${JSON.stringify(rawStatus)}`);
  }

  if (!hasCategory) {
    throw new Error('--category must be a category slug or null, got undefined');
  }
  const rawCategory = readOwnPropStrict(args, 'category');
  if (rawCategory === OWN_PROP_WRITE_ONLY || rawCategory === OWN_PROP_THREW) {
    throw new Error('runVariantMixAudit args.category accessor failed.');
  }
  if (rawCategory !== null && !isValidCategorySlug(rawCategory)) {
    throw new Error(`--category must be a category slug, got ${JSON.stringify(rawCategory)}`);
  }
  return { status: rawStatus, category: rawCategory };
}

export async function runVariantMixAudit(
  supabase: RateSupabaseClient,
  args: Pick<VariantMixArgs, 'status' | 'category'> = { status: 'published', category: null },
  now: Date = new Date(),
  keyOf: MixKeyOf = normalizerKeyOf()
): Promise<VariantMixReport> {
  if (!resolveMethod(supabase, 'from')) {
    throw new Error('runVariantMixAudit requires a valid Supabase client with a .from() method.');
  }
  const validatedArgs = validateAuditArgs(args);
  const generatedAt = validateAuditNow(now);
  if (typeof keyOf !== 'function') {
    throw new Error('runVariantMixAudit requires a function for keyOf.');
  }

  const categories = await readAll('categories', (from, to) => {
    let q = callClientMethod(
      callClientMethod(supabase, 'from', 'categories'),
      'select',
      'id, slug'
    );
    q = callClientMethod(q, 'order', 'id');
    return callClientMethod(q, 'range', from, to);
  });

  const categorySlugById = new Map<string, string>();
  const categorySlugs = new Set<string>();
  for (let i = 0; i < categories.length; i += 1) {
    const c = categories[i]!;
    const id = readRequiredRowId(c, 'id', 'Failed to read categories', i);
    const slug = readRequiredRowId(c, 'slug', 'Failed to read categories', i);
    if (categorySlugById.has(id)) {
      throw new Error(`Failed to read categories: duplicate id ${JSON.stringify(id)}`);
    }
    categorySlugById.set(id, slug);
    categorySlugs.add(slug);
  }

  if (validatedArgs.category !== null && !categorySlugs.has(validatedArgs.category)) {
    throw new Error(`--category ${validatedArgs.category}: no such category`);
  }

  const masterRows = await readAll('master_products', (from, to) => {
    let q = callClientMethod(
      callClientMethod(supabase, 'from', 'master_products'),
      'select',
      'id, model_key, name, status, category_id'
    );
    q = callClientMethod(q, 'order', 'id');
    return callClientMethod(q, 'range', from, to);
  });

  const masters: MixMaster[] = [];
  const masterIds = new Set<string>();
  for (let i = 0; i < masterRows.length; i += 1) {
    const r = masterRows[i]!;
    const id = readRequiredRowId(r, 'id', 'Failed to read master_products', i);
    const modelKey = readRequiredModelKey(r, 'Failed to read master_products', i);
    const name =
      readOptionalTextField(r, 'name', MAX_TEXT_LENGTH, 'Failed to read master_products', i) ?? '';
    const status = readRequiredRowId(r, 'status', 'Failed to read master_products', i);
    const categoryId = readOptionalRowId(r, 'category_id', 'Failed to read master_products', i);
    const categorySlug = categoryId !== null ? (categorySlugById.get(categoryId) ?? '') : '';

    if (
      (validatedArgs.status === 'all' || status === 'published') &&
      (validatedArgs.category === null || categorySlug === validatedArgs.category)
    ) {
      appendArrayElement(masters, {
        id,
        modelKey,
        name,
        status,
        categorySlug,
      });
      masterIds.add(id);
    }
  }

  const listingRows = await readAll('listings', (from, to) => {
    let q = callClientMethod(
      callClientMethod(supabase, 'from', 'products'),
      'select',
      'id, platform, title, cluster_id, variant_source'
    );
    q = callClientMethod(q, 'not', 'cluster_id', 'is', null);
    q = callClientMethod(q, 'order', 'id');
    return callClientMethod(q, 'range', from, to);
  });

  const listings: MixListing[] = [];
  for (let i = 0; i < listingRows.length; i += 1) {
    const r = listingRows[i]!;
    const id = readRequiredRowId(r, 'id', 'Failed to read listings', i);
    const platform = readRequiredRowId(r, 'platform', 'Failed to read listings', i);
    const title = readRequiredTextField(r, 'title', MAX_TEXT_LENGTH, 'Failed to read listings', i);
    const masterId = readRequiredRowId(r, 'cluster_id', 'Failed to read listings', i);
    const variantSource = readOptionalVariantSource(r, 'Failed to read listings', i);
    if (masterIds.has(masterId)) {
      appendArrayElement(listings, {
        id,
        platform,
        title,
        masterId,
        variantSource,
      });
    }
  }

  const mixes = findVariantMixes(listings, masters, keyOf);
  const report = buildVariantMixReport({
    generatedAt,
    mastersChecked: masters.length,
    listingsChecked: listings.length,
    mixes,
  });
  logger.info(
    'audit_variant_mix.done',
    `${mixes.length} of ${masters.length} master(s) hold listings of 2 or more variants`
  );
  return report;
}

/* -------------------------------------------------------------------------- */
/* Env & Supabase Client Resolution                                            */
/* -------------------------------------------------------------------------- */

export interface AuditVariantMixEnvConfig {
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
  if (!Object.prototype.hasOwnProperty.call(parsed, 'role')) {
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
export function resolveAuditVariantMixEnv(
  env: Record<string, string | undefined> = process.env
): AuditVariantMixEnvConfig {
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

export async function createRateSupabaseClientFromEnv(
  env: Record<string, string | undefined> = process.env,
  createClientFn?: SupabaseClientFactory
): Promise<RateSupabaseClient> {
  const { url, key } = resolveAuditVariantMixEnv(env);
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
    const args = parseArgs(rawArgv.slice(2));
    const report = await runVariantMixAudit(
      await createRateSupabaseClientFromEnv(process.env),
      args
    );
    const text =
      args.format === 'json'
        ? JSON.stringify(report, null, 2)
        : args.format === 'moves'
          ? formatVariantMixMoves(report)
          : formatVariantMixMarkdown(report);
    process.stdout.write(`${text}\n`);
  })().catch((err: unknown) => {
    logger.error(
      'audit_variant_mix.fatal',
      `Variant mix audit failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
