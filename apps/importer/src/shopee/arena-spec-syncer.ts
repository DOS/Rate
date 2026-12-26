/**
 * ArenaSpecSyncer (Phase 5.9 - Enterprise Upstream Specification & Release Syncer)
 *
 * Synchronizes new device announcements and 10-Field-Group technical specifications
 * directly from GSMArena (`gsmarena.com`) `[data-spec="..."]` DOM attributes and
 * PhoneArena (`phonearena.com`) split-camera specification tables into the
 * standardized `ProductSpecifications` + `KeySpecs` schema (`@repo/shared-data`).
 */

import {
  ProductSpecificationsSchema,
  KeySpecsSchema,
  type ProductSpecifications,
  type KeySpecs,
} from '@repo/shared-data';
import { isItemKey, splitModelKey } from '@repo/shared-data';
import { mergeProductSpecifications } from './ai-spec-enricher.js';
import type { ItemModelMode } from './item-model-flag.js';
import {
  auditedSpecGroups,
  mergeKeySpecs,
  withoutVariantKeySpecs,
  withoutVariantSpecs,
} from './jobs/backfill-specs.js';
import { FLAGSHIP_DEVICES_TO_SEED } from './flagship-seed-data.js';
import { specPageMatchesItem, withoutRetractedSpecs } from './spec-retraction.js';
import { fetchAllPages, MAX_FETCH_ALL_PAGES_CEILING } from './paging.js';
import type { RateSupabaseClient } from './types.js';

const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_CATALOG_ARRAY_ITEMS = 2_000_000;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const PRIVATE_OR_IP_HOST_RE =
  /^(?:localhost|.*\.localhost|.*\.local|.*\.internal|(?:\d{1,3}\.){3}\d{1,3}|\[.*\])$/i;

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
  'tojson',
  ...Object.getOwnPropertyNames(Object.prototype).map(key => key.toLowerCase()),
]);

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

const FORBIDDEN_HTML_SPEC_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tojson',
]);

function isForbiddenHtmlSpecKey(key: string): boolean {
  return FORBIDDEN_HTML_SPEC_KEYS.has(key.toLowerCase());
}

function hasLoneSurrogate(value: string): boolean {
  LONE_SURROGATE_RE.lastIndex = 0;
  return LONE_SURROGATE_RE.test(value);
}

function stripLoneSurrogates(value: string): string {
  return value.replace(LONE_SURROGATE_RE, '');
}

function clipUtf16Safe(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function maxOfNumbers(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let best = values[0]!;
  for (let i = 1; i < values.length; i += 1) {
    const v = values[i]!;
    if (v > best) best = v;
  }
  return normalizeZero(best);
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

function readOwnPropStrict(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.hasOwn(obj, key) ? (obj as Record<string, unknown>)[key] : undefined;
  } catch {
    return OWN_PROP_THREW;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  const value = readOwnPropStrict(obj, key);
  return value === OWN_PROP_THREW ? undefined : value;
}

function readOwnString(obj: unknown, key: string): string | null {
  const value = ownProp(obj, key);
  return typeof value === 'string' ? value : null;
}

function normalizeNonEmptyId(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 512) return null;
  const trimmed = value.trim();
  if (!trimmed || /\p{Cc}/u.test(value) || hasLoneSurrogate(value) || isUnsafeObjectKey(trimmed)) {
    return null;
  }
  return trimmed;
}

function readOwnNonEmptyId(obj: unknown, key: string): string | null {
  return normalizeNonEmptyId(ownProp(obj, key));
}

function ownSafeKeys(obj: unknown): string[] {
  if (!isPlainRecord(obj)) return [];
  try {
    return Object.keys(obj).filter(key => !isUnsafeObjectKey(key) && !hasLoneSurrogate(key));
  } catch {
    return [];
  }
}

function definePlainProp(obj: Record<string, unknown>, key: string, value: unknown): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.configurable = true;
  desc.enumerable = true;
  desc.writable = true;
  Object.defineProperty(obj, key, desc);
}

function appendArrayElement<T>(arr: T[], value: T): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.configurable = true;
  desc.enumerable = true;
  desc.writable = true;
  Object.defineProperty(arr, arr.length, desc);
}

function denseArrayElements<T = unknown>(
  value: unknown,
  maxItems = MAX_DENSE_ARRAY_ITEMS,
  failOnExceed = false
): T[] {
  if (!safeIsArray(value)) {
    return [];
  }
  let rawLength = 0;
  try {
    rawLength = value.length;
  } catch {
    return [];
  }
  const safeMax =
    typeof maxItems === 'number' && Number.isInteger(maxItems) && maxItems >= 0
      ? Math.min(maxItems, MAX_CATALOG_ARRAY_ITEMS)
      : MAX_DENSE_ARRAY_ITEMS;
  if (failOnExceed && typeof rawLength === 'number' && rawLength > safeMax) {
    throw new Error(`Catalog array exceeds maximum length ${safeMax}`);
  }
  if (typeof rawLength !== 'number' || !Number.isInteger(rawLength) || rawLength <= 0) {
    return [];
  }
  const limit = Math.min(rawLength, safeMax);
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return [];
  }
  const out: T[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, limit)) continue;
    if (out.length >= safeMax) break;
    try {
      if (Object.hasOwn(value, key)) {
        appendArrayElement(out, value[Number(key)] as T);
      }
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return out;
}

function sanitizePlainRows<T>(rows: unknown): T[] {
  return denseArrayElements(rows, MAX_CATALOG_ARRAY_ITEMS, true).filter(
    isPlainRecord
  ) as unknown as T[];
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
      if (Object.hasOwn(cur, methodName)) {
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
  if (!fn) {
    throw new Error(`Supabase client method "${methodName}" is not available`);
  }
  return fn(...args);
}

function safeInstanceOfPromise(value: unknown): value is Promise<unknown> {
  try {
    return value instanceof Promise;
  } catch {
    return false;
  }
}

async function awaitQueryResult(value: unknown): Promise<unknown> {
  if (safeInstanceOfPromise(value)) {
    return await value;
  }
  const thenFn = resolveObjectMethod<
    (onFulfilled: (v: unknown) => void, onRejected: (err: unknown) => void) => unknown
  >(value, 'then');
  if (!thenFn) {
    if (typeof value === 'object' && value !== null) {
      try {
        Object.getPrototypeOf(value);
      } catch {
        return null;
      }
    }
    return value;
  }
  return await new Promise<unknown>((resolve, reject) => {
    thenFn(v => {
      if (typeof v === 'object' && v !== null) {
        try {
          Object.getPrototypeOf(v);
        } catch {
          resolve(null);
          return;
        }
      }
      resolve(v);
    }, reject);
  });
}

function readSupabaseErrorMessage(rawError: unknown): string | null {
  if (rawError === undefined || rawError === null || rawError === false) return null;
  if (rawError === OWN_PROP_THREW) return 'unknown error';
  if (typeof rawError === 'string') {
    const cleaned = clipUtf16Safe(
      stripLoneSurrogates(clipUtf16Safe(rawError, 2000))
        .replace(/\p{Cc}+/gu, ' ')
        .trim(),
      500
    );
    return cleaned || 'unknown error';
  }
  if (typeof rawError !== 'object' || safeIsArray(rawError)) {
    return 'unknown error';
  }
  const msg = readOwnPropStrict(rawError, 'message');
  if (typeof msg === 'string') {
    const cleaned = clipUtf16Safe(
      stripLoneSurrogates(clipUtf16Safe(msg, 2000))
        .replace(/\p{Cc}+/gu, ' ')
        .trim(),
      500
    );
    return cleaned || 'unknown error';
  }
  return 'unknown error';
}

function validateSupabaseStatus(raw: object): string | null {
  const rawStatus = readOwnPropStrict(raw, 'status');
  if (rawStatus === undefined) {
    return null;
  }
  if (rawStatus === OWN_PROP_THREW) {
    return 'PostgREST response status getter threw';
  }
  if (
    typeof rawStatus !== 'number' ||
    !Number.isFinite(rawStatus) ||
    !Number.isInteger(rawStatus)
  ) {
    const statusDesc =
      typeof rawStatus === 'number'
        ? String(rawStatus)
        : rawStatus === null
          ? 'null'
          : typeof rawStatus;
    return `PostgREST returned invalid HTTP status (${statusDesc})`;
  }
  const status = Object.is(rawStatus, -0) ? 0 : rawStatus;
  if (status === 0 || status === 204 || status < 200 || status >= 300) {
    return `PostgREST returned HTTP status ${status}`;
  }
  return null;
}

function readSupabaseResponse(raw: unknown): {
  data: unknown;
  errorMessage: string | null;
} {
  if (typeof raw !== 'object' || raw === null || safeIsArray(raw)) {
    return {
      data: null,
      errorMessage: 'PostgREST returned a malformed response envelope',
    };
  }
  try {
    Object.getPrototypeOf(raw);
  } catch {
    return {
      data: null,
      errorMessage: 'PostgREST returned a malformed response envelope',
    };
  }
  const rawError = readOwnPropStrict(raw, 'error');
  if (rawError === OWN_PROP_THREW) {
    return {
      data: null,
      errorMessage: 'PostgREST response error getter threw',
    };
  }
  const errorMessage = readSupabaseErrorMessage(rawError);
  if (errorMessage !== null) {
    return { data: null, errorMessage };
  }
  const statusError = validateSupabaseStatus(raw);
  if (statusError !== null) {
    return { data: null, errorMessage: statusError };
  }
  const rawData = readOwnPropStrict(raw, 'data');
  if (rawData === OWN_PROP_THREW) {
    return {
      data: null,
      errorMessage: 'PostgREST response data getter threw',
    };
  }
  return {
    data: rawData,
    errorMessage: null,
  };
}

function copyOwnPlainTree(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>()
): unknown {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return undefined;
  seen.add(value);
  try {
    if (safeIsArray(value)) {
      return denseArrayElements(value, MAX_DENSE_ARRAY_ITEMS).map(item =>
        copyOwnPlainTree(item, depth + 1, seen)
      );
    }
    if (!isPlainRecord(value)) return undefined;
    const out: Record<string, unknown> = {};
    for (const key of ownSafeKeys(value)) {
      const prop = readOwnPropStrict(value, key);
      if (prop === OWN_PROP_THREW || prop === undefined) {
        continue;
      }
      const copied = copyOwnPlainTree(prop, depth + 1, seen);
      if (copied !== undefined) {
        definePlainProp(out, key, copied);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function toNullProtoTree(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (safeIsArray(value)) {
    return denseArrayElements(value, MAX_DENSE_ARRAY_ITEMS).map(item =>
      toNullProtoTree(item, depth + 1)
    );
  }
  if (!isPlainRecord(value)) return undefined;
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of ownSafeKeys(value)) {
    const prop = readOwnPropStrict(value, key);
    if (prop === OWN_PROP_THREW || prop === undefined) continue;
    const converted = toNullProtoTree(prop, depth + 1);
    if (converted !== undefined) {
      out[key] = converted;
    }
  }
  return out;
}

function defineHiddenToJson(target: object): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = undefined;
  desc.configurable = true;
  desc.writable = true;
  desc.enumerable = false;
  Object.defineProperty(target, 'toJSON', desc);
}

function toJsonSafeValue(value: unknown, depth = 0): unknown {
  if (depth > 16) return null;
  if (value === null || value === undefined) return value;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : null;
  }
  if (typeof value === 'string') {
    return hasLoneSurrogate(value) ? stripLoneSurrogates(value) : value;
  }
  if (typeof value !== 'object') {
    return value;
  }
  if (safeIsArray(value)) {
    const items = denseArrayElements(value, MAX_CATALOG_ARRAY_ITEMS, true);
    const out: unknown[] = [];
    for (let i = 0; i < items.length; i += 1) {
      appendArrayElement(out, toJsonSafeValue(items[i], depth + 1));
    }
    defineHiddenToJson(out);
    return out;
  }
  if (!isPlainRecord(value)) {
    return null;
  }
  const out: Record<string, unknown> = {};
  defineHiddenToJson(out);
  for (const key of ownSafeKeys(value)) {
    const prop = readOwnPropStrict(value, key);
    if (prop === OWN_PROP_THREW || prop === undefined) continue;
    definePlainProp(out, key, toJsonSafeValue(prop, depth + 1));
  }
  return out;
}

function isSafeSpecPath(path: unknown): path is string {
  if (typeof path !== 'string' || !path || /\p{Cc}/u.test(path)) return false;
  const parts = path.split('.');
  return parts.length <= 4 && !parts.some(p => isUnsafeObjectKey(p));
}

function filterMergedSpecsToSourceKeys(
  merged: unknown,
  base: Record<string, unknown>,
  incoming: Record<string, unknown>,
  depth = 0
): Record<string, unknown> {
  if (depth > 4 || !isPlainRecord(merged)) return {};
  const allowedKeys = new Set<string>([...ownSafeKeys(base), ...ownSafeKeys(incoming)]);
  const out: Record<string, unknown> = {};
  for (const key of ownSafeKeys(merged)) {
    if (!allowedKeys.has(key)) continue;
    const val = readOwnPropStrict(merged, key);
    if (val === OWN_PROP_THREW || val === undefined) continue;
    if (isPlainRecord(val)) {
      const baseChild = ownProp(base, key);
      const incomingChild = ownProp(incoming, key);
      definePlainProp(
        out,
        key,
        filterMergedSpecsToSourceKeys(
          val,
          isPlainRecord(baseChild) ? baseChild : {},
          isPlainRecord(incomingChild) ? incomingChild : {},
          depth + 1
        )
      );
    } else {
      definePlainProp(out, key, val);
    }
  }
  return out;
}

export interface ArenaSyncedDeviceSpec {
  source: 'gsmarena' | 'phonearena' | 'hybrid';
  gsmarenaUrl?: string;
  phonearenaUrl?: string;
  brand: string;
  model: string;
  modelName: string;
  announced?: string;
  status?: string;
  ramGb: number | null;
  storageGb: number | null;
  screenSizeInch: number | null;
  batteryMah: number | null;
  /** null when the page states no network technology (DOS/Rate#1196). */
  has5g: boolean | null;
  /**
   * The storage sizes the page lists, each with its RAM when the page pairs exactly one
   * RAM with it (`256GB 12GB RAM, 512GB 16GB RAM`). Variant overrides (DOS/Rate#1213).
   */
  memoryVariants?: ArenaMemoryVariant[];
  specifications: ProductSpecifications;
  keySpecs: KeySpecs;
}

export interface ArenaMemoryVariant {
  storageGb: number;
  ramGb: number | null;
}

const ARENA_STORAGE_REGEX = /(?<!\d)(\d+(?:\.\d+)?)\s*(GB|TB)(?!\s*RAM)/gi;

function isAsciiDigitCode(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isAsciiSpaceCode(code: number): boolean {
  return code === 0x20 || (code >= 0x09 && code <= 0x0d) || code === 0xa0;
}

/**
 * Reads an unsigned decimal (`\d+(?:\.\d+)?`) ending at `end` (exclusive),
 * or returns null when `end` is not preceded by a valid decimal.
 */
function readDecimalBackwards(
  text: string,
  end: number,
  minStart: number
): { start: number; value: number } | null {
  let i = end;
  while (i > minStart && isAsciiDigitCode(text.charCodeAt(i - 1))) i--;
  if (i === end) return null;
  if (i > minStart + 1 && text.charCodeAt(i - 1) === 0x2e /* . */) {
    const dotPos = i - 1;
    let j = dotPos;
    while (j > minStart && isAsciiDigitCode(text.charCodeAt(j - 1))) j--;
    if (j < dotPos) {
      i = j;
    }
  }
  const value = Number(text.slice(i, end));
  return Number.isFinite(value) ? { start: i, value } : null;
}

/**
 * Linear-time replacement for `/\d+(?:\.\d+)?(?:\s*GB)?(?:\s*\/\s*\d+(?:\.\d+)?(?:\s*GB)?)*\s*GB\s*RAM/gi`.
 * Anchors on each `GB RAM` suffix and scans backwards once per segment without backtracking.
 */
function extractAndStripRamGroups(segment: string): { rams: number[]; storageText: string } {
  const rams: number[] = [];
  const spans: Array<{ start: number; end: number }> = [];
  const suffixRe = /gb\s*ram/gi;
  let minStart = 0;
  let match: RegExpExecArray | null;
  while ((match = suffixRe.exec(segment)) !== null) {
    const matchEnd = match.index + match[0].length;
    let pos = match.index;
    while (pos > minStart && isAsciiSpaceCode(segment.charCodeAt(pos - 1))) pos--;
    // Handle optional `GB` immediately before `GB RAM` (matches original `(?:\s*GB)?\s*GB\s*RAM`).
    let firstNum = readDecimalBackwards(segment, pos, minStart);
    if (!firstNum && pos - minStart >= 2 && segment.slice(pos - 2, pos).toLowerCase() === 'gb') {
      let beforeGb = pos - 2;
      while (beforeGb > minStart && isAsciiSpaceCode(segment.charCodeAt(beforeGb - 1))) beforeGb--;
      firstNum = readDecimalBackwards(segment, beforeGb, minStart);
    }
    if (!firstNum) {
      minStart = matchEnd;
      continue;
    }
    let groupStart = firstNum.start;
    const groupNums = [firstNum.value];
    while (true) {
      let cur = groupStart;
      while (cur > minStart && isAsciiSpaceCode(segment.charCodeAt(cur - 1))) cur--;
      if (cur <= minStart || segment.charCodeAt(cur - 1) !== 0x2f /* / */) break;
      cur--;
      while (cur > minStart && isAsciiSpaceCode(segment.charCodeAt(cur - 1))) cur--;
      if (cur - minStart >= 2 && segment.slice(cur - 2, cur).toLowerCase() === 'gb') {
        let beforeGb = cur - 2;
        while (beforeGb > minStart && isAsciiSpaceCode(segment.charCodeAt(beforeGb - 1))) {
          beforeGb--;
        }
        const numBeforeGb = readDecimalBackwards(segment, beforeGb, minStart);
        if (numBeforeGb) {
          groupStart = numBeforeGb.start;
          appendArrayElement(groupNums, numBeforeGb.value);
          continue;
        }
      }
      const numBeforeSlash = readDecimalBackwards(segment, cur, minStart);
      if (!numBeforeSlash) break;
      groupStart = numBeforeSlash.start;
      appendArrayElement(groupNums, numBeforeSlash.value);
    }
    for (let k = groupNums.length - 1; k >= 0; k--) {
      appendArrayElement(rams, groupNums[k]!);
    }
    appendArrayElement(spans, { start: groupStart, end: matchEnd });
    minStart = matchEnd;
  }
  if (spans.length === 0) return { rams, storageText: segment };
  let storageText = '';
  let cursor = 0;
  for (const span of spans) {
    storageText += segment.slice(cursor, span.start) + ' ';
    cursor = span.end;
  }
  storageText += segment.slice(cursor);
  return { rams, storageText };
}

/**
 * Splits a memory line (`128GB 8GB RAM, 256GB 8GB RAM, 256GB 12GB RAM`) into storage
 * sizes in ascending order. A size whose entries name more than one RAM, or none, gets
 * `ramGb: null`: the RAM of that variant is not known from the page.
 */
export function parseArenaMemoryVariants(memRaw: string): ArenaMemoryVariant[] {
  if (typeof memRaw !== 'string' || !memRaw.trim()) return [];
  const safeMemRaw = clipUtf16Safe(stripLoneSurrogates(clipUtf16Safe(memRaw, 4000)), 2000);
  const ramsByStorage = new Map<number, Set<number | null>>();
  for (const segment of safeMemRaw.split(/[,;\n]/)) {
    // Every RAM figure of the segment; its numbers are never read as storage.
    const { rams: extractedRams, storageText } = extractAndStripRamGroups(segment);
    const rams = new Set<number>(extractedRams);
    const ramValues = [...rams];
    const ram =
      ramValues.length === 1 && Number.isInteger(ramValues[0]) && ramValues[0]! >= 1
        ? ramValues[0]! <= 2048
          ? ramValues[0]!
          : null
        : null;
    for (const m of storageText.matchAll(ARENA_STORAGE_REGEX)) {
      const val = m[2]?.toUpperCase() === 'TB' ? Number(m[1]) * 1024 : Number(m[1]);
      if (!Number.isInteger(val) || val < 1 || val > 65536) continue;
      const set = ramsByStorage.get(val) ?? new Set<number | null>();
      set.add(ram);
      ramsByStorage.set(val, set);
    }
  }
  return [...ramsByStorage.entries()]
    .sort(([a], [b]) => a - b)
    .map(([storageGb, rams]) => {
      const only = rams.size === 1 ? [...rams][0] : null;
      return { storageGb, ramGb: only ?? null };
    });
}

const NAMED_ARENA_ENTITIES: Readonly<Record<string, string>> = {
  '&nbsp;': ' ',
  '&amp;': '&',
  '&quot;': '"',
  '&apos;': "'",
  '&#039;': "'",
  '&#39;': "'",
  '&lt;': '<',
  '&gt;': '>',
  '&ndash;': '-',
  '&mdash;': '-',
  '&times;': 'x',
  '&deg;': '°',
  '&micro;': 'µ',
};

function decodeArenaHtmlEntities(raw: string): string {
  return raw
    .replace(
      /&(?:nbsp|amp|quot|apos|#0?39|lt|gt|ndash|mdash|times|deg|micro);/gi,
      m => NAMED_ARENA_ENTITIES[m.toLowerCase()] ?? m
    )
    .replace(/&#(x[0-9a-fA-F]{1,6}|\d{1,7});/g, (full, code: string) => {
      const cp =
        code.startsWith('x') || code.startsWith('X')
          ? Number.parseInt(code.slice(1), 16)
          : Number.parseInt(code, 10);
      if (!Number.isFinite(cp) || cp < 0x20 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        return full;
      }
      return String.fromCodePoint(cp);
    });
}

/**
 * The biometric sensors a GSMArena "Sensors" row lists ("Fingerprint (under display,
 * ultrasonic)", "Face ID"), as the page words them, or undefined (DOS/Rate#1761).
 */
export function biometricsFromSensors(sensors: string | undefined): string | undefined {
  if (typeof sensors !== 'string' || !sensors) return undefined;
  // Split on commas outside parentheses: "Fingerprint (under display, ultrasonic)" is one.
  // One pass over the characters, no regex: a split regex with nested quantifiers backtracks
  // polynomially on a run of "(" (CodeQL js/polynomial-redos).
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  const text = clipUtf16Safe(stripLoneSurrogates(clipUtf16Safe(sensors, 4000)), 2000);
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      appendArrayElement(parts, text.slice(start, i));
      start = i + 1;
    }
  }
  appendArrayElement(parts, text.slice(start));
  const found = parts
    .map(part => part.trim())
    .filter(part => /fingerprint|face\s*id|iris|face\s*unlock|3d\s*face/i.test(part));
  return found.length > 0 ? found.join(', ') : undefined;
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toBoundedNumber(
  raw: number | null | undefined,
  min: number,
  max: number,
  integer = false
): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  const val = integer ? Math.round(raw) : raw;
  if (val < min || val > max) return undefined;
  return normalizeZero(val);
}

export const MAX_ARENA_HTML_LENGTH = 2_000_000;
export const MAX_ARENA_CATALOG_ITEMS = 500;

function normalizeArenaUrl(
  rawUrl: string | undefined,
  hostPattern: RegExp,
  baseOrigin?: string
): string | undefined {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (
    !trimmed ||
    trimmed.length > 2048 ||
    /\p{Cc}/u.test(trimmed) ||
    /\s/.test(trimmed) ||
    hasLoneSurrogate(trimmed)
  ) {
    return undefined;
  }
  try {
    const parsed = baseOrigin ? new URL(trimmed, baseOrigin) : new URL(trimmed);
    const hostname = parsed.hostname.toLowerCase();
    if (
      parsed.protocol !== 'https:' ||
      Boolean(parsed.username || parsed.password) ||
      (parsed.port !== '' && parsed.port !== '443') ||
      !hostname ||
      hostname.startsWith('.') ||
      hostname.endsWith('.') ||
      hostname.includes('..') ||
      PRIVATE_OR_IP_HOST_RE.test(hostname) ||
      !hostPattern.test(hostname)
    ) {
      return undefined;
    }
    return parsed.href;
  } catch {
    return undefined;
  }
}

function stripHtmlTags(raw: string): string {
  return stripLoneSurrogates(
    decodeArenaHtmlEntities(raw.replace(/<br\s*\/?>/gi, '\n').replace(/<[^<>]+>/g, ' '))
  )
    .replace(/(?:(?!\n)\p{Cc})+/gu, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/**
 * Extracts all `[data-spec="key"]` values from a GSMArena specification page HTML.
 */
export function extractGsmArenaDataSpecs(html: string): Record<string, string> {
  if (typeof html !== 'string' || !html) return {};
  const safeHtml =
    html.length > MAX_ARENA_HTML_LENGTH ? clipUtf16Safe(html, MAX_ARENA_HTML_LENGTH) : html;
  const specs: Record<string, string> = {};
  // Scan opening tags, then search for the matching close from there. A single
  // regex with `[^>]*\bdata-spec=` and a lazy body backtracks polynomially on
  // hostile pages (CodeQL js/polynomial-redos).
  const openTag = /<([a-z0-9]+)\b([^<>]*)>/gi;
  // Index every close tag once (offsets into the original string, so case
  // folding cannot shift them). Openings are visited left to right, so a
  // per-tag cursor finds the first close after each opening in amortized
  // constant time and the whole scan stays linear.
  const closesByTag = new Map<string, { at: number; end: number }[]>();
  for (const close of safeHtml.matchAll(/<\/([a-z0-9]+)>/gi)) {
    const tag = close[1].toLowerCase();
    const list = closesByTag.get(tag) ?? [];
    const at = close.index ?? 0;
    appendArrayElement(list, { at, end: at + close[0].length });
    closesByTag.set(tag, list);
  }
  const cursors = new Map<string, number>();
  let specCount = 0;
  let match: RegExpExecArray | null;
  while (specCount < 500 && (match = openTag.exec(safeHtml)) !== null) {
    const keyMatch = /\bdata-spec=["']([^"']+)["']/i.exec(match[2] || '');
    if (!keyMatch) continue;
    const tag = match[1].toLowerCase();
    const list = closesByTag.get(tag);
    if (!list) continue;
    let cursor = cursors.get(tag) ?? 0;
    while (cursor < list.length && list[cursor].at < openTag.lastIndex) cursor++;
    cursors.set(tag, cursor);
    const close = list[cursor];
    if (!close) continue;
    const key = clipUtf16Safe(
      stripLoneSurrogates(keyMatch[1] ?? '')
        .replace(/\p{Cc}+/gu, '')
        .trim(),
      120
    );
    const val = clipUtf16Safe(stripHtmlTags(safeHtml.slice(openTag.lastIndex, close.at)), 4000);
    if (
      key &&
      val &&
      /[a-z0-9]/i.test(key) &&
      !isForbiddenHtmlSpecKey(key) &&
      !Object.hasOwn(specs, key)
    ) {
      definePlainProp(specs, key, val);
      specCount += 1;
    }
    openTag.lastIndex = close.end;
  }
  return specs;
}

/**
 * Splits a multi-line GSMArena `cam1modules` block into PhoneArena's clean
 * `main_camera`, `second_camera`, `third_camera`, `fourth_camera` fields.
 */
export function splitCameraModulesToPhoneArenaFormat(rawModules: string): {
  main_camera?: string;
  second_camera?: string;
  third_camera?: string;
  fourth_camera?: string;
} {
  if (typeof rawModules !== 'string' || !rawModules) {
    return {};
  }
  const bounded = clipUtf16Safe(rawModules, 16_000);
  const lines = bounded
    .split(/\r?\n|;\s*(?=\d+\s*MP)/i)
    .map(l =>
      clipUtf16Safe(
        stripLoneSurrogates(l)
          .replace(/\p{Cc}+/gu, ' ')
          .replace(/\s+/g, ' ')
          .trim(),
        500
      )
    )
    .filter(l => l.length > 0);

  return {
    main_camera: lines.length > 0 ? lines[0] : undefined,
    second_camera: lines.length > 1 ? lines[1] : undefined,
    third_camera: lines.length > 2 ? lines[2] : undefined,
    fourth_camera: lines.length > 3 ? lines[3] : undefined,
  };
}

/**
 * Parses a GSMArena specification HTML document (and optional PhoneArena table HTML)
 * into validated 10-Field-Group `ProductSpecifications` and `KeySpecs`.
 */
export function parseGsmArenaHtmlToSpecs(
  html: string,
  meta?: { gsmarenaUrl?: string; phonearenaUrl?: string; phonearenaHtml?: string }
): ArenaSyncedDeviceSpec {
  const safeMeta = isPlainRecord(meta) ? meta : undefined;
  const rawPhonearenaHtml = safeMeta ? ownProp(safeMeta, 'phonearenaHtml') : undefined;
  const phonearenaHtml =
    typeof rawPhonearenaHtml === 'string' && rawPhonearenaHtml ? rawPhonearenaHtml : '';
  const d = extractGsmArenaDataSpecs(html);
  const pa = phonearenaHtml ? extractPhoneArenaTableSpecs(phonearenaHtml) : {};
  const dProp = (key: string): string | undefined => readOwnString(d, key) ?? undefined;
  const paProp = (key: string): string | undefined => readOwnString(pa, key) ?? undefined;

  const rawModelName = stripLoneSurrogates(
    dProp('modelname') || paProp('device name') || 'Unknown Device'
  )
    .replace(/\s+/g, ' ')
    .trim();
  const modelName = clipUtf16Safe(rawModelName || 'Unknown Device', 200).trim();
  const brand = clipUtf16Safe(modelName.split(/\s+/)[0] || 'Generic', 80);
  const model = clipUtf16Safe(
    modelName.replace(new RegExp(`^${escapeRegExp(brand)}\\s+`, 'i'), '').trim() || modelName,
    160
  ).trim();

  // Display parsing
  const sizeMatch = (dProp('displaysize') || paProp('screen size') || '').match(
    /(?<!\d)(\d+(?:\.\d+)?)\s*(?:inches|inch|in\b|")/i
  );
  const screenSizeInch = toBoundedNumber(sizeMatch ? Number(sizeMatch[1]) : null, 0.5, 120) ?? null;
  const refreshMatch = (dProp('displaytype') || paProp('refresh rate') || '').match(
    /(?<!\d)(\d+)\s*Hz/i
  );
  const refreshRateHz = toBoundedNumber(
    refreshMatch ? Number(refreshMatch[1]) : null,
    1,
    1000,
    true
  );
  const ppiMatch = (dProp('displayresolution') || paProp('pixel density') || '').match(
    /(?<!\d)(\d+)\s*ppi/i
  );
  const ppi = toBoundedNumber(ppiMatch ? Number(ppiMatch[1]) : null, 10, 2000, true);

  // Hardware & memory parsing (`256GB 12GB RAM, 512GB 16GB RAM`)
  const memRaw = clipUtf16Safe(
    dProp('internalmemory') || `${paProp('internal storage') || ''} ${paProp('ram') || ''}`.trim(),
    4000
  );
  const ramMatches = Array.from(memRaw.matchAll(/(?<!\d)(\d+(?:\.\d+)?)\s*GB\s*RAM/gi))
    .map(m => {
      const val = Number(m[1]);
      return Number.isInteger(val) ? toBoundedNumber(val, 1, 2048, true) : undefined;
    })
    .filter((v): v is number => v !== undefined);
  const storageMatches = Array.from(memRaw.matchAll(ARENA_STORAGE_REGEX))
    .map(m => {
      const val = m[2]?.toUpperCase() === 'TB' ? Number(m[1]) * 1024 : Number(m[1]);
      return Number.isInteger(val) ? toBoundedNumber(val, 1, 65536, true) : undefined;
    })
    .filter((v): v is number => v !== undefined);

  const ramGb = maxOfNumbers(ramMatches);
  const storageGb = maxOfNumbers(storageMatches);

  // Camera parsing (PhoneArena split format + PhoneArena table overrides)
  const camSplitRaw = splitCameraModulesToPhoneArenaFormat(dProp('cam1modules') || '');
  const camSplit = {
    main_camera: paProp('main camera') || camSplitRaw.main_camera,
    second_camera:
      paProp('second camera') || paProp('ultra-wide camera') || camSplitRaw.second_camera,
    third_camera: paProp('third camera') || paProp('telephoto camera') || camSplitRaw.third_camera,
    fourth_camera:
      paProp('fourth camera') || paProp('periscope camera') || camSplitRaw.fourth_camera,
  };

  // Battery parsing
  const batRaw = dProp('batdescription1') || paProp('capacity') || '';
  const batMatch = batRaw.match(/(\d{2,6})\s*mAh/i);
  const batteryMah =
    toBoundedNumber(batMatch ? Number(batMatch[1]) : null, 10, 200000, true) ?? null;
  const chargingRaw = dProp('batcharging') || paProp('charging') || batRaw;
  const fastChargeMatch =
    chargingRaw.match(/(?<!\d)(\d+(?:\.\d+)?)\s*W\s*wired/i) ||
    chargingRaw.match(/(?<!\d)(\d+(?:\.\d+)?)\s*W\b/i);
  const fastChargingW = toBoundedNumber(
    fastChargeMatch ? Number(fastChargeMatch[1]) : null,
    1,
    1000
  );

  // Weight parsing
  const weightMatch = (dProp('weight') || paProp('weight') || '').match(
    /(?<!\d)(\d+(?:\.\d+)?)\s*g\b/i
  );
  const weightG = toBoundedNumber(weightMatch ? Number(weightMatch[1]) : null, 1, 25000);

  // Resistance parsing
  const resistanceMatch = (dProp('bodyother') || paProp('water resistance') || '').match(
    /IP\d{2}[A-Z]?[^.;\n]*/i
  );

  // 5G check: a page with no network fields says nothing about 5G (DOS/Rate#1196).
  const netTech = `${dProp('nettech') || ''} ${dProp('speed') || ''} ${dProp('5g') || ''} ${dProp('net5g') || ''}`;
  const has5g: boolean | null = netTech.trim() ? /5G|NR|SA\/NSA/i.test(netTech) : null;

  // 3.5mm headphone jack check
  const jackRaw = dProp('jack') || dProp('3.5mm jack') || paProp('headphones') || '';
  // A page that omits the jack says nothing about it (DOS/Rate#1754).
  const has35mmJack = jackRaw ? /^yes\b|3\.5\s*mm\s*jack/i.test(jackRaw.trim()) : undefined;

  const colorsRaw = dProp('colors') || paProp('colors') || '';
  const parsedColors = colorsRaw
    ? Array.from(
        new Set(
          colorsRaw
            .split(',')
            .map(c => clipUtf16Safe(stripLoneSurrogates(c).trim(), 80))
            .filter(Boolean)
        )
      ).slice(0, 50)
    : [];
  const nfcRaw = dProp('nfc') || paProp('nfc') || '';
  const capSpec = (val: string | undefined): string | undefined => {
    if (!val) return undefined;
    const trimmed = clipUtf16Safe(stripLoneSurrogates(val).trim(), 500);
    return trimmed || undefined;
  };
  const capKeySpec = (val: string | undefined): string | undefined => {
    if (!val) return undefined;
    const trimmed = clipUtf16Safe(stripLoneSurrogates(val).trim(), 200);
    return trimmed || undefined;
  };

  const displayType = dProp('displaytype');
  const memorySlot = dProp('memoryslot');
  const memoryOther = dProp('memoryother');
  const cam2Modules = dProp('cam2modules');
  const announcedRaw = dProp('announced');
  const statusRaw = dProp('status');

  const rawSpecs: ProductSpecifications = {
    display: {
      size_inch: screenSizeInch ?? undefined,
      type: capSpec(displayType || paProp('display type')),
      resolution: capSpec(dProp('displayresolution') || paProp('resolution')),
      refresh_rate_hz: refreshRateHz,
      ppi,
      protection: capSpec(dProp('displayprotection')),
      features: capSpec(dProp('displayother') || displayType),
    },
    hardware: {
      chipset: capSpec(dProp('chipset') || paProp('system chip')),
      cpu: capSpec(dProp('cpu') || paProp('processor')),
      gpu: capSpec(dProp('gpu') || paProp('gpu')),
      ram_gb: ramGb ?? undefined,
      storage_gb: storageGb ?? undefined,
      // A page that omits the card slot says nothing about it (DOS/Rate#1761).
      storage_expansion: capSpec(
        memorySlot ? (memoryOther ? `${memorySlot} (${memoryOther})` : memorySlot) : undefined
      ),
      os: capSpec(dProp('os') || paProp('os')),
    },
    camera: {
      main_camera: capSpec(camSplit.main_camera),
      second_camera: capSpec(camSplit.second_camera),
      third_camera: capSpec(camSplit.third_camera),
      fourth_camera: capSpec(camSplit.fourth_camera),
      video_recording: capSpec(dProp('cam1video') || paProp('video recording')),
      front_camera: capSpec(
        cam2Modules ? cam2Modules.replace(/\r?\n/g, ' | ') : paProp('front camera')
      ),
      flash: capSpec(dProp('cam1features')),
    },
    battery: {
      capacity_mah: batteryMah ?? undefined,
      type: capSpec(batRaw),
      charging: capSpec(chargingRaw ? chargingRaw.replace(/\r?\n/g, ', ') : undefined),
      fast_charging_w: fastChargingW,
      reverse_charging: /reverse\s+wireless/i.test(chargingRaw) ? true : undefined,
    },
    design: {
      dimensions: capSpec(dProp('dimensions') || paProp('dimensions')),
      weight_g: weightG,
      materials: capSpec(dProp('build') || dProp('bodyother')),
      resistance: capSpec(resistanceMatch ? resistanceMatch[0].trim() : undefined),
      // Only what the page states: no "ultrasonic" or "Face ID" guess (DOS/Rate#1761).
      biometrics: capSpec(paProp('biometrics') || biometricsFromSensors(dProp('sensors'))),
      colors: parsedColors.length > 0 ? parsedColors : undefined,
    },
    // An unknown 5G invents no cellular defaults: only what the page states.
    cellular:
      has5g === null
        ? {
            bands_5g: capSpec(dProp('net5g')),
            sim_type: capSpec(dProp('sim')),
            data_speed: capSpec(dProp('speed')),
            technology: capSpec(dProp('nettech')),
          }
        : // Only what the page states: no 5G band, SIM or speed default (DOS/Rate#1761).
          {
            has_5g: has5g,
            bands_5g: capSpec(dProp('net5g')),
            sim_type: capSpec(dProp('sim')),
            data_speed: capSpec(dProp('speed')),
            technology: capSpec(dProp('nettech')),
          },
    connectivity: {
      bluetooth: capSpec(dProp('bluetooth') || paProp('bluetooth')),
      wlan: capSpec(dProp('wlan') || paProp('wi-fi')),
      usb: capSpec(dProp('usb') || paProp('usb')),
      nfc: nfcRaw ? /yes|true|nfc/i.test(nfcRaw) && !/^no\b/i.test(nfcRaw.trim()) : undefined,
      location: capSpec(dProp('gps')),
      sensors: capSpec(dProp('sensors')),
    },
    // A field the page omits stays empty: no generic flash, NFC, jack, loudspeaker, audio or
    // certification text that no source states (DOS/Rate#1754).
    multimedia: {
      loudspeaker: capSpec(dProp('loudspeaker')),
      headphone_jack_35mm: has35mmJack,
      audio_features: capSpec(dProp('soundother')),
    },
    availability: {
      announced: capSpec(announcedRaw),
      status: capSpec(statusRaw),
      prices_msrp: capSpec(dProp('price')),
    },
    regulatory: {
      sar_head: capSpec(dProp('sar-us')),
      sar_body: capSpec(dProp('sar-eu')),
    },
  };

  const validatedSpecs = ProductSpecificationsSchema.parse(toNullProtoTree(rawSpecs));
  const rawKeySpecs = {
    screen: capKeySpec(
      screenSizeInch
        ? `${screenSizeInch}" ${displayType?.split(',')[0] || 'LTPO OLED'} ${refreshRateHz ? `${refreshRateHz}Hz` : ''}`
        : displayType
    ),
    chip: capKeySpec(dProp('chipset') || paProp('system chip')),
    ram: ramGb ? `${ramGb}GB` : undefined,
    storage: storageGb
      ? storageGb >= 1024 && storageGb % 512 === 0
        ? `${storageGb / 1024}TB`
        : `${storageGb}GB`
      : undefined,
    camera: capKeySpec(
      camSplit.main_camera
        ? [camSplit.main_camera, camSplit.second_camera, camSplit.third_camera]
            .filter(Boolean)
            .map(c => c?.split(',')[0]?.trim())
            .join(' + ')
        : undefined
    ),
    battery: capKeySpec(
      batteryMah ? `${batteryMah}mAh${fastChargingW ? ` ${fastChargingW}W` : ''}` : batRaw
    ),
  };
  const keySpecs = KeySpecsSchema.parse(toNullProtoTree(rawKeySpecs));

  const rawGsmarenaUrl = safeMeta ? ownProp(safeMeta, 'gsmarenaUrl') : undefined;
  const rawPhonearenaUrl = safeMeta ? ownProp(safeMeta, 'phonearenaUrl') : undefined;
  const gsmarenaUrl = normalizeArenaUrl(
    typeof rawGsmarenaUrl === 'string' ? rawGsmarenaUrl : undefined,
    /(?:^|\.)gsmarena\.com$/i
  );
  const phonearenaUrl = normalizeArenaUrl(
    typeof rawPhonearenaUrl === 'string' ? rawPhonearenaUrl : undefined,
    /(?:^|\.)phonearena\.com$/i
  );

  return {
    source: phonearenaUrl || phonearenaHtml ? 'hybrid' : 'gsmarena',
    gsmarenaUrl,
    phonearenaUrl,
    brand,
    model,
    modelName,
    announced: capSpec(announcedRaw?.replace(/\s+/g, ' ')),
    status: capSpec(statusRaw?.replace(/\s+/g, ' ')),
    ramGb,
    storageGb,
    screenSizeInch,
    batteryMah,
    has5g,
    // GSMArena's memory line only: PhoneArena's RAM field carries no "RAM" word.
    memoryVariants: parseArenaMemoryVariants(dProp('internalmemory') || ''),
    specifications: validatedSpecs,
    keySpecs,
  };
}

/**
 * Parses a PhoneArena specification table HTML (`<tr><th>Field</th><td>Value</td></tr>`)
 * and merges/overrides split camera & hardware fields.
 */
export function extractPhoneArenaTableSpecs(html: string): Record<string, string> {
  if (typeof html !== 'string' || !html) return {};
  const safeHtml =
    html.length > MAX_ARENA_HTML_LENGTH ? clipUtf16Safe(html, MAX_ARENA_HTML_LENGTH) : html;
  const out: Record<string, string> = {};
  // Cell bodies cannot contain another tr/th/td tag, so each attempt stops at
  // the next cell instead of rescanning the rest of the page (polynomial-redos).
  const rowRegex =
    /<tr[^<>]*>\s*<(?:th|td)[^<>]*>((?:(?!<\/?t[rhd]\b)[\s\S])*)<\/(?:th|td)>\s*<td[^<>]*>((?:(?!<\/?t[rhd]\b)[\s\S])*)<\/td>\s*<\/tr>/gi;
  let rowCount = 0;
  let match: RegExpExecArray | null;
  while (rowCount < 500 && (match = rowRegex.exec(safeHtml)) !== null) {
    const label = clipUtf16Safe(
      stripHtmlTags(match[1] || '')
        .replace(/\s+/g, ' ')
        .replace(/:$/, '')
        .trim()
        .toLowerCase(),
      120
    );
    const val = clipUtf16Safe(stripHtmlTags(match[2] || ''), 4000);
    if (label && val && !isForbiddenHtmlSpecKey(label) && !Object.hasOwn(out, label)) {
      definePlainProp(out, label, val);
      rowCount += 1;
    }
  }
  return out;
}

/**
 * Parses a GSMArena brand catalog HTML page (`<div class="makers"><ul><li><a href="...">`)
 * to discover newly announced devices.
 */
export interface DiscoveredArenaCatalogItem {
  source: 'gsmarena' | 'phonearena';
  name: string;
  url: string;
  imageUrl?: string;
}

export function parseGsmArenaBrandCatalogHtml(
  html: string,
  brandHint?: string
): DiscoveredArenaCatalogItem[] {
  if (typeof html !== 'string' || !html) return [];
  const safeHtml =
    html.length > MAX_ARENA_HTML_LENGTH ? clipUtf16Safe(html, MAX_ARENA_HTML_LENGTH) : html;
  const results: DiscoveredArenaCatalogItem[] = [];
  const trimmedBrand =
    typeof brandHint === 'string'
      ? clipUtf16Safe(
          stripLoneSurrogates(clipUtf16Safe(brandHint, 256))
            .replace(/\p{Cc}+/gu, ' ')
            .replace(/\s+/g, ' ')
            .trim(),
          80
        )
      : '';
  const brandPrefixRe = trimmedBrand
    ? new RegExp(`^${escapeRegExp(trimmedBrand)}(?:\\s|$)`, 'i')
    : null;
  // The link body cannot contain another <a> or <li>, so a page of unclosed
  // items cannot make each attempt rescan to the end (polynomial-redos).
  const itemRegex =
    /<li[^<>]*>\s*<a\s+href=["']([^"'<>]+\.php)["'][^<>]*>((?:(?!<\/?(?:a|li)\b)[\s\S])*)<\/a>\s*<\/li>/gi;
  let match: RegExpExecArray | null;
  while (results.length < MAX_ARENA_CATALOG_ITEMS && (match = itemRegex.exec(safeHtml)) !== null) {
    const href = match[1]?.trim() || '';
    const inner = match[2] || '';
    const nameMatch = inner.match(/<span[^<>]*>((?:(?!<\/?span\b)[\s\S])*)<\/span>/i);
    const rawName = clipUtf16Safe(
      stripHtmlTags(nameMatch ? nameMatch[1] || '' : inner)
        .replace(/\s+/g, ' ')
        .trim(),
      200
    );
    if (!rawName || !href) continue;
    const url = normalizeArenaUrl(
      decodeArenaHtmlEntities(href),
      /(?:^|\.)gsmarena\.com$/i,
      'https://www.gsmarena.com/'
    );
    if (!url) continue;
    const fullName = clipUtf16Safe(
      brandPrefixRe && !brandPrefixRe.test(rawName) ? `${trimmedBrand} ${rawName}` : rawName,
      200
    ).trim();
    const rawImgSrc = [...inner.matchAll(/<img\b([^<>]*)>/gi)]
      // `(?:^|\s)` so `data-src` lazy-load placeholders are not taken for src.
      .map(img => /(?:^|\s)src=["']([^"']+)["']/i.exec(img[1] || '')?.[1])
      .find(Boolean);
    const imgSrc = normalizeArenaUrl(
      rawImgSrc ? decodeArenaHtmlEntities(rawImgSrc) : undefined,
      /(?:^|\.)gsmarena\.com$/i,
      'https://www.gsmarena.com/'
    );
    appendArrayElement(results, {
      source: 'gsmarena',
      name: fullName,
      url,
      imageUrl: imgSrc,
    });
  }
  return results;
}

/**
 * Parses a PhoneArena device finder HTML block to discover newly announced devices.
 */
export function parsePhoneArenaCatalogHtml(html: string): DiscoveredArenaCatalogItem[] {
  if (typeof html !== 'string' || !html) return [];
  const safeHtml =
    html.length > MAX_ARENA_HTML_LENGTH ? clipUtf16Safe(html, MAX_ARENA_HTML_LENGTH) : html;
  const results: DiscoveredArenaCatalogItem[] = [];
  // Match the whole <a> first (attributes cannot span tags, the body cannot
  // contain another <a>), then read href from the attributes. One regex with
  // `[^>]+href=` backtracks polynomially on repeated attributes.
  const linkRegex = /<a\s([^<>]*)>((?:(?!<\/?a\b)[\s\S])*)<\/a>/gi;
  const hrefRegex =
    /(?:^|\s)href=["'](https?:\/\/www\.phonearena\.com\/phones\/[^"'#?]+|\/phones\/[^"'#?]+)["']/i;
  const seen = new Set<string>();
  let match: RegExpExecArray | null;
  while (results.length < MAX_ARENA_CATALOG_ITEMS && (match = linkRegex.exec(safeHtml)) !== null) {
    const rawHref = hrefRegex.exec(match[1] || '')?.[1]?.trim() || '';
    const text = clipUtf16Safe(
      stripHtmlTags(match[2] || '')
        .replace(/\s+/g, ' ')
        .trim(),
      200
    );
    if (!rawHref || !text || text.length < 4) continue;
    if (/compare|benchmarks|size-compare|reviews/i.test(rawHref)) continue;
    const url = normalizeArenaUrl(
      decodeArenaHtmlEntities(rawHref),
      /(?:^|\.)phonearena\.com$/i,
      'https://www.phonearena.com/'
    );
    if (!url || !new URL(url).pathname.toLowerCase().startsWith('/phones/')) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    appendArrayElement(results, {
      source: 'phonearena',
      name: text,
      url,
    });
  }
  return results;
}

const CANONICAL_10_SPEC_GROUPS = [
  'display',
  'hardware',
  'camera',
  'battery',
  'design',
  'cellular',
  'connectivity',
  'multimedia',
  'availability',
  'regulatory',
] as const;

function isPopulatedSpecFieldValue(
  v: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>()
): boolean {
  if (v === null || v === undefined || depth > 8) return false;
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v === 'string') {
    return (
      stripLoneSurrogates(v)
        .replace(/\p{Cc}+/gu, '')
        .trim().length > 0
    );
  }
  if (typeof v === 'boolean') return true;
  if (typeof v === 'object') {
    if (seen.has(v)) return false;
    seen.add(v);
    try {
      if (safeIsArray(v)) {
        return denseArrayElements(v, 100).some(item =>
          isPopulatedSpecFieldValue(item, depth + 1, seen)
        );
      }
      if (!isPlainRecord(v)) return false;
      for (const key of ownSafeKeys(v).slice(0, 100)) {
        const item = readOwnPropStrict(v, key);
        if (item !== OWN_PROP_THREW && isPopulatedSpecFieldValue(item, depth + 1, seen)) {
          return true;
        }
      }
      return false;
    } finally {
      seen.delete(v);
    }
  }
  return false;
}

function isPopulatedSpecGroup(
  specs: Record<string, unknown> | null | undefined,
  groupKey: string
): boolean {
  if (!isPlainRecord(specs)) return false;
  const group = ownProp(specs, groupKey);
  if (!isPlainRecord(group)) return false;
  for (const key of ownSafeKeys(group)) {
    const val = readOwnPropStrict(group, key);
    if (val !== OWN_PROP_THREW && isPopulatedSpecFieldValue(val, 0)) {
      return true;
    }
  }
  return false;
}

export function countPopulatedFieldGroups(
  specs: Record<string, unknown> | null | undefined
): number {
  if (!isPlainRecord(specs)) return 0;
  let count = 0;
  for (const key of CANONICAL_10_SPEC_GROUPS) {
    if (isPopulatedSpecGroup(specs, key)) {
      count += 1;
    }
  }
  return count;
}

export function hasMissingExpectedSpecGroups(
  specs: Record<string, unknown> | null | undefined
): boolean {
  if (!isPlainRecord(specs)) return true;
  const categorySlug = ownProp(specs, 'category_slug');
  const expectedGroups = auditedSpecGroups(categorySlug);
  return expectedGroups.some(group => !isPopulatedSpecGroup(specs, group));
}

export interface ArenaCatalogAuditReport {
  totalArena2026Flagships: number;
  presentInDatabase: number;
  missingFromDatabase: Array<{
    category_slug: string;
    model_key: string;
    slug: string;
    name: string;
    gsmarenaUrl: string;
    phonearenaUrl: string;
  }>;
  incompleteSpecMasters: Array<{
    id: string;
    name: string;
    model_key: string;
    populatedGroups: number;
  }>;
  /**
   * RATE_ITEM_MODEL on only: Items missing any of their category's expected specification
   * field groups. Variants inherit their Item's specs, so these are the rows a spec sync
   * should fill (DOS/Rate#1213, DOS/Rate#2108).
   */
  incompleteSpecItems?: Array<{
    id: string;
    name: string;
    item_key: string;
    populatedGroups: number;
  }>;
}

export interface ArenaAuditItemRow {
  id: string;
  name: string;
  slug?: string | null;
  item_key: string;
  specifications?: Record<string, unknown> | null;
}

export interface ArenaAuditMasterRow {
  id: string;
  name: string;
  slug?: string | null;
  model_key: string;
  specifications?: Record<string, unknown> | null;
}

export class ArenaSpecSyncer {
  public constructor() {}

  /**
   * Audits `rate.master_products` against the canonical 2026 Multi-Category Arena
   * Registry and flags any master products missing any expected specification field groups
   * for their category (`auditedSpecGroups`). Reads the whole table in pages (one response
   * stops at max-rows) and throws on a read error rather than reporting every flagship as missing.
   */
  public async auditCatalogAgainstArenaRegistry(
    supabase: {
      from: (table: string) => {
        select: (columns: string) => {
          order: (
            column: string,
            options: { ascending: boolean }
          ) => {
            range: (
              from: number,
              to: number
            ) => PromiseLike<{
              data: ArenaAuditMasterRow[] | null;
              error: { message: string } | null;
              status?: number;
            }>;
          };
        };
      };
    },
    pageSize?: number,
    options: { itemModel?: ItemModelMode } = {}
  ): Promise<ArenaCatalogAuditReport> {
    void options;
    const readPagedTable = async <TRow>(
      label: string,
      table: string,
      columns: string
    ): Promise<TRow[]> => {
      let seenRawRows = 0;
      const rawRows = await fetchAllPages<TRow>(
        label,
        async (from, to) => {
          const tableBuilder = callClientMethod(supabase, 'from', table);
          const selected = callClientMethod(tableBuilder, 'select', columns);
          const ordered = callClientMethod(selected, 'order', 'id', { ascending: true });
          const ranged = callClientMethod(ordered, 'range', from, to);
          const pageRes = await awaitQueryResult(ranged);
          const { data: rawData, errorMessage } = readSupabaseResponse(pageRes);
          if (errorMessage !== null) {
            return { data: null, error: { message: errorMessage } };
          }
          if (!safeIsArray(rawData)) {
            const dataDesc = rawData === null ? 'null' : typeof rawData;
            return {
              data: null,
              error: { message: `PostgREST returned non-array data (${dataDesc})` },
            };
          }
          let rawLength = 0;
          try {
            rawLength = rawData.length;
          } catch {
            rawLength = 0;
          }
          if (typeof rawLength === 'number' && Number.isInteger(rawLength) && rawLength > 0) {
            if (
              rawLength > MAX_CATALOG_ARRAY_ITEMS ||
              seenRawRows + rawLength > MAX_CATALOG_ARRAY_ITEMS
            ) {
              throw new Error(`Catalog array exceeds maximum length ${MAX_CATALOG_ARRAY_ITEMS}`);
            }
            seenRawRows += rawLength;
          }
          return {
            data: denseArrayElements<TRow>(rawData, MAX_CATALOG_ARRAY_ITEMS, true),
            error: null,
          };
        },
        pageSize,
        MAX_FETCH_ALL_PAGES_CEILING
      );
      return sanitizePlainRows<TRow>(rawRows);
    };

    const rows = await readPagedTable<ArenaAuditMasterRow>(
      'Arena catalog audit: failed to read master_products',
      'master_products',
      'id, name, slug, model_key, specifications'
    );

    const existingKeys = new Set<string>();
    const existingSlugs = new Set<string>();
    const incompleteSpecMasters: ArenaCatalogAuditReport['incompleteSpecMasters'] = [];

    const sanitizeAuditToken = (raw: unknown, maxLen: number): string => {
      const str =
        typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0
          ? String(raw)
          : typeof raw === 'string'
            ? raw
            : '';
      if (!str || str.length > 512 || hasLoneSurrogate(str)) return '';
      const trimmed = str.replace(/\p{Cc}+/gu, '').trim();
      if (
        !trimmed ||
        trimmed.length > maxLen ||
        /\s/.test(trimmed) ||
        !/[a-zA-Z0-9]/.test(trimmed) ||
        isUnsafeObjectKey(trimmed) ||
        /^(?:0+|null|undefined|nan|none|n\/a|unknown|infinity|-infinity|true|false)$/i.test(trimmed)
      ) {
        return '';
      }
      return trimmed;
    };

    for (const r of rows) {
      if (!isPlainRecord(r)) continue;
      const safeModelKey = sanitizeAuditToken(ownProp(r, 'model_key'), 200);
      if (safeModelKey) {
        existingKeys.add(safeModelKey.toLowerCase());
      }
      const safeSlug = sanitizeAuditToken(ownProp(r, 'slug'), 200);
      if (safeSlug) {
        existingSlugs.add(safeSlug.toLowerCase());
      }
      const rawSpecs = ownProp(r, 'specifications') as Record<string, unknown> | null | undefined;
      const populatedGroups = countPopulatedFieldGroups(rawSpecs);
      if (hasMissingExpectedSpecGroups(rawSpecs)) {
        const rawName = readOwnString(r, 'name');
        appendArrayElement(incompleteSpecMasters, {
          id: sanitizeAuditToken(ownProp(r, 'id'), 128),
          name:
            rawName !== null
              ? clipUtf16Safe(
                  stripLoneSurrogates(clipUtf16Safe(rawName, 1000))
                    .replace(/\p{Cc}+/gu, '')
                    .trim(),
                  300
                )
              : '',
          model_key: safeModelKey,
          populatedGroups,
        });
      }
    }

    // With the Item model on, a flagship is present when its Item is: another size of
    // the same Item is not a missing release (design doc 4.1, DOS/Rate#1213).
    const existingItemKeys = new Set<string>();
    const incompleteSpecItems: ArenaCatalogAuditReport['incompleteSpecItems'] = [];
    {
      for (const key of existingKeys) {
        const itemKey = splitModelKey(key)?.itemKey;
        if (itemKey) existingItemKeys.add(itemKey);
      }
      const items = await readPagedTable<ArenaAuditItemRow>(
        'Arena catalog audit: failed to read items',
        'items',
        'id, name, slug, item_key, specifications'
      );
      for (const item of items) {
        if (!isPlainRecord(item)) continue;
        const rawItemKey = ownProp(item, 'item_key');
        const safeItemKey = sanitizeAuditToken(rawItemKey, 200).toLowerCase();
        const reportedItemKey =
          safeItemKey ||
          (typeof rawItemKey === 'string' &&
          !hasLoneSurrogate(rawItemKey) &&
          !isUnsafeObjectKey(rawItemKey.trim())
            ? clipUtf16Safe(
                stripLoneSurrogates(clipUtf16Safe(rawItemKey, 512))
                  .replace(/\p{Cc}+/gu, '')
                  .trim(),
                200
              )
            : '');
        if (safeItemKey && isItemKey(safeItemKey)) existingItemKeys.add(safeItemKey);
        const rawSpecs = ownProp(item, 'specifications') as
          Record<string, unknown> | null | undefined;
        const populatedGroups = countPopulatedFieldGroups(rawSpecs);
        if (hasMissingExpectedSpecGroups(rawSpecs)) {
          const rawName = readOwnString(item, 'name');
          appendArrayElement(incompleteSpecItems, {
            id: sanitizeAuditToken(ownProp(item, 'id'), 128),
            name:
              rawName !== null
                ? clipUtf16Safe(
                    stripLoneSurrogates(clipUtf16Safe(rawName, 1000))
                      .replace(/\p{Cc}+/gu, '')
                      .trim(),
                    300
                  )
                : '',
            item_key: reportedItemKey,
            populatedGroups,
          });
        }
      }
    }

    const missingFromDatabase = UPSTREAM_2026_ARENA_REFERENCE_URLS.filter(ref => {
      if (existingKeys.has(ref.model_key.toLowerCase())) return false;
      if (existingSlugs.has(ref.slug.toLowerCase())) return false;
      const itemKey = splitModelKey(ref.model_key.toLowerCase())?.itemKey;
      return !(itemKey && existingItemKeys.has(itemKey));
    });

    return {
      totalArena2026Flagships: UPSTREAM_2026_ARENA_REFERENCE_URLS.length,
      presentInDatabase: UPSTREAM_2026_ARENA_REFERENCE_URLS.length - missingFromDatabase.length,
      missingFromDatabase,
      incompleteSpecMasters,
      ...(incompleteSpecItems ? { incompleteSpecItems } : {}),
    };
  }
}

export interface ArenaItemSyncResult {
  /** `skipped`: flag off or no usable key; `item_missing`: no `rate.items` row. */
  status: 'skipped' | 'item_missing' | 'synced' | 'model_mismatch';
  apply: boolean;
  itemKey: string | null;
  /** The Item was (apply) or would be (dry-run) updated. */
  itemUpdated: boolean;
  /** Variants that were (apply) or would be (dry-run) updated. */
  variantsUpdated: number;
  /** Rows another writer changed between the read and the write: left as they are. */
  conflicts: number;
}

/**
 * Compare-and-swap on `updated_at`: the update applies only to the row as it was read
 * (and, for a variant, still not archived). Returns false when nothing matched.
 */
async function updateIfUnchanged(
  supabase: RateSupabaseClient,
  table: 'items' | 'master_products',
  id: string,
  readUpdatedAt: unknown,
  payload: Record<string, unknown>
): Promise<boolean> {
  const rawPayload: Record<string, unknown> = {};
  if (isPlainRecord(payload)) {
    for (const key of ownSafeKeys(payload)) {
      const val = readOwnPropStrict(payload, key);
      if (val !== OWN_PROP_THREW && val !== undefined) {
        definePlainProp(rawPayload, key, val);
      }
    }
  }
  definePlainProp(rawPayload, 'updated_at', new Date().toISOString());
  const safePayload = toJsonSafeValue(rawPayload) as Record<string, unknown>;

  const tableBuilder = callClientMethod(supabase, 'from', table);
  let query = callClientMethod(tableBuilder, 'update', safePayload);
  query = callClientMethod(query, 'eq', 'id', id);
  const safeUpdatedAt =
    typeof readUpdatedAt === 'string' &&
    readUpdatedAt.length > 0 &&
    readUpdatedAt.length <= 128 &&
    !/\p{Cc}/u.test(readUpdatedAt) &&
    !hasLoneSurrogate(readUpdatedAt)
      ? readUpdatedAt
      : null;
  query = safeUpdatedAt
    ? callClientMethod(query, 'eq', 'updated_at', safeUpdatedAt)
    : callClientMethod(query, 'is', 'updated_at', null);
  if (table === 'master_products') {
    query = callClientMethod(query, 'neq', 'status', 'archived');
  }
  const selectOp = callClientMethod(query, 'select', 'id');
  const res = await awaitQueryResult(selectOp);
  const { data, errorMessage } = readSupabaseResponse(res);
  if (errorMessage !== null) throw new Error(`Failed to update ${table} ${id}: ${errorMessage}`);
  if (!safeIsArray(data)) {
    const dataDesc = data === null ? 'null' : typeof data;
    throw new Error(
      `Failed to update ${table} ${id}: PostgREST returned non-array data (${dataDesc})`
    );
  }
  const rows = sanitizePlainRows(data);
  return rows.length > 0;
}

/** `12GB` or `8GB LPDDR5X` → its leading size; anything else → null. */
const gbOfLabel = (raw: unknown): number | null => {
  const m = typeof raw === 'string' ? /^\s*(\d+)\s*GB\b/i.exec(raw) : null;
  return m ? toPositiveInt(Number(m[1]), 2048) : null;
};

const toPositiveInt = (raw: unknown, max: number): number | null => {
  let n = Number.NaN;
  if (typeof raw === 'number') {
    n = raw;
  } else if (
    typeof raw === 'string' &&
    raw.length <= 32 &&
    !/\p{Cc}/u.test(raw) &&
    !hasLoneSurrogate(raw)
  ) {
    const trimmed = raw.trim();
    if (trimmed && !/^[+-]?0[xbo]/i.test(trimmed)) {
      n = Number(trimmed);
    }
  }
  return Number.isInteger(n) && n > 0 && n <= max ? normalizeZero(n) : null;
};

/** `256gb` → 256, `1tb` → 1024; null for `unknown`, `standard` and suffixed keys. */
function storageGbOfVariantKey(variantKey: unknown): number | null {
  if (typeof variantKey !== 'string') return null;
  const m = /^(\d+)(gb|tb)$/.exec(variantKey.trim().toLowerCase());
  if (!m) return null;
  return toPositiveInt(m[2] === 'tb' ? Number(m[1]) * 1024 : Number(m[1]), 65536);
}

const formatStorage = (gb: number): string =>
  gb >= 1024 && gb % 512 === 0 ? `${gb / 1024}TB` : `${gb}GB`;

/**
 * Writes an Arena spec to the Item model (design doc 4.1 and 5.3, DOS/Rate#1213):
 * - the Item (`rate.items` by `item_key`) gets the specs and key specs without storage
 *   or RAM, merged over what it has;
 * - each sized variant of the Item gets only its own overrides, and only where they are
 *   still empty: `storage_gb` from its `variant_key`, `ram_gb` when the page pairs one
 *   RAM with that size, and the matching `key_specs.storage`/`key_specs.ram`.
 * A stored RAM (number or label) wins over Arena's. Each write is a compare-and-swap on
 * `updated_at`, so a row another writer changed (or archived) after the read is left
 * alone and counted in `conflicts`.
 * `key` is an `item_key` or a `model_key`. Items are never created (the M1 sync trigger
 * and the M2 backfill own that). Dry-run unless `apply`; Item Model is always active.
 */
export async function syncArenaSpecsToItem(
  supabase: RateSupabaseClient,
  spec: ArenaSyncedDeviceSpec,
  options: { key: string; apply?: boolean; itemModel?: ItemModelMode }
): Promise<ArenaItemSyncResult> {
  const safeOptions = isPlainRecord(options) ? options : {};
  const apply = ownProp(safeOptions, 'apply') === true;
  const result: ArenaItemSyncResult = {
    status: 'skipped',
    apply,
    itemKey: null,
    itemUpdated: false,
    variantsUpdated: 0,
    conflicts: 0,
  };
  if (!isPlainRecord(spec)) return result;
  const rawOptionKey = ownProp(safeOptions, 'key');
  const rawKey =
    typeof rawOptionKey === 'string' &&
    rawOptionKey.length <= 512 &&
    !/\p{Cc}/u.test(rawOptionKey) &&
    !hasLoneSurrogate(rawOptionKey)
      ? rawOptionKey.trim().toLowerCase()
      : '';
  const itemKey = isItemKey(rawKey) ? rawKey : (splitModelKey(rawKey)?.itemKey ?? null);
  if (!itemKey) return result;
  result.itemKey = itemKey;
  // A page for another device (a wrong or reused URL) is never synced onto the Item
  // (DOS/Rate#1459).
  const specModelName = readOwnString(spec, 'modelName');
  if (!specPageMatchesItem(specModelName, itemKey)) {
    result.status = 'model_mismatch';
    return result;
  }
  // What a replaced, unsourced seed wrote stays retracted (DOS/Rate#1459).
  const retractedSet = new Set<string>();
  const retractedByVariantKey = new Map<string, Set<string>>();
  for (const seed of FLAGSHIP_DEVICES_TO_SEED) {
    if (!isPlainRecord(seed)) continue;
    const mk = readOwnString(seed, 'model_key');
    const parsedMk = mk ? splitModelKey(mk) : null;
    if (!parsedMk || parsedMk.itemKey !== itemKey) continue;
    const rawRetract = ownProp(seed, 'retract_spec_fields');
    let variantSet = retractedByVariantKey.get(parsedMk.variantKey);
    for (const path of denseArrayElements<string>(rawRetract, MAX_DENSE_ARRAY_ITEMS)) {
      if (isSafeSpecPath(path)) {
        retractedSet.add(path);
        if (!variantSet) {
          variantSet = new Set<string>();
          retractedByVariantKey.set(parsedMk.variantKey, variantSet);
        }
        variantSet.add(path);
      }
    }
  }
  const retracted = retractedSet.size > 0 ? [...retractedSet] : undefined;

  const itemsTable = callClientMethod(supabase, 'from', 'items');
  const itemsSelected = callClientMethod(
    itemsTable,
    'select',
    'id, specifications, key_specs, updated_at'
  );
  const itemsEq = callClientMethod(itemsSelected, 'eq', 'item_key', itemKey);
  const itemsMaybe = callClientMethod(itemsEq, 'maybeSingle');
  const itemRes = await awaitQueryResult(itemsMaybe);
  const { data: item, errorMessage: itemErr } = readSupabaseResponse(itemRes);
  if (itemErr !== null) throw new Error(`Failed to look up Item ${itemKey}: ${itemErr}`);
  if (item === null) {
    result.status = 'item_missing';
    return result;
  }
  if (item === undefined) {
    throw new Error(
      `Failed to look up Item ${itemKey}: PostgREST returned a malformed response envelope`
    );
  }
  if (!isPlainRecord(item)) {
    const valueDesc = safeIsArray(item) ? 'array' : typeof item;
    throw new Error(
      `Failed to look up Item ${itemKey}: PostgREST returned a malformed response envelope (non-plain item data: ${valueDesc})`
    );
  }
  const rawItemId = readOwnPropStrict(item, 'id');
  if (rawItemId === OWN_PROP_THREW) {
    throw new Error(
      `Failed to look up Item ${itemKey}: PostgREST returned a malformed response envelope (item.id getter threw)`
    );
  }
  const itemId = normalizeNonEmptyId(rawItemId);
  if (!itemId) {
    throw new Error(
      `Failed to look up Item ${itemKey}: PostgREST returned a malformed response envelope (missing valid item id)`
    );
  }
  const itemRow = item;
  result.status = 'synced';

  const rawItemSpecs = ownProp(itemRow, 'specifications');
  const cleanItemSpecs = isPlainRecord(rawItemSpecs)
    ? ((copyOwnPlainTree(rawItemSpecs) as Record<string, unknown>) ?? {})
    : {};
  const rawSpecSpecs = ownProp(spec, 'specifications');
  const cleanSpecSpecs = isPlainRecord(rawSpecSpecs)
    ? ((copyOwnPlainTree(rawSpecSpecs) as Record<string, unknown>) ?? {})
    : {};
  const mergedSpecs = filterMergedSpecsToSourceKeys(
    mergeProductSpecifications(cleanItemSpecs, cleanSpecSpecs),
    cleanItemSpecs,
    cleanSpecSpecs
  );

  const rawItemKeySpecs = ownProp(itemRow, 'key_specs');
  const cleanItemKeySpecs = isPlainRecord(rawItemKeySpecs)
    ? ((copyOwnPlainTree(rawItemKeySpecs) as Record<string, unknown>) ?? {})
    : {};
  const rawSpecKeySpecs = ownProp(spec, 'keySpecs');
  const cleanSpecKeySpecs = isPlainRecord(rawSpecKeySpecs)
    ? ((copyOwnPlainTree(rawSpecKeySpecs) as Record<string, unknown>) ?? {})
    : {};

  const itemPayload = {
    specifications: withoutRetractedSpecs(
      withoutVariantSpecs(mergedSpecs),
      retracted,
      'specifications'
    ),
    key_specs: withoutRetractedSpecs(
      withoutVariantKeySpecs(mergeKeySpecs(cleanItemKeySpecs, cleanSpecKeySpecs)),
      retracted,
      'key_specs'
    ),
  };
  if (
    !apply ||
    (await updateIfUnchanged(
      supabase,
      'items',
      itemId,
      ownProp(itemRow, 'updated_at'),
      itemPayload
    ))
  ) {
    result.itemUpdated = true;
  } else {
    result.conflicts++;
  }

  const mpTable = callClientMethod(supabase, 'from', 'master_products');
  const mpSelected = callClientMethod(
    mpTable,
    'select',
    'id, variant_key, status, storage_gb, ram_gb, key_specs, updated_at'
  );
  const mpEq = callClientMethod(mpSelected, 'eq', 'item_id', itemId);
  const mpRes = await awaitQueryResult(mpEq);
  const { data: rawVariants, errorMessage: varErr } = readSupabaseResponse(mpRes);
  if (varErr !== null) throw new Error(`Failed to read the variants of ${itemKey}: ${varErr}`);
  if (!safeIsArray(rawVariants)) {
    const dataDesc = rawVariants === null ? 'null' : typeof rawVariants;
    throw new Error(
      `Failed to read the variants of ${itemKey}: PostgREST returned non-array data (${dataDesc})`
    );
  }
  const variants = sanitizePlainRows<Record<string, unknown>>(rawVariants);
  const ramByStorage = new Map<number, number | null>();
  for (const v of denseArrayElements(ownProp(spec, 'memoryVariants'), MAX_DENSE_ARRAY_ITEMS)) {
    if (!isPlainRecord(v)) continue;
    const sGb = toPositiveInt(ownProp(v, 'storageGb'), 65536);
    if (sGb === null) continue;
    const rGb = toPositiveInt(ownProp(v, 'ramGb'), 2048);
    ramByStorage.set(sGb, rGb);
  }
  for (const raw of variants) {
    const variantId = readOwnNonEmptyId(raw, 'id');
    const storageGb = storageGbOfVariantKey(ownProp(raw, 'variant_key'));
    if (!variantId || !storageGb || ownProp(raw, 'status') === 'archived') continue;
    const rawKeySpecs = ownProp(raw, 'key_specs');
    const keySpecs = isPlainRecord(rawKeySpecs)
      ? ((copyOwnPlainTree(rawKeySpecs) as Record<string, unknown>) ?? {})
      : {};
    // One RAM per variant: a stored value (number, else label) wins over Arena's, so
    // the number and the label never disagree.
    // A stored label that names no single size also blocks Arena's RAM.
    const rawVariantKey = readOwnString(raw, 'variant_key')?.trim().toLowerCase() ?? '';
    const variantRetracted = retractedByVariantKey.get(rawVariantKey);
    const variantRetractsRam =
      variantRetracted !== undefined &&
      (variantRetracted.has('hardware.ram_gb') || variantRetracted.has('key_specs.ram'));
    const storedRamGb = toPositiveInt(ownProp(raw, 'ram_gb'), 2048);
    const storedKeySpecRam = ownProp(keySpecs, 'ram');
    const hasRamLabel = typeof storedKeySpecRam === 'string' && storedKeySpecRam.trim() !== '';
    const ramGb =
      storedRamGb ??
      (hasRamLabel
        ? gbOfLabel(storedKeySpecRam)
        : variantRetractsRam
          ? null
          : toPositiveInt(ramByStorage.get(storageGb), 2048));
    const storedStorageGb = toPositiveInt(ownProp(raw, 'storage_gb'), 65536);
    const update: Record<string, unknown> = {};
    const keySpecUpdate: Record<string, unknown> = {};
    if (storedStorageGb === null) update.storage_gb = storageGb;
    if (ramGb !== null && storedRamGb === null) update.ram_gb = ramGb;
    const storedKeySpecStorage = ownProp(keySpecs, 'storage');
    if (typeof storedKeySpecStorage !== 'string' || !storedKeySpecStorage.trim()) {
      keySpecUpdate.storage = formatStorage(storedStorageGb ?? storageGb);
    }
    if (ramGb !== null && (typeof storedKeySpecRam !== 'string' || !storedKeySpecRam.trim())) {
      keySpecUpdate.ram = `${ramGb}GB`;
    }
    if (Object.keys(keySpecUpdate).length > 0) {
      update.key_specs = mergeKeySpecs(keySpecs, keySpecUpdate);
    }
    if (Object.keys(update).length === 0) continue;
    if (
      apply &&
      !(await updateIfUnchanged(
        supabase,
        'master_products',
        variantId,
        ownProp(raw, 'updated_at'),
        update
      ))
    ) {
      result.conflicts++;
      continue;
    }
    result.variantsUpdated++;
  }
  return result;
}

export const UPSTREAM_2026_ARENA_REFERENCE_URLS: ReadonlyArray<{
  category_slug: 'smartphones' | 'tablets' | 'laptops' | 'smartwatches' | 'earbuds';
  model_key: string;
  slug: string;
  name: string;
  announced: string;
  gsmarenaUrl: string;
  phonearenaUrl: string;
}> = [
  {
    category_slug: 'smartphones',
    model_key: 'xiaomi:18-pro-max:512gb',
    slug: 'xiaomi-18-pro-max-512gb',
    name: 'Xiaomi 18 Pro Max 512GB',
    announced: '2026, September 23',
    gsmarenaUrl: 'https://www.gsmarena.com/xiaomi_18_pro_max-14288.php',
    phonearenaUrl: 'https://www.phonearena.com/phones/Xiaomi-18-Pro-Max_id12894',
  },
  {
    category_slug: 'smartphones',
    model_key: 'xiaomi:17-pro-max:512gb',
    slug: 'xiaomi-17-pro-max-512gb',
    name: 'Xiaomi 17 Pro Max 512GB',
    announced: '2025, September 25',
    gsmarenaUrl: 'https://www.gsmarena.com/xiaomi_17_pro_max-13942.php',
    phonearenaUrl: 'https://www.phonearena.com/phones/Xiaomi-17-Pro-Max_id12685',
  },
  {
    category_slug: 'smartphones',
    model_key: 'apple:iphone-18-pro-max:256gb',
    slug: 'apple-iphone-18-pro-max-256gb',
    name: 'Apple iPhone 18 Pro Max 256GB',
    announced: '2026, September 18',
    gsmarenaUrl: 'https://www.gsmarena.com/apple_iphone_18_pro_max-14716.php',
    phonearenaUrl: 'https://www.phonearena.com/phones/Apple-iPhone-18-Pro-Max_id12540',
  },
  {
    category_slug: 'smartphones',
    model_key: 'apple:iphone-18-pro:256gb',
    slug: 'apple-iphone-18-pro-256gb',
    name: 'Apple iPhone 18 Pro 256GB',
    announced: '2026, September 18',
    gsmarenaUrl: 'https://www.gsmarena.com/apple_iphone_18_pro_5g-14934.php',
    phonearenaUrl: 'https://www.phonearena.com/phones/Apple-iPhone-18-Pro_id12539',
  },
  {
    category_slug: 'smartphones',
    model_key: 'samsung:galaxy-s26-ultra:256gb',
    slug: 'samsung-galaxy-s26-ultra-256gb',
    name: 'Samsung Galaxy S26 Ultra 256GB',
    announced: '2026, February 25',
    gsmarenaUrl: 'https://www.gsmarena.com/samsung_galaxy_s26_ultra_5g-14320.php',
    phonearenaUrl: 'https://www.phonearena.com/phones/Samsung-Galaxy-S26-Ultra_id12621',
  },
  {
    category_slug: 'smartphones',
    model_key: 'oppo:find-x9-pro:512gb',
    slug: 'oppo-find-x9-pro-512gb',
    name: 'OPPO Find X9 Pro 512GB',
    announced: '2025, October 24',
    gsmarenaUrl: 'https://www.gsmarena.com/oppo_find_x9_pro-13988.php',
    phonearenaUrl: 'https://www.phonearena.com/phones/OPPO-Find-X9-Pro_id12712',
  },
  {
    category_slug: 'tablets',
    model_key: 'apple:ipad-pro-m5-11:256gb',
    slug: 'apple-ipad-pro-m5-11-inch-256gb',
    name: 'Apple iPad Pro M5 11 inch 256GB',
    announced: '2025, October 30',
    gsmarenaUrl: 'https://www.gsmarena.com/apple_ipad_pro_11_(2025)-14102.php',
    phonearenaUrl: 'https://www.phonearena.com/tablets/Apple-iPad-Pro-11-inch-M5_id12750',
  },
  {
    category_slug: 'tablets',
    model_key: 'xiaomi:pad-7-pro:256gb',
    slug: 'xiaomi-pad-7-pro-256gb',
    name: 'Xiaomi Pad 7 Pro 256GB',
    announced: '2024, October 29',
    gsmarenaUrl: 'https://www.gsmarena.com/xiaomi_pad_7_pro-13462.php',
    phonearenaUrl: 'https://www.phonearena.com/tablets/Xiaomi-Pad-7-Pro_id12490',
  },
  {
    category_slug: 'laptops',
    model_key: 'apple:macbook-air-m4-13:256gb',
    slug: 'apple-macbook-air-m4-13-inch-256gb',
    name: 'Apple MacBook Air M4 13 inch 256GB',
    announced: '2025, March 05',
    gsmarenaUrl: 'https://www.gsmarena.com/apple_macbook_air_13_m4-13801.php',
    phonearenaUrl: 'https://www.phonearena.com/macbooks/Apple-MacBook-Air-13-M4',
  },
  {
    category_slug: 'laptops',
    model_key: 'apple:macbook-pro-m4-pro-14:512gb',
    slug: 'apple-macbook-pro-m4-pro-14-inch-512gb',
    name: 'Apple MacBook Pro M4 Pro 14 inch 512GB',
    announced: '2024, October 30',
    gsmarenaUrl: 'https://www.gsmarena.com/apple_macbook_pro_14_m4_pro-13510.php',
    phonearenaUrl: 'https://www.phonearena.com/macbooks/Apple-MacBook-Pro-14-M4-Pro',
  },
  {
    category_slug: 'smartwatches',
    model_key: 'apple:watch-series-11-46mm:64gb',
    slug: 'apple-watch-series-11-46mm-gps-64gb',
    name: 'Apple Watch Series 11 46mm GPS 64GB',
    announced: '2025, September 09',
    gsmarenaUrl: 'https://www.gsmarena.com/apple_watch_series_11-14050.php',
    phonearenaUrl: 'https://www.phonearena.com/wearables/Apple-Watch-Series-11_id12690',
  },
  {
    category_slug: 'smartwatches',
    model_key: 'apple:watch-ultra-3:64gb',
    slug: 'apple-watch-ultra-3-49mm-64gb',
    name: 'Apple Watch Ultra 3 49mm 64GB',
    announced: '2025, September 09',
    gsmarenaUrl: 'https://www.gsmarena.com/apple_watch_ultra_3-14051.php',
    phonearenaUrl: 'https://www.phonearena.com/wearables/Apple-Watch-Ultra-3_id12691',
  },
  {
    category_slug: 'earbuds',
    model_key: 'apple:airpods-pro-3:standard',
    slug: 'apple-airpods-pro-3-usb-c',
    name: 'Apple AirPods Pro 3 USB-C',
    announced: '2025, September 09',
    gsmarenaUrl: 'https://www.gsmarena.com/apple_airpods_pro_3-14055.php',
    phonearenaUrl: 'https://www.phonearena.com/accessories/Apple-AirPods-Pro-3',
  },
  {
    category_slug: 'earbuds',
    model_key: 'sony:wf-1000xm6:unknown',
    slug: 'sony-wf-1000xm6',
    name: 'Sony WF-1000XM6',
    announced: '2025, June 12',
    gsmarenaUrl: 'https://www.gsmarena.com/sony_wf_1000xm6-13920.php',
    phonearenaUrl: 'https://www.phonearena.com/accessories/Sony-WF-1000XM6',
  },
];
