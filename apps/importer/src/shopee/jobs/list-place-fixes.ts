/**
 * Lists the published places that need a reviewed fix (DOS/Rate#2534). READ-ONLY: it never writes.
 *
 * - province: `province_code = 'vn'` (unresolved). The proposal is the province the stored
 *   address names (`resolveProvinceCodeFromAddress`), or none when the address names no
 *   province or two (the source must be checked).
 * - name: a name with no Latin letter (Japanese, Chinese, Korean, Thai, Cyrillic or Arabic only;
 *   a name that mixes in a Latin part passes). The proposal is to take the master out of
 *   publication (back to review) until a Vietnamese or English name is set; this job never invents
 *   a name.
 *
 * The PO reviews the list; a fix is applied only after that, never in bulk from this job.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm exec tsx src/shopee/jobs/list-place-fixes.ts
 *
 * Unknown arguments fail.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { createImporterLogger } from '../logger.js';
import { resolveBackfillSupabaseTarget } from '../paging.js';
import {
  hasLatinLetters,
  resolveProvinceCodeFromAddress,
  UNRESOLVED_PLACE_PROVINCE,
} from '../place-province.js';
import { scopeSupabaseToRate, type RateSupabaseClient } from '../types.js';

const logger = createImporterLogger('ListPlaceFixesJob');

export const PAGE_SIZE = 1000;
export const MAX_PAGES = 1000;
export const MAX_TOTAL_ROWS = 500_000;

const MAX_IDENTIFIER_LENGTH = 256;
const MAX_PROVINCE_CODE_LENGTH = 128;
const MAX_NAME_LENGTH = 2048;
const MAX_ADDRESS_LENGTH = 4096;
const MAX_CLI_ARG_LENGTH = 1024;
const MAX_PATH_LENGTH = 4096;
const MAX_SUPABASE_URL_LENGTH = 2048;
const MAX_SUPABASE_KEY_LENGTH = 4096;

const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const OWN_PROP_WRITE_ONLY = Symbol('OWN_PROP_WRITE_ONLY');
const MALFORMED_ENVELOPE = Symbol('MALFORMED_ENVELOPE');

const READ_ALLOWED_HTTP_STATUSES: ReadonlySet<number> = new Set([200, 206]);
const PRINTABLE_ASCII_RE = /^[\x21-\x7E]+$/;
// Reject C0/C1 control characters except tab/LF/CR for free-text name/address fields.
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

type Row = Record<string, unknown>;

export interface PlaceFixInput {
  readonly slug: string;
  readonly name: string;
  readonly provinceCode: string;
  readonly address: string | null;
}

export interface PlaceFixProposal {
  readonly slug: string;
  readonly name: string;
  readonly currentProvince: string;
  /** The province the address names; null when the province is fine or cannot be resolved. */
  readonly proposedProvince: string | null;
  readonly provinceProblem: boolean;
  readonly nameProblem: boolean;
  readonly action: string;
}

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

function readDenseArrayElement(arr: readonly unknown[], index: number, label: string): unknown {
  const present = hasOwnStrict(arr, String(index));
  if (present === OWN_PROP_THREW) {
    throw new Error(`${label} at index ${index} could not be inspected`);
  }
  if (!present) {
    throw new Error(`${label} contains a sparse array hole at index ${index}`);
  }
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(arr, index);
  } catch {
    throw new Error(`${label} at index ${index} could not be read`);
  }
  if (!desc || (('get' in desc || 'set' in desc) && typeof desc.get !== 'function')) {
    throw new Error(`${label} contains a write-only element at index ${index}`);
  }
  try {
    return (arr as Record<number, unknown>)[index];
  } catch {
    throw new Error(`${label} element getter threw at index ${index}`);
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
/* Row Field Readers                                                           */
/* -------------------------------------------------------------------------- */

function readStrictRowProp(row: unknown, key: string, label: string, rowIndex: number): unknown {
  if (!isPlainEnvelope(row)) {
    throw new Error(`${label}: row at index ${rowIndex} is not a plain object`);
  }
  if (isUnsafeObjectKey(key)) {
    throw new Error(`${label}: unsafe property key "${key}"`);
  }
  const value = readOwnPropStrict(row, key);
  if (value === OWN_PROP_WRITE_ONLY) {
    throw new Error(`${label}: row at index ${rowIndex} has write-only property "${key}"`);
  }
  if (value === OWN_PROP_THREW) {
    throw new Error(`${label}: row at index ${rowIndex} getter threw for property "${key}"`);
  }
  return value;
}

function readRequiredRowId(row: unknown, key: string, label: string, rowIndex: number): string {
  const value = readStrictRowProp(row, key, label, rowIndex);
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_IDENTIFIER_LENGTH ||
    /[\s\p{Cc}]/u.test(value) ||
    !isWellFormedUtf16(value)
  ) {
    throw new Error(`${label}: row at index ${rowIndex} has missing or invalid ${key}`);
  }
  return value;
}

function readOptionalProvinceCode(
  row: unknown,
  key: string,
  label: string,
  rowIndex: number
): string {
  const value = readStrictRowProp(row, key, label, rowIndex);
  if (value === undefined || value === null) {
    return '';
  }
  if (
    typeof value !== 'string' ||
    value.length > MAX_PROVINCE_CODE_LENGTH ||
    /\p{Cc}/u.test(value) ||
    !isWellFormedUtf16(value)
  ) {
    throw new Error(`${label}: row at index ${rowIndex} has invalid ${key}`);
  }
  return value;
}

function readOptionalTextField(
  row: unknown,
  key: string,
  maxLength: number,
  label: string,
  rowIndex: number
): string | null {
  const value = readStrictRowProp(row, key, label, rowIndex);
  if (value === undefined || value === null) {
    return null;
  }
  if (
    typeof value !== 'string' ||
    value.length > maxLength ||
    hasDisallowedTextControl(value) ||
    !isWellFormedUtf16(value)
  ) {
    throw new Error(`${label}: row at index ${rowIndex} has invalid ${key}`);
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* Proposal Computation                                                        */
/* -------------------------------------------------------------------------- */

export function proposePlaceFixes(rows: readonly PlaceFixInput[]): PlaceFixProposal[] {
  if (!isPlainArray(rows)) {
    throw new Error('proposePlaceFixes input must be a plain array');
  }
  let len: unknown;
  try {
    len = rows.length;
  } catch {
    throw new Error('proposePlaceFixes input length could not be read');
  }
  if (typeof len !== 'number' || !Number.isInteger(len) || len < 0 || Object.is(len, -0)) {
    throw new Error('proposePlaceFixes input length is invalid');
  }
  if (len > MAX_TOTAL_ROWS) {
    throw new Error(`proposePlaceFixes input exceeds maximum row cap (${MAX_TOTAL_ROWS})`);
  }

  const out: PlaceFixProposal[] = [];
  for (let i = 0; i < len; i += 1) {
    const rawRow = readDenseArrayElement(rows, i, 'proposePlaceFixes input');
    const slug = readRequiredRowId(rawRow, 'slug', 'proposePlaceFixes', i);
    const rawName = readStrictRowProp(rawRow, 'name', 'proposePlaceFixes', i);
    if (
      typeof rawName !== 'string' ||
      rawName.length > MAX_NAME_LENGTH ||
      hasDisallowedTextControl(rawName) ||
      !isWellFormedUtf16(rawName)
    ) {
      throw new Error(`proposePlaceFixes: row at index ${i} has invalid name`);
    }
    const rawProvince = readStrictRowProp(rawRow, 'provinceCode', 'proposePlaceFixes', i);
    if (
      typeof rawProvince !== 'string' ||
      rawProvince.length > MAX_PROVINCE_CODE_LENGTH ||
      /\p{Cc}/u.test(rawProvince) ||
      !isWellFormedUtf16(rawProvince)
    ) {
      throw new Error(`proposePlaceFixes: row at index ${i} has invalid provinceCode`);
    }
    const address = readOptionalTextField(
      rawRow,
      'address',
      MAX_ADDRESS_LENGTH,
      'proposePlaceFixes',
      i
    );

    const provinceProblem = rawProvince.trim() === '' || rawProvince === UNRESOLVED_PLACE_PROVINCE;
    const nameProblem = !hasLatinLetters(rawName);
    if (!provinceProblem && !nameProblem) continue;
    const proposedProvince = provinceProblem ? resolveProvinceCodeFromAddress(address) : null;
    const actions: string[] = [];
    if (provinceProblem) {
      appendArrayElement(
        actions,
        proposedProvince
          ? `set province_code ${proposedProvince}`
          : 'province not in the address: check the source'
      );
    }
    if (nameProblem) {
      appendArrayElement(
        actions,
        'name with no Latin letters: back to review until a vi/en name is set'
      );
    }
    appendArrayElement(out, {
      slug,
      name: rawName,
      currentProvince: rawProvince,
      proposedProvince,
      provinceProblem,
      nameProblem,
      action: actions.join('; '),
    });
  }
  return out.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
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
 * Preserves omitted/`undefined` `status` compatibility alongside HTTP `200`/`206` on clean
 * `{ data: Row[], error: null }` responses while failing closed on non-plain/revoked/own-`__proto__`
 * envelopes, write-only or throwing accessors, invalid or non-read HTTP statuses (`0`, `1xx`,
 * `204`, `205`, `3xx`, `4xx`, `429`, `5xx`, `-0`, non-integer), non-null `error` (including
 * contradictory `2xx + error` and nested `error.status`), and missing/null/non-array/sparse/oversized `data`.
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

/**
 * Reads all pages from an ordered PostgREST query with strict envelope validation,
 * bounded page/row caps, non-empty primary-key checks, duplicate/non-monotonic primary-key
 * rejection across and within pages, and iterative appending.
 */
export async function readAll(
  label: string,
  primaryKey: string,
  page: (from: number, to: number) => unknown,
  options?: ReadAllOptions
): Promise<Row[]> {
  const safeLabel = sanitizeText(label, 160) || 'query';
  if (
    typeof primaryKey !== 'string' ||
    primaryKey.length === 0 ||
    primaryKey.length > MAX_IDENTIFIER_LENGTH ||
    /[\s\p{Cc}]/u.test(primaryKey) ||
    !isWellFormedUtf16(primaryKey) ||
    isUnsafeObjectKey(primaryKey)
  ) {
    throw new Error(`Failed to read ${safeLabel}: invalid primary key column`);
  }
  if (typeof page !== 'function') {
    throw new Error(`Failed to read ${safeLabel}: page callback must be a function`);
  }
  const { pageSize, maxPages, maxTotalRows } = resolveReadAllOptions(options);
  const out: Row[] = [];
  const seenKeys = new Set<string>();
  let prevKey: string | null = null;
  const errPrefix = `Failed to read ${safeLabel}`;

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
      const pk = readRequiredRowId(row, primaryKey, errPrefix, out.length);
      if (seenKeys.has(pk)) {
        throw new Error(`${errPrefix}: duplicate ${primaryKey} ${JSON.stringify(pk)}`);
      }
      if (prevKey !== null && pk < prevKey) {
        throw new Error(
          `${errPrefix}: non-monotonic ${primaryKey} ${JSON.stringify(pk)} after ${JSON.stringify(prevKey)}`
        );
      }
      seenKeys.add(pk);
      prevKey = pk;
      appendArrayElement(out, row);
    }
    if (validated.rows.length < pageSize) return out;
  }
  throw new Error(`${errPrefix}: exceeded max pages (${maxPages})`);
}

/* -------------------------------------------------------------------------- */
/* Database Read & Report                                                      */
/* -------------------------------------------------------------------------- */

interface ValidatedPlaceDetail {
  readonly masterId: string;
  readonly provinceCode: string;
  readonly address: string | null;
}

export async function listPlaceFixesWith(
  supabase: RateSupabaseClient
): Promise<{ scanned: number; proposals: PlaceFixProposal[] }> {
  const masters = await readAll('place masters', 'id', (from, to) => {
    let q = callClientMethod(
      callClientMethod(supabase, 'from', 'master_products'),
      'select',
      'id, slug, name'
    );
    q = callClientMethod(q, 'eq', 'status', 'published');
    q = callClientMethod(q, 'eq', 'entity_type', 'place');
    q = callClientMethod(q, 'order', 'id');
    return callClientMethod(q, 'range', from, to);
  });

  const details = await readAll('place_details', 'master_id', (from, to) => {
    let q = callClientMethod(
      callClientMethod(supabase, 'from', 'place_details'),
      'select',
      'master_id, province_code, address'
    );
    q = callClientMethod(q, 'order', 'master_id');
    return callClientMethod(q, 'range', from, to);
  });

  const detailByMaster = new Map<string, ValidatedPlaceDetail>();
  for (let i = 0; i < details.length; i += 1) {
    const d = details[i]!;
    const masterId = readRequiredRowId(d, 'master_id', 'Failed to read place_details', i);
    if (detailByMaster.has(masterId)) {
      throw new Error(
        `Failed to read place_details: duplicate master_id ${JSON.stringify(masterId)}`
      );
    }
    const provinceCode = readOptionalProvinceCode(
      d,
      'province_code',
      'Failed to read place_details',
      i
    );
    const address = readOptionalTextField(
      d,
      'address',
      MAX_ADDRESS_LENGTH,
      'Failed to read place_details',
      i
    );
    detailByMaster.set(masterId, { masterId, provinceCode, address });
  }

  const inputs: PlaceFixInput[] = [];
  for (let i = 0; i < masters.length; i += 1) {
    const m = masters[i]!;
    const id = readRequiredRowId(m, 'id', 'Failed to read place masters', i);
    const slug = readRequiredRowId(m, 'slug', 'Failed to read place masters', i);
    const name =
      readOptionalTextField(m, 'name', MAX_NAME_LENGTH, 'Failed to read place masters', i) ?? '';
    const d = detailByMaster.get(id);
    appendArrayElement(inputs, {
      slug,
      name,
      provinceCode: d ? d.provinceCode : '',
      address: d ? d.address : null,
    });
  }

  const proposals = proposePlaceFixes(inputs);
  for (let i = 0; i < proposals.length; i += 1) {
    const p = proposals[i]!;
    logger.info(
      'place_fix.proposal',
      `${p.slug} | province ${p.currentProvince || '(none)'} | ${p.action} | name ${JSON.stringify(p.name)}`,
      { slug: p.slug, proposedProvince: p.proposedProvince }
    );
  }
  const resolvable = proposals.filter(p => p.proposedProvince).length;
  logger.info(
    'place_fix.plan',
    `${proposals.length} of ${inputs.length} published place(s) need a fix: ${proposals.filter(p => p.provinceProblem).length} with an unresolved province (${resolvable} resolvable from the address), ${proposals.filter(p => p.nameProblem).length} with a non-Latin name`,
    { total: proposals.length, scanned: inputs.length, resolvable }
  );
  return { scanned: inputs.length, proposals };
}

/* -------------------------------------------------------------------------- */
/* Env & Supabase Client Resolution                                            */
/* -------------------------------------------------------------------------- */

export interface ListPlaceFixesEnvConfig {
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
 * Rejects non-plain/revoked/own-`__proto__` env records, inherited properties, write-only/throwing
 * accessors (without letting fallbacks mask them), non-string values, whitespace, control
 * characters, lone surrogates, non-ASCII/oversized keys, and non-HTTPS/credentialed/SSRF URLs.
 */
export function resolveListPlaceFixesEnv(
  env: Record<string, string | undefined> = process.env
): ListPlaceFixesEnvConfig {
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
  const { url, key } = resolveListPlaceFixesEnv(env);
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

/* -------------------------------------------------------------------------- */
/* CLI Entrypoint Guards                                                       */
/* -------------------------------------------------------------------------- */

export function parseListPlaceFixesArgs(argv: readonly string[]): void {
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
  if (len === 0) return;

  const first = readDenseArrayElement(argv, 0, 'Arguments');
  if (typeof first !== 'string') {
    throw new Error('Argument at index 0 must be a string');
  }
  if (first.length > MAX_CLI_ARG_LENGTH) {
    throw new Error(`Argument at index 0 exceeds maximum length (${MAX_CLI_ARG_LENGTH})`);
  }
  if (/\p{Cc}/u.test(first)) {
    throw new Error('Argument at index 0 contains control characters');
  }
  if (!isWellFormedUtf16(first)) {
    throw new Error('Argument at index 0 contains a lone surrogate');
  }
  throw new Error(`Unknown argument ${JSON.stringify(first)}`);
}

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
export function isDirectCliExecution(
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

if (isDirectCliExecution()) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: '../../.env', quiet: true });
  void (async () => {
    const rawArgv = typeof process !== 'undefined' && safeIsArray(process.argv) ? process.argv : [];
    parseListPlaceFixesArgs(rawArgv.slice(2));
    await listPlaceFixesWith(await createRateSupabaseClientFromEnv(process.env));
  })().catch((err: unknown) => {
    logger.error(
      'place_fix.fatal',
      `Place fix list failed: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  });
}
