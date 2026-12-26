import crypto from 'node:crypto';
import {
  UNKNOWN_VARIANT_KEY,
  composeModelKey,
  isItemKey,
  isSizedVariantKey,
  splitModelKey,
  type VariantSource,
} from '@repo/shared-data';
import {
  CANONICAL_CATEGORY_SLUGS,
  EXPLICIT_KEY_CATEGORY_SLUGS,
  EXPLICIT_SERVICE_CATEGORY_SLUGS,
  ORGANIZATION_CATEGORY_SLUGS,
  SIZELESS_CATEGORY_SLUGS,
  UnkeyableProductTitleError,
  SERVICE_CATEGORY_SLUGS,
  PLACE_CATEGORY_SLUGS,
  detectCategorySlug,
  type CanonicalCategorySlug,
  type NormalizedProductCandidate,
} from './product-normalizer.js';
import { applyCategorySpecTemplate, mergeCustomFields } from '@repo/shared-data/rules';
import { categoryNeedsAiSpecs, specificationsCompleteForCategory } from './ai-enrich-guards.js';
import { AiSpecEnricher, mergeProductSpecifications } from './ai-spec-enricher.js';
import { mergeKeySpecs } from './jobs/backfill-specs.js';
import { createImporterLogger, errorDetail } from './logger.js';
import { resolveItemModelMode, type ItemModelMode } from './item-model-flag.js';
import {
  BrandMismatchError,
  brandsConflict,
  isUnknownBrand,
  resolveRowBrand,
} from './brand-mismatch.js';
import { detectFuzzyIdentityConflict } from './model-code-conflict.js';
import {
  conflictingVariantAttributes,
  isSamsungNumberedWatch,
  readSamsungWatchVariant,
  withSamsungKeyVariant,
} from './variant-attributes.js';
import { selectWorkingImages, type ImageProbe } from './image-probe.js';
import type { RateSupabaseClient } from './types.js';

const logger = createImporterLogger('EntityMatcher');

const VALID_CATEGORY_SLUGS = CANONICAL_CATEGORY_SLUGS;

/** Minimum pg_trgm similarity returned from RPC so ambiguous near-misses (0.65..0.69) can be flagged as draft */
export const ENTITY_MATCH_CANDIDATE_FLOOR = 0.65;
/** Minimum pg_trgm similarity required to auto-merge into an existing Master Product */
export const ENTITY_MATCH_ACCEPT_THRESHOLD = 0.7;

const MAX_RAM_GB = 2048;
const MAX_STORAGE_GB = 65536;
const MAX_SCREEN_SIZE_INCH = 120;
const MAX_BATTERY_MAH = 500_000;
const MAX_EXPLICIT_SORT_ORDER = 9999;
export const MAX_ENTITY_IMAGES = 50;
const MAX_SAFE_LIST_ITEMS = 20_000;
const MAX_SAFE_COPY_DEPTH = 10;
const CANONICAL_ARRAY_INDEX_RE = /^(?:0|[1-9]\d{0,9})$/;

const UNSAFE_OBJECT_KEYS = new Set([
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

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function isSafeArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || isSafeArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function ownProp(record: unknown, key: string): unknown {
  if (
    typeof record !== 'object' ||
    record === null ||
    isSafeArray(record) ||
    isUnsafeObjectKey(key)
  ) {
    return undefined;
  }
  try {
    return Object.hasOwn(record, key) ? (record as Record<string, unknown>)[key] : undefined;
  } catch {
    return undefined;
  }
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (isUnsafeObjectKey(key)) return;
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function safeOwnKeys(obj: unknown): string[] {
  if (!isPlainRecord(obj)) return [];
  try {
    return Object.keys(obj).filter(key => !isUnsafeObjectKey(key));
  } catch {
    return [];
  }
}

function isCanonicalArrayIndexKey(key: string): boolean {
  if (!CANONICAL_ARRAY_INDEX_RE.test(key)) return false;
  const idx = Number(key);
  return Number.isSafeInteger(idx) && idx >= 0 && idx < 0xffffffff;
}

function denseArrayElements(value: unknown, maxItems = MAX_SAFE_LIST_ITEMS): unknown[] {
  if (!isSafeArray(value)) return [];
  const safeMax =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems >= 0
      ? Math.min(Math.floor(maxItems), MAX_SAFE_LIST_ITEMS)
      : MAX_SAFE_LIST_ITEMS;
  if (safeMax === 0) return [];
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return [];
  }
  const out: unknown[] = [];
  for (let i = 0; i < keys.length && out.length < safeMax; i += 1) {
    const key = keys[i]!;
    if (!isCanonicalArrayIndexKey(key)) continue;
    try {
      if (Object.hasOwn(value, key)) {
        out.push((value as unknown as Record<string, unknown>)[key]);
      }
    } catch {
      // Ignore throwing Proxy / element getters.
    }
  }
  return out;
}

function normalizeZero(n: number): number {
  return n === 0 ? 0 : n;
}

function toFiniteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? normalizeZero(value) : null;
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

function isWellFormedUtf16(value: string): boolean {
  const maybe = value as string & { isWellFormed?: () => boolean };
  if (typeof maybe.isWellFormed === 'function') {
    return maybe.isWellFormed();
  }
  return toWellFormedUtf16(value) === value;
}

function sliceWellFormedUtf16(value: string, maxUnits: number): string {
  if (!value) return '';
  const safeMax =
    typeof maxUnits === 'number' && Number.isFinite(maxUnits) && maxUnits >= 1
      ? Math.trunc(maxUnits)
      : 500;
  let end = Math.min(value.length, safeMax);
  if (value.length > safeMax && end > 0) {
    const prev = value.charCodeAt(end - 1);
    const next = value.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      end -= 1;
    }
  }
  return toWellFormedUtf16(end < value.length ? value.slice(0, end) : value);
}

function resolveObjectMethod<T extends (...args: never[]) => unknown>(
  obj: unknown,
  methodName: string
): T | null {
  if (
    typeof obj !== 'object' ||
    obj === null ||
    isSafeArray(obj) ||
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

function copySafePlainValue(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>()
): unknown {
  if (value === null || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? normalizeZero(value) : undefined;
  }
  if (typeof value === 'string') {
    return toWellFormedUtf16(value);
  }
  if (depth > MAX_SAFE_COPY_DEPTH || typeof value !== 'object') {
    return undefined;
  }
  if (seen.has(value)) {
    return undefined;
  }
  if (isSafeArray(value)) {
    seen.add(value);
    try {
      const out: unknown[] = [];
      for (const item of denseArrayElements(value)) {
        const copied = copySafePlainValue(item, depth + 1, seen);
        if (copied !== undefined) {
          out.push(copied);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  if (isPlainRecord(value)) {
    seen.add(value);
    try {
      const out: Record<string, unknown> = {};
      for (const key of safeOwnKeys(value)) {
        const propVal = ownProp(value, key);
        if (propVal === undefined) continue;
        const copied = copySafePlainValue(propVal, depth + 1, seen);
        if (copied !== undefined) {
          setOwnProperty(out, key, copied);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return undefined;
}

function copySafePlainRecord(value: unknown): Record<string, unknown> {
  if (!isPlainRecord(value)) return {};
  const copied = copySafePlainValue(value, 0);
  return isPlainRecord(copied) ? copied : {};
}

type SupabaseErrorInfo = { message: string; code?: string };

const OWN_PROP_THREW = Symbol('own-prop-threw');

/** Like `ownProp`, but a getter or Proxy trap that throws is reported instead of read as absent. */
function readOwnPropStrict(record: object, key: string): unknown {
  try {
    return Object.hasOwn(record, key) ? (record as Record<string, unknown>)[key] : undefined;
  } catch {
    return OWN_PROP_THREW;
  }
}

/** Any error value that is not null or undefined is an error, whatever its type. */
function readErrorInfo(raw: unknown): SupabaseErrorInfo | null {
  if (raw === undefined || raw === null) return null;
  if (raw === OWN_PROP_THREW) return { message: 'PostgREST response error getter threw' };
  let message: unknown = raw;
  let code: unknown;
  if (typeof raw === 'object') {
    message = readOwnPropStrict(raw, 'message');
    code = readOwnPropStrict(raw, 'code');
    if (message === undefined) {
      try {
        message = raw instanceof Error ? raw.message : undefined;
      } catch {
        message = undefined;
      }
    }
  }
  return {
    message: typeof message === 'string' && message.trim() ? message : 'unknown error',
    ...(typeof code === 'string' ? { code } : {}),
  };
}

/** The problem with an envelope's HTTP status, or null. An omitted status is valid. */
function validateSupabaseStatus(envelope: object, allowNoContent: boolean): string | null {
  const status = readOwnPropStrict(envelope, 'status');
  if (status === undefined) return null;
  if (status === OWN_PROP_THREW) return 'PostgREST response status getter threw';
  if (typeof status !== 'number' || !Number.isInteger(status) || Object.is(status, -0)) {
    const described = Object.is(status, -0)
      ? '-0'
      : typeof status === 'number'
        ? String(status)
        : typeof status;
    return `PostgREST returned invalid HTTP status (${described})`;
  }
  if (status < 200 || status >= 300 || (status === 204 && !allowNoContent)) {
    return `PostgREST returned HTTP status ${status}`;
  }
  return null;
}

/** A `.maybeSingle()` result: null means no row; anything but a plain record throws. */
function expectSingleRow(data: unknown, failure: string): Record<string, unknown> | null {
  if (data === null) return null;
  if (!isPlainRecord(data)) {
    throw new Error(`${failure}: PostgREST returned a malformed row`);
  }
  return data;
}

/** A list or RPC result: only an array is a list, so a missing one never reads as "no rows". */
function expectRowList(data: unknown, failure: string): unknown[] {
  if (!isSafeArray(data)) {
    throw new Error(`${failure}: PostgREST returned non-array data`);
  }
  return data;
}

function sanitizeStringList(value: unknown, maxItemLen: number, maxItems: number): string[] {
  const safeMaxItems =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems >= 0
      ? Math.min(Math.floor(maxItems), MAX_SAFE_LIST_ITEMS)
      : 0;
  const safeMaxItemLen =
    typeof maxItemLen === 'number' && Number.isFinite(maxItemLen) && maxItemLen >= 1
      ? Math.trunc(maxItemLen)
      : 0;
  if (safeMaxItems === 0 || safeMaxItemLen === 0) return [];
  return denseArrayElements(value)
    .filter((item): item is string => typeof item === 'string')
    .map(item =>
      sliceWellFormedUtf16(
        toWellFormedUtf16(
          item.length > safeMaxItemLen * 4 ? sliceWellFormedUtf16(item, safeMaxItemLen * 4) : item
        )
          .replace(/\p{Cc}+/gu, ' ')
          .replace(/\s+/g, ' ')
          .trim(),
        safeMaxItemLen
      ).trim()
    )
    .filter(Boolean)
    .slice(0, safeMaxItems);
}

function toValidExplicitSortOrder(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_EXPLICIT_SORT_ORDER
    ? normalizeZero(value)
    : null;
}

function cleanExplicitText(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  if (typeof maxLen !== 'number' || !Number.isFinite(maxLen) || maxLen <= 0) return null;
  const bounded =
    value.length > maxLen * 4 ? sliceWellFormedUtf16(value, maxLen * 4) : toWellFormedUtf16(value);
  const cleaned = bounded
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 0 && cleaned.length <= maxLen ? cleaned : null;
}

function trimOuterDashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 45) {
    start += 1;
  }
  while (end > start && value.charCodeAt(end - 1) === 45) {
    end -= 1;
  }
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

export function itemSlugFromExplicitItemKey(itemKey: string): string {
  if (typeof itemKey !== 'string') return '';
  const cleaned = toWellFormedUtf16(itemKey).replace(/\p{Cc}+/gu, '');
  if (!cleaned || isUnsafeObjectKey(cleaned.trim())) return '';
  const slug = trimOuterDashes(
    cleaned
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-+/g, '-')
  ).slice(0, 200);
  if (!slug || isUnsafeObjectKey(slug)) return '';
  return slug;
}

const SENTINEL_MATCHER_ID_RE =
  /^(?:0+|null|undefined|nan|none|n\/a|unknown|infinity|-infinity|true|false|__proto__|constructor|prototype)$/i;

function hasControlOrSpaceChar(val: string): boolean {
  return /[\p{Cc}\s]/u.test(val);
}

/** True when a model_key's last segment is a storage size ("asus:zenbook-s-14:1024gb"). */
function isStorageKeyed(modelKey: unknown): boolean {
  return typeof modelKey === 'string' && /:\d+(?:gb|tb)$/i.test(modelKey);
}

function filterConflictingFuzzyRows<T>(
  rows: T[],
  candidateInfo: {
    title: string;
    model?: string | null;
    rawTitle?: string | null;
    categorySlug?: string | null;
    modelKey: string;
  },
  getMatchInfo: (row: T) => { name?: string | null; key?: string | null },
  eventName: 'entity_match.item_tier2_conflict_rejected' | 'entity_match.tier2_conflict_rejected'
): T[] {
  return denseArrayElements(rows).filter((row): row is T => {
    const matchInfo = getMatchInfo(row as T);
    const conflict = detectFuzzyIdentityConflict(
      {
        title: candidateInfo.title,
        model: candidateInfo.model,
        rawTitle: candidateInfo.rawTitle,
        categorySlug: candidateInfo.categorySlug,
        modelKey: candidateInfo.modelKey,
      },
      matchInfo
    );
    if (!conflict) return true;
    logger.info(
      eventName,
      `Rejected Tier 2 fuzzy match "${matchInfo.name ?? ''}" for "${candidateInfo.title}" (${conflict.kind}: ${conflict.candidateValue} != ${conflict.matchValue})`,
      {
        kind: conflict.kind,
        candidateValue: conflict.candidateValue,
        matchValue: conflict.matchValue,
        modelKey: candidateInfo.modelKey,
      }
    );
    return false;
  });
}

export function sanitizeMatcherEntityId(raw: unknown, maxLen = 128): string {
  if (typeof maxLen !== 'number' || !Number.isFinite(maxLen) || maxLen <= 0) {
    return '';
  }
  const str =
    typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0
      ? String(raw)
      : typeof raw === 'string'
        ? raw
        : '';
  if (!str) return '';
  const trimmed = str.trim();
  if (
    !trimmed ||
    trimmed.length > maxLen ||
    !isWellFormedUtf16(trimmed) ||
    hasControlOrSpaceChar(trimmed) ||
    !/[a-zA-Z0-9]/.test(trimmed) ||
    SENTINEL_MATCHER_ID_RE.test(trimmed) ||
    isUnsafeObjectKey(trimmed)
  ) {
    return '';
  }
  return trimmed;
}

/** A known boolean, or null when the value says nothing (DOS/Rate#1196). */
function toBooleanOrNull(val: unknown): boolean | null {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val === 1 ? true : val === 0 ? false : null;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0') return false;
  }
  return null;
}

export function sanitizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (!isWellFormedUtf16(raw) || /[\p{Cc}]/u.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || hasControlOrSpaceChar(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (!parsed.hostname || isUnsafeObjectKey(parsed.hostname)) return null;
    if (
      parsed.hostname.startsWith('.') ||
      parsed.hostname.endsWith('.') ||
      parsed.hostname.includes('..')
    ) {
      return null;
    }
    if (parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443') return null;
    return trimmed;
  } catch {
    return null;
  }
}

export function sanitizeHttpUrlList(urls: unknown): string[] {
  const safeUrls = denseArrayElements(urls);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of safeUrls) {
    if (out.length >= MAX_ENTITY_IMAGES) break;
    const valid = sanitizeHttpUrl(item);
    if (valid && !seen.has(valid)) {
      seen.add(valid);
      out.push(valid);
    }
  }
  return out;
}

export function toBoundedPositiveInt(value: unknown, max: number): number | null {
  if (typeof max !== 'number' || !Number.isFinite(max) || max <= 0) return null;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  let n: number;
  if (typeof value === 'string') {
    const cleaned = value.replace(/[\s\p{Cc}]+/gu, '');
    if (!cleaned || cleaned.length > 64 || /^0[xob]/i.test(cleaned)) return null;
    n = Number(cleaned);
  } else {
    n = value;
  }
  return Number.isInteger(n) && n > 0 && n <= max ? n : null;
}

export function toBoundedPositiveNumber(value: unknown, max: number): number | null {
  if (typeof max !== 'number' || !Number.isFinite(max) || max <= 0) return null;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  let n: number;
  if (typeof value === 'string') {
    const cleaned = value.replace(/[\s\p{Cc}]+/gu, '');
    if (!cleaned || cleaned.length > 64 || /^0[xob]/i.test(cleaned)) return null;
    n = Number(cleaned);
  } else {
    n = value;
  }
  return Number.isFinite(n) && n > 0 && n <= max ? n : null;
}

export interface EntityMatcherOptions {
  /** Item model rollout mode; defaults to the `RATE_ITEM_MODEL` env (see item-model-flag.ts). */
  itemModel?: ItemModelMode;
  /**
   * Asks the image CDN whether a picture still loads (DOS/Rate#2868). A new master drops the
   * pictures it reports dead, so the next one becomes its thumbnail. Unset, nothing is probed.
   */
  imageProbe?: ImageProbe;
}

export interface ItemMatchResult {
  /** The listing's Item; null only in mode `off`, where Items are not read. */
  itemId: string | null;
  /** The listing's variant (`cluster_id`); null = no variant, only in mode `nullable_variant`. */
  masterId: string | null;
  isNew: boolean;
  /** `products.variant_source`; null when the listing does not tell its variant. */
  variantSource: VariantSource | null;
}

type MatchedItem = {
  id: string;
  itemKey: string;
  categoryId?: string | null;
  brand?: string | null;
};

/**
 * A variant candidate with its Item's specs, description, key specs and images; the
 * variant keeps its own storage and RAM (design doc 4.1 "overrides only"). Explicit
 * service variants keep their own `custom_fields` isolated from sibling/Item fields
 * (DOS/Rate#2057). The flat columns follow the inherited specs so they never disagree.
 */
function inheritItemProfile(
  candidate: NormalizedProductCandidate,
  profile: ItemSpecProfile
): NormalizedProductCandidate {
  const candSpecs = isPlainRecord(ownProp(candidate, 'specifications'))
    ? copySafePlainRecord(ownProp(candidate, 'specifications'))
    : undefined;
  const profSpecs = isPlainRecord(profile.specifications)
    ? copySafePlainRecord(profile.specifications)
    : undefined;
  const specifications = mergeProductSpecifications(
    candSpecs as NormalizedProductCandidate['specifications'] | undefined,
    profSpecs
  ) as Record<string, unknown>;
  const rawHardware = ownProp(specifications, 'hardware');
  const hardware = isPlainRecord(rawHardware) ? copySafePlainRecord(rawHardware) : {};
  const rawOwnHardware = candSpecs ? ownProp(candSpecs, 'hardware') : undefined;
  const ownHardware = isPlainRecord(rawOwnHardware) ? rawOwnHardware : {};
  specifications.hardware = {
    ...hardware,
    storage_gb: ownProp(ownHardware, 'storage_gb'),
    ram_gb: ownProp(ownHardware, 'ram_gb'),
  };
  const candCustomFields = candSpecs ? ownProp(candSpecs, 'custom_fields') : undefined;
  const profCustomFields = profSpecs ? ownProp(profSpecs, 'custom_fields') : undefined;
  if (ownProp(candidate, 'explicit_service_key')) {
    const ownCustomFields = mergeCustomFields(
      undefined,
      isPlainRecord(candCustomFields) ? candCustomFields : undefined
    );
    if (ownCustomFields) {
      specifications.custom_fields = ownCustomFields;
    } else {
      delete specifications.custom_fields;
    }
  } else {
    const mergedCustomFields = mergeCustomFields(
      isPlainRecord(profCustomFields) ? profCustomFields : undefined,
      isPlainRecord(candCustomFields) ? candCustomFields : undefined
    );
    if (mergedCustomFields) {
      specifications.custom_fields = mergedCustomFields;
    }
  }
  const rawOwnKeySpecs = ownProp(candidate, 'key_specs');
  const ownKeySpecs = isPlainRecord(rawOwnKeySpecs) ? rawOwnKeySpecs : {};
  const itemKeySpecs = copySafePlainRecord(profile.keySpecs);
  delete itemKeySpecs.storage;
  delete itemKeySpecs.ram;
  const rawDisplay = profSpecs ? ownProp(profSpecs, 'display') : undefined;
  const display = isPlainRecord(rawDisplay) ? rawDisplay : undefined;
  const rawBattery = profSpecs ? ownProp(profSpecs, 'battery') : undefined;
  const battery = isPlainRecord(rawBattery) ? rawBattery : undefined;
  const rawCellular = profSpecs ? ownProp(profSpecs, 'cellular') : undefined;
  const cellular = isPlainRecord(rawCellular) ? rawCellular : undefined;
  const cellularHas5g = cellular ? ownProp(cellular, 'has_5g') : undefined;
  const displaySize = display ? ownProp(display, 'size_inch') : undefined;
  const batteryCap = battery ? ownProp(battery, 'capacity_mah') : undefined;
  const ownStorageSpec = ownProp(ownKeySpecs, 'storage');
  const ownRamSpec = ownProp(ownKeySpecs, 'ram');
  const safeCandImages = denseArrayElements(ownProp(candidate, 'images')).filter(
    (img): img is string => typeof img === 'string'
  );
  const candDesc = ownProp(candidate, 'description');
  const candScreen = ownProp(candidate, 'screen_size_inch');
  const candBattery = ownProp(candidate, 'battery_mah');
  const candHas5g = ownProp(candidate, 'has_5g');
  const safeBaseCandidate = copySafePlainRecord(candidate);
  const mergedKeySpecs: Record<string, unknown> = copySafePlainRecord(itemKeySpecs);
  if (ownStorageSpec !== undefined) {
    setOwnProperty(mergedKeySpecs, 'storage', ownStorageSpec);
  }
  if (ownRamSpec !== undefined) {
    setOwnProperty(mergedKeySpecs, 'ram', ownRamSpec);
  }
  setOwnProperty(
    safeBaseCandidate,
    'description',
    profile.description ?? (typeof candDesc === 'string' ? toWellFormedUtf16(candDesc) : undefined)
  );
  setOwnProperty(
    safeBaseCandidate,
    'screen_size_inch',
    toFiniteNumberOrNull(displaySize) ?? toFiniteNumberOrNull(candScreen)
  );
  setOwnProperty(
    safeBaseCandidate,
    'battery_mah',
    toFiniteNumberOrNull(batteryCap) ?? toFiniteNumberOrNull(candBattery)
  );
  setOwnProperty(
    safeBaseCandidate,
    'has_5g',
    typeof cellularHas5g === 'boolean' ? cellularHas5g : toBooleanOrNull(candHas5g)
  );
  setOwnProperty(safeBaseCandidate, 'specifications', specifications);
  setOwnProperty(safeBaseCandidate, 'key_specs', mergedKeySpecs);
  setOwnProperty(
    safeBaseCandidate,
    'images',
    profile.images.length > 0 ? profile.images : safeCandImages
  );
  return safeBaseCandidate as unknown as NormalizedProductCandidate;
}

/** Item-level specs a new variant inherits (design doc 4.1, DOS/Rate#1152). */
type ItemSpecProfile = {
  description: string | null;
  specifications: ReturnType<typeof mergeProductSpecifications>;
  keySpecs: Record<string, unknown>;
  images: string[];
};

/** The Item a new variant is created under: its status, and its specs when it has any. */
type ParentItem = {
  status: string | null;
  profile: ItemSpecProfile | null;
  variantKnown: boolean;
};

export class EntityMatcher {
  private enricher: AiSpecEnricher;
  private categorySlugCache = new Map<string, CanonicalCategorySlug | null>();
  public readonly itemModel: ItemModelMode;
  private readonly imageProbe: ImageProbe | undefined;

  constructor(
    private supabase: RateSupabaseClient,
    enricher?: AiSpecEnricher,
    options: EntityMatcherOptions = {}
  ) {
    this.enricher = enricher ?? new AiSpecEnricher();
    const safeOptions = isPlainRecord(options) ? options : null;
    const rawItemModel = safeOptions ? ownProp(safeOptions, 'itemModel') : undefined;
    const validItemModel =
      rawItemModel === 'item' || rawItemModel === 'nullable_variant' ? rawItemModel : undefined;
    this.itemModel = validItemModel ?? resolveItemModelMode();
    const rawImageProbe = safeOptions ? ownProp(safeOptions, 'imageProbe') : undefined;
    this.imageProbe =
      typeof rawImageProbe === 'function' ? (rawImageProbe as ImageProbe) : undefined;
  }

  private callSupabaseFrom(table: string): unknown {
    const fromFn = resolveObjectMethod<(t: string) => unknown>(this.supabase, 'from');
    if (!fromFn) {
      throw new Error('[EntityMatcher] supabase.from method is not available');
    }
    return fromFn(table);
  }

  private callChainMethod(target: unknown, methodName: string, ...args: unknown[]): unknown {
    const fn = resolveObjectMethod<(...a: unknown[]) => unknown>(target, methodName);
    if (!fn) {
      throw new Error(
        `[EntityMatcher] Supabase query builder method "${methodName}" is not available`
      );
    }
    return fn(...args);
  }

  /**
   * Reads a PostgREST envelope and fails closed (DOS/Rate#5162): a malformed envelope, a getter
   * that throws or a non-2xx status without an `error` comes back as an error, never as
   * "no rows". Only a bare `.update()` may pass `allowNoContent`: every other call returns data,
   * so for it a 204 or a missing `data` is an error too.
   */
  private readSupabaseResponse(
    raw: unknown,
    options: { allowNoContent?: boolean } = {}
  ): { data: unknown; error: SupabaseErrorInfo | null } {
    const allowNoContent = options.allowNoContent === true;
    const fail = (message: string) => ({ data: null, error: { message } });
    if (!isPlainRecord(raw)) return fail('PostgREST returned a malformed response envelope');
    const rawError = readOwnPropStrict(raw, 'error');
    const error = readErrorInfo(rawError);
    if (error) return { data: null, error };
    const statusProblem = validateSupabaseStatus(raw, allowNoContent);
    if (statusProblem) return fail(statusProblem);
    const data = readOwnPropStrict(raw, 'data');
    if (data === OWN_PROP_THREW) return fail('PostgREST response data getter threw');
    if (data === undefined && (!allowNoContent || rawError === undefined)) {
      return fail('PostgREST returned a response without data');
    }
    return { data: data ?? null, error: null };
  }

  private async callSupabaseRpc(
    fnName: string,
    args: Record<string, unknown>
  ): Promise<{ data: unknown; error: SupabaseErrorInfo | null }> {
    const rpcFn = resolveObjectMethod<
      (fn: string, params: Record<string, unknown>) => Promise<unknown>
    >(this.supabase, 'rpc');
    if (!rpcFn) {
      throw new Error('[EntityMatcher] supabase.rpc method is not available');
    }
    const raw = await rpcFn(fnName, args);
    return this.readSupabaseResponse(raw);
  }

  private getEnricherMethod<T extends (...args: never[]) => unknown>(methodName: string): T {
    const fn = resolveObjectMethod<T>(this.enricher, methodName);
    if (!fn) {
      throw new Error(`[EntityMatcher] enricher.${methodName} method is not available`);
    }
    return fn;
  }

  /**
   * Item-first matching (DOS/Rate#1151, #1984, design doc section 4.5):
   * 1. Item by `itemIdHint`, then by exact `item_key`, then fuzzy on Item names
   *    (`match_item`). Item names carry no storage, so a bare title can no longer
   *    land on a sized variant (#1105).
   * 2. Known size: the variant by exact `(item_id, variant_key)`, created when missing.
   * 3. Size not stated: a single-variant Item's one variant. On a multi-size Item, no
   *    variant in mode `nullable_variant`, the Item's `unknown` variant in mode `item`.
   * 4. No Item: seed a master as today; the M1 sync trigger creates its draft Item.
   */
  public async resolveItemAndVariant(
    candidate: NormalizedProductCandidate,
    categoryId?: string,
    rawTitle?: string,
    options: { itemIdHint?: string | null; offerBrand?: string | null } = {}
  ): Promise<ItemMatchResult> {
    const input = this.sanitizeCandidateInput(candidate, categoryId, rawTitle);
    candidate = input.candidate;
    const { safeModelKey, safeCategoryId, safeRawTitle } = input;
    const keys = splitModelKey(safeModelKey);
    if (!keys) {
      throw new Error(
        `[EntityMatcher] model_key is not in brand:model:variant shape: ${JSON.stringify(safeModelKey)}`
      );
    }
    const candCategorySlug = ownProp(candidate, 'category_slug') as CanonicalCategorySlug;
    const candBrand =
      typeof ownProp(candidate, 'brand') === 'string'
        ? (ownProp(candidate, 'brand') as string)
        : '';
    const safeOptions = isPlainRecord(options) ? options : null;
    const rawOfferBrand = safeOptions ? ownProp(safeOptions, 'offerBrand') : undefined;
    const effectiveBrand =
      typeof rawOfferBrand === 'string' && !isUnknownBrand(rawOfferBrand)
        ? rawOfferBrand
        : candBrand;
    const rawVariantKnown = ownProp(candidate, 'variant_known');
    const rawVariantSource = ownProp(candidate, 'variant_source');
    const isExplicitServiceKey = ownProp(candidate, 'explicit_service_key') === true;

    const variantKnown =
      typeof rawVariantKnown === 'boolean'
        ? rawVariantKnown
        : keys.variantKey !== UNKNOWN_VARIANT_KEY || SIZELESS_CATEGORY_SLUGS.has(candCategorySlug);
    const variantSource: VariantSource | null = variantKnown
      ? ((typeof rawVariantSource === 'string' ? (rawVariantSource as VariantSource) : undefined) ??
        (keys.variantKey === UNKNOWN_VARIANT_KEY ? 'single_variant' : 'title'))
      : null;

    if (
      isExplicitServiceKey &&
      !EXPLICIT_KEY_CATEGORY_SLUGS.has(candCategorySlug) &&
      !EXPLICIT_SERVICE_CATEGORY_SLUGS.has(candCategorySlug)
    ) {
      throw new Error(
        `[EntityMatcher] Refusing explicit key ${JSON.stringify(safeModelKey)} for non-service category ${JSON.stringify(candCategorySlug)}`
      );
    }

    // 1. Item: caller hint, exact item_key, then fuzzy on Item names.
    let item: MatchedItem | null = null;
    let ambiguousFuzzy = false;
    const rawItemIdHint = safeOptions ? ownProp(safeOptions, 'itemIdHint') : undefined;
    const safeItemIdHint = sanitizeMatcherEntityId(rawItemIdHint, 128);
    if (safeItemIdHint) {
      const hintedItem = await this.findItem('id', safeItemIdHint);
      if (hintedItem) {
        const hintedBrand = resolveRowBrand(hintedItem.brand, hintedItem.itemKey);
        if (!isExplicitServiceKey && brandsConflict(effectiveBrand, hintedBrand)) {
          logger.warn(
            'entity_match.item_hint_brand_conflict',
            `itemIdHint ${safeItemIdHint} (${hintedItem.itemKey}) ignored: offer brand "${effectiveBrand}" conflicts with Item brand "${hintedBrand ?? ''}"`,
            { itemIdHint: safeItemIdHint, offerBrand: effectiveBrand, itemBrand: hintedBrand }
          );
        } else {
          item = hintedItem;
          logger.info('entity_match.item_hint', `Item from caller hint: ${item.itemKey}`, {
            itemId: item.id,
          });
        }
      } else {
        logger.warn('entity_match.item_hint_missing', `itemIdHint ${safeItemIdHint} not found`, {
          itemIdHint: safeItemIdHint,
        });
      }
    }
    if (!item) {
      const exactItem = await this.findItem('item_key', keys.itemKey);
      if (exactItem) {
        const exactBrand = resolveRowBrand(exactItem.brand, exactItem.itemKey);
        if (!isExplicitServiceKey && brandsConflict(effectiveBrand, exactBrand)) {
          logger.warn(
            'entity_match.item_tier1_brand_conflict',
            `Item Tier 1 match ${exactItem.itemKey} rejected: offer brand "${effectiveBrand}" conflicts with Item brand "${exactBrand ?? ''}"`,
            { itemId: exactItem.id, offerBrand: effectiveBrand, itemBrand: exactBrand }
          );
          throw new BrandMismatchError(effectiveBrand, exactBrand ?? '', exactItem.itemKey);
        }
        item = exactItem;
        logger.info('entity_match.item_tier1_exact', `Item Tier 1 exact: ${item.itemKey}`, {
          itemId: item.id,
        });
      }
    }
    if (isExplicitServiceKey && item) {
      if (item.categoryId && safeCategoryId && item.categoryId !== safeCategoryId) {
        throw new Error(
          `[EntityMatcher] Refusing to bind explicit service key ${JSON.stringify(safeModelKey)} (category ${safeCategoryId}) onto Item ${item.id} (${item.itemKey}, category ${item.categoryId})`
        );
      }
      if (item.itemKey && item.itemKey !== keys.itemKey) {
        throw new Error(
          `[EntityMatcher] Refusing to bind explicit service key ${JSON.stringify(safeModelKey)} onto foreign Item ${item.id} (${item.itemKey})`
        );
      }
    }
    let fuzzyItem = false;
    if (!item && !isExplicitServiceKey) {
      const fuzzy = await this.fuzzyMatchItem(candidate, safeRawTitle, effectiveBrand);
      item = fuzzy.item;
      fuzzyItem = Boolean(fuzzy.item);
      ambiguousFuzzy = fuzzy.ambiguous;
    }

    // 4. No Item: seed the master under the candidate's own key. A new Item's one
    // variant (sized or `unknown`) is its only variant until a sized one appears.
    const seedOwnKey = async (): Promise<ItemMatchResult> => {
      const seeded = await this.seedMasterProduct(
        candidate,
        safeModelKey,
        safeCategoryId,
        safeRawTitle,
        ambiguousFuzzy,
        undefined,
        effectiveBrand
      );
      const itemId = await this.itemIdOfMaster(seeded.masterId);
      if (!item && seeded.isNew && isExplicitServiceKey) {
        await this.syncSeededExplicitItem(itemId, keys.itemKey, candidate);
      }
      return { itemId, masterId: seeded.masterId, isNew: seeded.isNew, variantSource };
    };
    if (!item) return seedOwnKey();
    if (!isItemKey(item.itemKey)) {
      throw new Error(
        `[EntityMatcher] Item ${item.id} has no brand:model key (${JSON.stringify(item.itemKey)}); cannot place a variant under it`
      );
    }

    const variants = await this.listItemVariants(item.id);
    let targetVariantKey = keys.variantKey;

    if (variantKnown) {
      // 2. Known size: exact (item_id, variant_key), as Tier 1 matches an exact model_key.
      // A sizeless line keyed `unknown` also takes a live `standard` variant (seed keys).
      const exact =
        variants.find(v => v.variant_key === keys.variantKey) ??
        (keys.variantKey === UNKNOWN_VARIANT_KEY
          ? variants.find(v => v.variant_key === 'standard' && v.status !== 'archived')
          : undefined);
      // An archived variant takes no new listings once variants may be NULL; mode
      // item keeps Tier 1's rule (it links to the existing row).
      if (exact?.status === 'archived' && this.itemModel === 'nullable_variant') {
        logger.info(
          'entity_match.variant_archived',
          `Variant ${exact.variant_key} of ${item.itemKey} is archived: no variant`,
          { itemId: item.id, masterId: exact.id }
        );
        return { itemId: item.id, masterId: null, isNew: false, variantSource: null };
      }
      if (exact) {
        if (isExplicitServiceKey) {
          await this.syncExplicitVariantFields(exact, candidate);
        }
        logger.info('entity_match.variant_exact', `Variant ${keys.variantKey} of ${item.itemKey}`, {
          itemId: item.id,
          masterId: exact.id,
        });
        return { itemId: item.id, masterId: exact.id, isNew: false, variantSource };
      }
    } else {
      // 3. Size not stated. Multi-size = a live sized variant (design doc 4.2).
      const live = variants.filter(v => v.status !== 'archived');
      const multiSize = live.some(v => isSizedVariantKey(v.variant_key));
      if (multiSize && this.itemModel === 'nullable_variant') {
        logger.info(
          'entity_match.variant_unknown',
          `Size not stated on multi-size Item ${item.itemKey}: no variant`,
          { itemId: item.id }
        );
        return { itemId: item.id, masterId: null, isNew: false, variantSource: null };
      }
      const unknownVariant = live.find(v => v.variant_key === UNKNOWN_VARIANT_KEY);
      const only = multiSize
        ? unknownVariant
        : (unknownVariant ??
          live.find(v => v.variant_key === 'standard') ??
          (live.length === 1 ? live[0] : undefined));
      if (only) {
        logger.info(
          'entity_match.variant_size_not_stated',
          `Size not stated: variant ${only.variant_key} of ${item.itemKey}`,
          { itemId: item.id, masterId: only.id, multiSize }
        );
        return { itemId: item.id, masterId: only.id, isNew: false, variantSource: null };
      }
      targetVariantKey = UNKNOWN_VARIANT_KEY;
      // A retired `unknown` variant (M3) is never seeded again: the upsert would
      // adopt the archived row.
      if (variants.some(v => v.variant_key === UNKNOWN_VARIANT_KEY)) {
        if (this.itemModel === 'nullable_variant') {
          return { itemId: item.id, masterId: null, isNew: false, variantSource: null };
        }
        throw new Error(
          `[EntityMatcher] ${item.itemKey}:unknown is archived; RATE_ITEM_MODEL=item cannot place a listing with no stated size`
        );
      }
    }

    // A fuzzy Item hit only links to variants that exist, as Tier 2 only links to
    // existing masters: the listing's own name and model may not be the Item's
    // ("iPhone 15 Pro Max" ~ "iPhone 15 Pro"), so a new variant gets its own key.
    if (fuzzyItem) return seedOwnKey();

    // Missing variant of a known Item: create it under the Item's own key. It takes the
    // Item's specs (only storage and RAM are its own) and, for a stated size, the
    // Item's publish state: a new size of a published Item is published (design doc
    // 4.5 step 2, DOS/Rate#1152).
    const variantModelKey = composeModelKey(item.itemKey, targetVariantKey);
    const parent = await this.parentItem(item.id, variantKnown);
    const seeded = await this.seedMasterProduct(
      { ...candidate, model_key: variantModelKey },
      variantModelKey,
      safeCategoryId,
      safeRawTitle,
      ambiguousFuzzy,
      parent,
      effectiveBrand
    );
    logger.info(
      'entity_match.variant_created',
      `Variant ${targetVariantKey} of ${item.itemKey}: ${seeded.masterId}`,
      { itemId: item.id, masterId: seeded.masterId, isNew: seeded.isNew }
    );
    return { itemId: item.id, masterId: seeded.masterId, isNew: seeded.isNew, variantSource };
  }

  private async findItem(column: 'id' | 'item_key', value: string): Promise<MatchedItem | null> {
    const fromBuilder = this.callSupabaseFrom('items');
    const selectBuilder = this.callChainMethod(
      fromBuilder,
      'select',
      'id, item_key, category_id, brand'
    );
    const eqBuilder = this.callChainMethod(selectBuilder, 'eq', column, value);
    const rawRes = await this.callChainMethod(eqBuilder, 'maybeSingle');
    const { data, error } = this.readSupabaseResponse(rawRes);
    if (error) {
      throw new Error(
        `[EntityMatcher] Item lookup by ${column} ${value} failed${errorDetail(error)}`
      );
    }
    const row = expectSingleRow(data, `[EntityMatcher] Item lookup by ${column} ${value} failed`);
    const id = row ? sanitizeMatcherEntityId(ownProp(row, 'id'), 128) : '';
    if (row && !id) {
      throw new Error(
        `[EntityMatcher] Item lookup by ${column} ${value} failed: PostgREST returned a row without a valid id`
      );
    }
    const rawItemKey = row ? ownProp(row, 'item_key') : undefined;
    const rawCategoryId = row ? ownProp(row, 'category_id') : undefined;
    const rawBrand = row ? ownProp(row, 'brand') : undefined;
    return id
      ? {
          id,
          itemKey: typeof rawItemKey === 'string' ? rawItemKey : '',
          categoryId: sanitizeMatcherEntityId(rawCategoryId, 128) || null,
          brand: typeof rawBrand === 'string' ? rawBrand : null,
        }
      : null;
  }

  /** Item Tier 2: pg_trgm on Item names through `rate.match_item` (design doc 4.5). */
  private async fuzzyMatchItem(
    candidate: NormalizedProductCandidate,
    rawTitle?: string,
    effectiveBrand?: string
  ): Promise<{ item: MatchedItem | null; ambiguous: boolean }> {
    const candItemName = ownProp(candidate, 'item_name');
    const candBrand =
      typeof ownProp(candidate, 'brand') === 'string'
        ? (ownProp(candidate, 'brand') as string)
        : '';
    const matchBrand =
      typeof effectiveBrand === 'string' && !isUnknownBrand(effectiveBrand)
        ? effectiveBrand
        : candBrand;
    const candModel =
      typeof ownProp(candidate, 'model') === 'string'
        ? (ownProp(candidate, 'model') as string)
        : '';
    const candName =
      typeof ownProp(candidate, 'name') === 'string' ? (ownProp(candidate, 'name') as string) : '';
    const candModelKey =
      typeof ownProp(candidate, 'model_key') === 'string'
        ? (ownProp(candidate, 'model_key') as string)
        : '';
    const candCategorySlug = ownProp(candidate, 'category_slug') as CanonicalCategorySlug;
    const searchTitle =
      typeof candItemName === 'string' && candItemName.trim()
        ? candItemName
        : `${candBrand} ${candModel}`;
    const { data, error } = await this.callSupabaseRpc('match_item', {
      search_title: searchTitle,
      p_brand: candBrand,
      p_model: candModel,
      p_threshold: ENTITY_MATCH_CANDIDATE_FLOOR,
    });
    // As in Tier 2: an RPC failure aborts instead of seeding a duplicate Item.
    if (error) {
      throw new Error(
        `[EntityMatcher] Item Tier 2 fuzzy match failed (model_key ${candModelKey})${errorDetail(error)}`
      );
    }
    const itemMatches = expectRowList(
      data,
      `[EntityMatcher] Item Tier 2 fuzzy match failed (model_key ${candModelKey})`
    );
    const rows = denseArrayElements(itemMatches).filter((m): m is Record<string, unknown> => {
      if (!isPlainRecord(m)) return false;
      if (!sanitizeMatcherEntityId(ownProp(m, 'item_id'), 128)) return false;
      const rawSim = ownProp(m, 'similarity');
      const sim =
        typeof rawSim === 'number' || (typeof rawSim === 'string' && rawSim.trim() !== '')
          ? Number(rawSim)
          : Number.NaN;
      return Number.isFinite(sim) && sim >= ENTITY_MATCH_CANDIDATE_FLOOR && sim <= 1;
    });
    // Reject any fuzzy Item hit whose concrete brand disagrees with the offer's concrete brand
    // (DOS/Rate#3676). Unknown/generic offer brands ("Khác", empty, etc.) pass through.
    const brandCompatible = rows.filter(m => {
      const mBrand = resolveRowBrand(ownProp(m, 'brand'), ownProp(m, 'item_key'));
      if (brandsConflict(matchBrand, mBrand)) {
        const rawName = ownProp(m, 'name');
        logger.info(
          'entity_match.item_tier2_brand_conflict',
          `Item Tier 2 skipped "${typeof rawName === 'string' ? rawName : ''}" for "${searchTitle}": offer brand "${matchBrand}" conflicts with Item brand "${mBrand ?? ''}".`,
          { modelKey: candModelKey, offerBrand: matchBrand, itemBrand: mBrand }
        );
        return false;
      }
      return true;
    });
    // An Item whose name states another pack size, stage, connectivity or case material is
    // another product, however alike the names score (DOS/Rate#2535).
    const compatible = brandCompatible.filter(m => {
      const rawName = ownProp(m, 'name');
      const mName = typeof rawName === 'string' ? rawName : '';
      const mKey = ownProp(m, 'item_key');
      const conflicts = conflictingVariantAttributes(
        searchTitle,
        withSamsungKeyVariant(mName, typeof mKey === 'string' ? mKey : ''),
        candCategorySlug
      );
      if (conflicts.length > 0) {
        logger.info(
          'entity_match.item_tier2_variant_conflict',
          `Item Tier 2 skipped "${mName}" for "${searchTitle}": ${conflicts.join(', ')} differ.`,
          { modelKey: candModelKey, conflicts }
        );
      }
      return conflicts.length === 0;
    });
    const compatibleRows = await this.preferMostListed(
      filterConflictingFuzzyRows(
        compatible,
        {
          title: searchTitle,
          model: candModel,
          rawTitle: rawTitle ?? (candName !== searchTitle ? candName : undefined),
          categorySlug: candCategorySlug,
          modelKey: candModelKey,
        },
        m => {
          const rawName = ownProp(m, 'name');
          const rawItemKey = ownProp(m, 'item_key');
          return {
            name: typeof rawName === 'string' ? rawName : '',
            key: typeof rawItemKey === 'string' ? rawItemKey : '',
          };
        },
        'entity_match.item_tier2_conflict_rejected'
      ),
      searchTitle,
      candCategorySlug,
      'item_id',
      'item_id'
    );
    const top = compatibleRows.length > 0 ? compatibleRows[0] : undefined;
    if (!top) return { item: null, ambiguous: false };
    const sim = Number(ownProp(top, 'similarity'));
    if (sim < ENTITY_MATCH_ACCEPT_THRESHOLD) {
      logger.warn(
        'entity_match.item_tier2_ambiguous',
        `Item Tier 2 best similarity ${(sim * 100).toFixed(1)}% < ${(ENTITY_MATCH_ACCEPT_THRESHOLD * 100).toFixed(0)}%: seeding as draft if new.`,
        { similarity: sim, modelKey: candModelKey }
      );
      return { item: null, ambiguous: true };
    }
    const rawTopItemKey = ownProp(top, 'item_key');
    const rawTopName = ownProp(top, 'name');
    const item = {
      id: sanitizeMatcherEntityId(ownProp(top, 'item_id'), 128),
      itemKey: typeof rawTopItemKey === 'string' ? rawTopItemKey : '',
    };
    logger.info(
      'entity_match.item_tier2_fuzzy',
      `Item Tier 2: "${searchTitle}" ~= "${typeof rawTopName === 'string' ? rawTopName : ''}" (similarity: ${(sim * 100).toFixed(1)}%)`,
      { itemId: item.id, similarity: sim }
    );
    return { item, ambiguous: false };
  }

  /**
   * The Item a new variant goes under: its status, and the Item-level fields the variant
   * inherits (design doc 4.1). `profile` is null when the Item has no specs yet (a draft
   * Item the M1 trigger just created): the variant is then enriched as before.
   */
  private async parentItem(itemId: string, variantKnown: boolean): Promise<ParentItem> {
    const fromBuilder = this.callSupabaseFrom('items');
    const selectBuilder = this.callChainMethod(
      fromBuilder,
      'select',
      'id, status, description, specifications, key_specs, images'
    );
    const eqBuilder = this.callChainMethod(selectBuilder, 'eq', 'id', itemId);
    const rawRes = await this.callChainMethod(eqBuilder, 'maybeSingle');
    const { data, error } = this.readSupabaseResponse(rawRes);
    if (error) {
      throw new Error(
        `[EntityMatcher] Item profile lookup for ${itemId} failed: ${error.message ?? 'unknown error'}`
      );
    }
    const row = expectSingleRow(data, `[EntityMatcher] Item profile lookup for ${itemId} failed`);
    const rawStatus = row ? ownProp(row, 'status') : undefined;
    const status = typeof rawStatus === 'string' ? rawStatus : null;
    const rawSpecs = row ? ownProp(row, 'specifications') : undefined;
    const safeSpecsInput = isPlainRecord(rawSpecs) ? copySafePlainRecord(rawSpecs) : undefined;
    const specifications = mergeProductSpecifications(undefined, safeSpecsInput);
    const hasSpecs = safeOwnKeys(specifications).some(group => {
      if (group === 'category_slug' || group === 'custom_fields') return false;
      const fields = ownProp(specifications, group);
      if (!isPlainRecord(fields)) return false;
      return safeOwnKeys(fields).some(k => {
        const v = ownProp(fields, k);
        return v !== undefined && v !== null;
      });
    });
    const rawDescription = row ? ownProp(row, 'description') : undefined;
    const rawKeySpecs = row ? ownProp(row, 'key_specs') : undefined;
    const rawImages = row ? ownProp(row, 'images') : undefined;
    const profile: ItemSpecProfile | null =
      row && hasSpecs
        ? {
            description: typeof rawDescription === 'string' ? rawDescription : null,
            specifications,
            keySpecs: isPlainRecord(rawKeySpecs) ? copySafePlainRecord(rawKeySpecs) : {},
            images: sanitizeHttpUrlList(rawImages),
          }
        : null;
    return { status, profile, variantKnown };
  }

  private async listItemVariants(itemId: string): Promise<
    Array<{
      id: string;
      variant_key: string;
      variant_name: string | null;
      sort_order: number | null;
      status: string | null;
    }>
  > {
    const fromBuilder = this.callSupabaseFrom('master_products');
    const selectBuilder = this.callChainMethod(
      fromBuilder,
      'select',
      'id, variant_key, variant_name, sort_order, status'
    );
    const eqBuilder = this.callChainMethod(selectBuilder, 'eq', 'item_id', itemId);
    const rawRes = await this.callChainMethod(eqBuilder, 'limit', 200);
    const { data, error } = this.readSupabaseResponse(rawRes);
    if (error) {
      throw new Error(
        `[EntityMatcher] Variant lookup for Item ${itemId} failed: ${error.message ?? 'unknown error'}`
      );
    }
    const variantRows = expectRowList(
      data,
      `[EntityMatcher] Variant lookup for Item ${itemId} failed`
    );
    return denseArrayElements(variantRows).flatMap(rawRow => {
      const id = sanitizeMatcherEntityId(ownProp(rawRow, 'id'), 128);
      // Dropping an unreadable row would make its variant look missing and create it again.
      if (!isPlainRecord(rawRow) || !id) {
        throw new Error(
          `[EntityMatcher] Variant lookup for Item ${itemId} failed: PostgREST returned a malformed row`
        );
      }
      const variantKey = ownProp(rawRow, 'variant_key');
      if (typeof variantKey !== 'string') return [];
      const rawSortOrder = ownProp(rawRow, 'sort_order');
      const parsedSortOrder =
        typeof rawSortOrder === 'number' ||
        (typeof rawSortOrder === 'string' && rawSortOrder.trim() !== '')
          ? Number(rawSortOrder)
          : Number.NaN;
      const rawVariantName = ownProp(rawRow, 'variant_name');
      const rawStatus = ownProp(rawRow, 'status');
      return [
        {
          id,
          variant_key: variantKey,
          variant_name: typeof rawVariantName === 'string' ? rawVariantName : null,
          sort_order:
            rawSortOrder != null && Number.isSafeInteger(parsedSortOrder)
              ? normalizeZero(parsedSortOrder)
              : null,
          status: typeof rawStatus === 'string' ? rawStatus : null,
        },
      ];
    });
  }

  /**
   * Aligns a newly seeded explicit-key Item's display `name` and clean `slug` derived
   * from `item_key` (DOS/Rate#2057). Never breaks existing rows: retries without `slug`
   * on unique-slug collision and logs non-fatally if the DB role lacks write privileges
   * on `rate.items.name`/`slug`.
   */
  private async syncSeededExplicitItem(
    itemId: string,
    itemKey: string,
    candidate: NormalizedProductCandidate
  ): Promise<void> {
    const desiredName = cleanExplicitText(ownProp(candidate, 'explicit_item_name'), 200);
    const desiredSlug = itemSlugFromExplicitItemKey(itemKey);
    if (!desiredName && !desiredSlug) return;
    const now = new Date().toISOString();
    const payload: Record<string, unknown> = {
      ...(desiredName ? { name: desiredName } : {}),
      ...(desiredSlug ? { slug: desiredSlug } : {}),
      updated_at: now,
    };
    const fromBuilder = this.callSupabaseFrom('items');
    const updateBuilder = this.callChainMethod(fromBuilder, 'update', payload);
    const rawRes = await this.callChainMethod(updateBuilder, 'eq', 'id', itemId);
    const { error } = this.readSupabaseResponse(rawRes, { allowNoContent: true });
    if (!error) return;
    const code = error.code ?? '';
    const isSlugCollision =
      code === '23505' || /items_slug_key|duplicate key/i.test(error.message ?? '');
    if (isSlugCollision && desiredName && desiredSlug) {
      const retryFrom = this.callSupabaseFrom('items');
      const retryUpdate = this.callChainMethod(retryFrom, 'update', {
        name: desiredName,
        updated_at: now,
      });
      const retryRaw = await this.callChainMethod(retryUpdate, 'eq', 'id', itemId);
      const { error: retryErr } = this.readSupabaseResponse(retryRaw, { allowNoContent: true });
      if (!retryErr) {
        logger.warn(
          'entity_match.explicit_item_slug_collision',
          `Item ${itemId} (${itemKey}) kept trigger slug after slug collision on "${desiredSlug}"; updated name to "${desiredName}"`,
          { itemId, itemKey, desiredSlug }
        );
        return;
      }
      logger.warn(
        'entity_match.explicit_item_sync_warn',
        `Could not sync explicit Item name for ${itemId} (${itemKey})${errorDetail(retryErr)}`,
        { itemId, itemKey }
      );
      return;
    }
    logger.warn(
      'entity_match.explicit_item_sync_warn',
      `Could not sync explicit Item metadata for ${itemId} (${itemKey})${errorDetail(error)}`,
      { itemId, itemKey, code }
    );
  }

  /**
   * Persists explicit `variant_name` and `sort_order` changes on an existing matched
   * service variant without touching unrelated columns (DOS/Rate#2057).
   */
  private async syncExplicitVariantFields(
    existing: { id: string; variant_name: string | null; sort_order: number | null },
    candidate: NormalizedProductCandidate
  ): Promise<void> {
    const desiredVariantName = cleanExplicitText(ownProp(candidate, 'explicit_variant_name'), 80);
    const desiredSortOrder = toValidExplicitSortOrder(ownProp(candidate, 'sort_order'));
    const patch: Record<string, unknown> = {};
    if (desiredVariantName && existing.variant_name !== desiredVariantName) {
      patch.variant_name = desiredVariantName;
    }
    if (desiredSortOrder !== null && existing.sort_order !== desiredSortOrder) {
      patch.sort_order = desiredSortOrder;
    }
    if (Object.keys(patch).length === 0) return;
    const fromBuilder = this.callSupabaseFrom('master_products');
    const updateBuilder = this.callChainMethod(fromBuilder, 'update', {
      ...patch,
      updated_at: new Date().toISOString(),
    });
    const rawRes = await this.callChainMethod(updateBuilder, 'eq', 'id', existing.id);
    const { error } = this.readSupabaseResponse(rawRes, { allowNoContent: true });
    if (error) {
      logger.warn(
        'entity_match.explicit_variant_sync_warn',
        `Could not sync explicit variant fields for master ${existing.id}${errorDetail(error)}`,
        { masterId: existing.id }
      );
    }
  }

  /**
   * A Samsung Galaxy Watch title that states no single case size ("Galaxy Watch8 GPS Chinh Hang")
   * fits the 40 mm and the 44 mm master (or Item) alike and scores the same against both. It
   * takes the one with the most listings instead of whichever the trigram rank put first, so it
   * never lands on a draft nobody lists; a tie in listings goes to the smaller case
   * (DOS/Rate#3026). Every other title keeps the rank it has; so does a tie the listing counts
   * cannot read. `idKey` is the row's id column (`master_id` or `item_id`) and `listingColumn`
   * the `products` column it is counted by (`cluster_id` or `item_id`).
   */
  private async preferMostListed(
    rows: Record<string, unknown>[],
    candName: string,
    categorySlug: string | null | undefined,
    idKey: 'master_id' | 'item_id',
    listingColumn: 'cluster_id' | 'item_id'
  ): Promise<Record<string, unknown>[]> {
    if (
      categorySlug !== 'smartwatches' ||
      rows.length < 2 ||
      !isSamsungNumberedWatch(candName) ||
      readSamsungWatchVariant(candName).sizes.size === 1
    ) {
      return rows;
    }
    const topSim = Number(ownProp(rows[0]!, 'similarity'));
    if (!Number.isFinite(topSim)) return rows;
    const tied = rows.filter(r => {
      const sim = Number(ownProp(r, 'similarity'));
      return (
        Number.isFinite(sim) &&
        sim >= ENTITY_MATCH_CANDIDATE_FLOOR &&
        sim <= 1 &&
        topSim - sim <= 0.02
      );
    });
    if (tied.length < 2) return rows;
    const counts = new Map<string, number>();
    for (const row of tied) {
      const id = sanitizeMatcherEntityId(ownProp(row, idKey), 128);
      if (!id) return rows;
      const selectBuilder = this.callChainMethod(
        this.callSupabaseFrom('products'),
        'select',
        'id',
        {
          count: 'exact',
          head: true,
        }
      );
      const raw = await this.callChainMethod(selectBuilder, 'eq', listingColumn, id);
      const { error } = this.readSupabaseResponse(raw);
      const count = isPlainRecord(raw) ? ownProp(raw, 'count') : undefined;
      if (error || typeof count !== 'number' || !Number.isFinite(count) || count < 0) {
        logger.warn(
          'entity_match.tier2_listing_count_unavailable',
          `Could not count the listings of ${idKey} ${id}${errorDetail(error)}: the trigram rank decides.`,
          { id }
        );
        return rows;
      }
      counts.set(id, normalizeZero(count));
    }
    const countOf = (row: Record<string, unknown>) =>
      counts.get(sanitizeMatcherEntityId(ownProp(row, idKey), 128)) ?? 0;
    const sizeOf = (row: Record<string, unknown>) => {
      const rawName = ownProp(row, 'name');
      const rawKey = ownProp(row, idKey === 'item_id' ? 'item_key' : 'model_key');
      const sizes = [
        ...readSamsungWatchVariant(
          withSamsungKeyVariant(
            typeof rawName === 'string' ? rawName : '',
            typeof rawKey === 'string' ? rawKey : ''
          )
        ).sizes,
      ];
      return sizes.length === 1 ? sizes[0]! : Number.POSITIVE_INFINITY;
    };
    // Array.prototype.sort is stable: equal counts and sizes keep the trigram rank.
    const best = [...tied].sort((a, b) => countOf(b) - countOf(a) || sizeOf(a) - sizeOf(b))[0]!;
    if (best === rows[0]) return rows;
    logger.info(
      'entity_match.tier2_most_listed',
      `Unsized Samsung watch "${candName}" takes the ${idKey === 'item_id' ? 'Item' : 'master'} with the most listings.`,
      { id: sanitizeMatcherEntityId(ownProp(best, idKey), 128) }
    );
    return [best, ...rows.filter(r => r !== best)];
  }

  /** The Item the M1 sync trigger linked to a master; fails loudly when M1 is missing. */
  private async itemIdOfMaster(masterId: string): Promise<string> {
    const fromBuilder = this.callSupabaseFrom('master_products');
    const selectBuilder = this.callChainMethod(fromBuilder, 'select', 'item_id');
    const eqBuilder = this.callChainMethod(selectBuilder, 'eq', 'id', masterId);
    const rawRes = await this.callChainMethod(eqBuilder, 'maybeSingle');
    const { data, error } = this.readSupabaseResponse(rawRes);
    if (error) {
      throw new Error(
        `[EntityMatcher] item_id lookup for master ${masterId} failed: ${error.message ?? 'unknown error'}`
      );
    }
    const row = expectSingleRow(
      data,
      `[EntityMatcher] item_id lookup for master ${masterId} failed`
    );
    const itemId = row ? sanitizeMatcherEntityId(ownProp(row, 'item_id'), 128) : '';
    if (!itemId) {
      throw new Error(
        `[EntityMatcher] master ${masterId} has no item_id: the Item migration (DOS/Rate#1150) is not applied`
      );
    }
    return itemId;
  }

  /**
   * Resolves an existing canonical Master Product or creates a new one using 3-tier matching
   */
  public async resolveOrCreateMasterProduct(
    candidate: NormalizedProductCandidate,
    categoryId?: string,
    rawTitle?: string,
    options: { offerBrand?: string | null } = {}
  ): Promise<{ masterId: string; isNew: boolean }> {
    const input = this.sanitizeCandidateInput(candidate, categoryId, rawTitle);
    candidate = input.candidate;
    const { safeModelKey, safeCategoryId, safeRawTitle } = input;

    const candModelKey =
      typeof ownProp(candidate, 'model_key') === 'string'
        ? (ownProp(candidate, 'model_key') as string)
        : safeModelKey;
    const candName =
      typeof ownProp(candidate, 'name') === 'string' ? (ownProp(candidate, 'name') as string) : '';
    const candBrand =
      typeof ownProp(candidate, 'brand') === 'string'
        ? (ownProp(candidate, 'brand') as string)
        : '';
    const safeOptions = isPlainRecord(options) ? options : null;
    const rawOfferBrand = safeOptions ? ownProp(safeOptions, 'offerBrand') : undefined;
    const effectiveBrand =
      typeof rawOfferBrand === 'string' && !isUnknownBrand(rawOfferBrand)
        ? rawOfferBrand
        : candBrand;
    const candModel =
      typeof ownProp(candidate, 'model') === 'string'
        ? (ownProp(candidate, 'model') as string)
        : '';
    const candStorageGb = ownProp(candidate, 'storage_gb');
    const candCategorySlug = ownProp(candidate, 'category_slug') as CanonicalCategorySlug;

    // Tier 1: Deterministic model_key matching
    const fromBuilder = this.callSupabaseFrom('master_products');
    const selectBuilder = this.callChainMethod(fromBuilder, 'select', 'id, name, model_key, brand');
    const eqBuilder = this.callChainMethod(selectBuilder, 'eq', 'model_key', candModelKey);
    const exactRaw = await this.callChainMethod(eqBuilder, 'maybeSingle');
    const { data: exactMatchRaw, error: exactErr } = this.readSupabaseResponse(exactRaw);

    // Infra errors must abort ingestion (plan v7 §5.1): a failed lookup must
    // never fall through to Tier 3 and silently split the canonical cluster.
    if (exactErr) {
      throw new Error(
        `[EntityMatcher] Tier 1 exact lookup failed: ${exactErr.message ?? 'unknown error'}`
      );
    }

    const exactMatch = expectSingleRow(exactMatchRaw, '[EntityMatcher] Tier 1 exact lookup failed');
    const exactMatchId = exactMatch ? sanitizeMatcherEntityId(ownProp(exactMatch, 'id'), 128) : '';
    if (exactMatch && !exactMatchId) {
      throw new Error(
        '[EntityMatcher] Tier 1 exact lookup failed: PostgREST returned a row without a valid id'
      );
    }
    if (exactMatch && exactMatchId) {
      const rawExactName = ownProp(exactMatch, 'name');
      const rawExactKey = ownProp(exactMatch, 'model_key');
      const exactName = typeof rawExactName === 'string' ? rawExactName : '';
      const exactModelKey = typeof rawExactKey === 'string' ? rawExactKey : '';
      const exactBrand = resolveRowBrand(ownProp(exactMatch, 'brand'), exactModelKey);
      if (brandsConflict(effectiveBrand, exactBrand)) {
        logger.warn(
          'entity_match.tier1_brand_conflict',
          `Tier 1 Exact Match rejected: offer brand "${effectiveBrand}" conflicts with master brand "${exactBrand ?? ''}" (${exactModelKey})`,
          {
            masterId: exactMatchId,
            modelKey: exactModelKey,
            offerBrand: effectiveBrand,
            masterBrand: exactBrand,
          }
        );
        throw new BrandMismatchError(
          effectiveBrand,
          exactBrand ?? '',
          exactModelKey || exactMatchId
        );
      }
      logger.info(
        'entity_match.tier1_exact',
        `Tier 1 Exact Match found: ${exactName} (${exactModelKey}) -> ID: ${exactMatchId}`,
        { masterId: exactMatchId, modelKey: exactModelKey }
      );
      return { masterId: exactMatchId, isNew: false };
    }

    // Tier 2: Trigram Fuzzy Match using Postgres pg_trgm (strictly constrained by brand and model series)
    const { data: fuzzyMatches, error: fuzzyErr } = await this.callSupabaseRpc(
      'match_master_product',
      {
        search_title: candName,
        p_brand: candBrand,
        p_model: candModel,
        p_storage_gb: candStorageGb,
        p_similarity_threshold: ENTITY_MATCH_CANDIDATE_FLOOR,
      }
    );

    // Same rule for Tier 2: RPC/infra failure aborts; only a genuine
    // "no match above threshold" reaches Tier 3 (plan v7 §5.1).
    if (fuzzyErr) {
      throw new Error(
        `[EntityMatcher] Tier 2 fuzzy match failed: ${fuzzyErr.message ?? 'unknown error'}`
      );
    }
    let ambiguousFuzzy = false;
    const masterMatches = expectRowList(fuzzyMatches, '[EntityMatcher] Tier 2 fuzzy match failed');
    const scoredFuzzyMatches = denseArrayElements(masterMatches).filter(
      (m): m is Record<string, unknown> => {
        if (!isPlainRecord(m)) return false;
        const masterId = sanitizeMatcherEntityId(ownProp(m, 'master_id'), 128);
        if (!masterId) return false;
        const rawSim = ownProp(m, 'similarity');
        const sim =
          typeof rawSim === 'number' || (typeof rawSim === 'string' && rawSim.trim() !== '')
            ? Number(rawSim)
            : Number.NaN;
        return Number.isFinite(sim) && sim >= ENTITY_MATCH_CANDIDATE_FLOOR && sim <= 1;
      }
    );
    // Reject fuzzy masters whose concrete brand disagrees with the offer's concrete brand
    // before storage filtering so unrelated-brand rows never inflate storageSkipped /
    // ambiguousFuzzy (DOS/Rate#3676). Unknown/generic offer brands ("Khác", empty) pass through.
    const brandFiltered = scoredFuzzyMatches.filter(m => {
      const mBrand = resolveRowBrand(ownProp(m, 'brand'), ownProp(m, 'model_key'));
      if (brandsConflict(effectiveBrand, mBrand)) {
        const rawName = ownProp(m, 'name');
        logger.info(
          'entity_match.tier2_brand_conflict',
          `Tier 2 skipped "${typeof rawName === 'string' ? rawName : ''}" for "${candName}": offer brand "${effectiveBrand}" conflicts with master brand "${mBrand ?? ''}".`,
          { modelKey: candModelKey, offerBrand: effectiveBrand, masterBrand: mBrand }
        );
        return false;
      }
      return true;
    });
    // A title that states no storage never links to a master keyed by a storage: the
    // RPC drops its storage filter for a NULL size, so "Asus Zenbook S 14" would score
    // high against "Asus Zenbook S 14 1TB". Such a hit only makes the seed a draft
    // (DOS/Rate#1105 option (a), #1200). The item-first matcher (#1151) handles it with
    // RATE_ITEM_MODEL on. Earbuds and watches are sold in one storage per model, so
    // their legacy `:64gb` seed keys ("apple:watch-series-10-42mm:64gb") still take a
    // size-less title.
    const storageFiltered =
      candStorageGb == null &&
      !SIZELESS_CATEGORY_SLUGS.has(candCategorySlug) &&
      candCategorySlug !== 'smartwatches'
        ? brandFiltered.filter(m => !isStorageKeyed(ownProp(m, 'model_key')))
        : brandFiltered;
    // A master whose name states another pack size, stage, connectivity or case material is
    // another product, however alike the names score: it is skipped, and with no other hit the
    // listing seeds its own master (DOS/Rate#2535).
    const validFuzzyMatches = storageFiltered.filter(m => {
      const rawName = ownProp(m, 'name');
      const mName = typeof rawName === 'string' ? rawName : '';
      const mKey = ownProp(m, 'model_key');
      const conflicts = conflictingVariantAttributes(
        candName,
        withSamsungKeyVariant(mName, typeof mKey === 'string' ? mKey : ''),
        candCategorySlug
      );
      if (conflicts.length > 0) {
        logger.info(
          'entity_match.tier2_variant_conflict',
          `Tier 2 skipped "${mName}" for "${candName}": ${conflicts.join(', ')} differ.`,
          { modelKey: candModelKey, conflicts }
        );
      }
      return conflicts.length === 0;
    });
    const storageSkipped = brandFiltered.length - storageFiltered.length;
    if (storageSkipped > 0) {
      ambiguousFuzzy = true;
      logger.warn(
        'entity_match.tier2_storage_less',
        `Tier 2 skipped ${storageSkipped} sized master(s) for a title with no storage: seeding as draft if new.`,
        { modelKey: candModelKey }
      );
    }
    const compatibleFuzzyMatches = await this.preferMostListed(
      filterConflictingFuzzyRows(
        validFuzzyMatches,
        {
          title: candName,
          model: candModel,
          rawTitle: safeRawTitle,
          categorySlug: candCategorySlug,
          modelKey: candModelKey,
        },
        m => {
          const rawName = ownProp(m, 'name');
          const rawKey = ownProp(m, 'model_key');
          return {
            name: typeof rawName === 'string' ? rawName : '',
            key: typeof rawKey === 'string' ? rawKey : '',
          };
        },
        'entity_match.tier2_conflict_rejected'
      ),
      candName,
      candCategorySlug,
      'master_id',
      'cluster_id'
    );
    if (compatibleFuzzyMatches.length > 0) {
      const topMatch = compatibleFuzzyMatches[0]!;
      const topMasterId = sanitizeMatcherEntityId(ownProp(topMatch, 'master_id'), 128);
      const topSim = Number(ownProp(topMatch, 'similarity'));
      const rawTopName = ownProp(topMatch, 'name');
      const topName = typeof rawTopName === 'string' ? rawTopName : '';
      if (topSim >= ENTITY_MATCH_ACCEPT_THRESHOLD) {
        logger.info(
          'entity_match.tier2_fuzzy',
          `Tier 2 Fuzzy Match found: "${candName}" ~= "${topName}" (similarity: ${(topSim * 100).toFixed(1)}%) -> ID: ${topMasterId}`,
          {
            masterId: topMasterId,
            similarity: topSim,
            candidateName: candName,
          }
        );
        return { masterId: topMasterId, isNew: false };
      }
      // Candidates exist but all below the accept threshold: identity is
      // uncertain -> seed as draft (plan v7 §5.1), never auto-publish.
      ambiguousFuzzy = true;
      logger.warn(
        'entity_match.tier2_ambiguous',
        `Tier 2 best similarity ${(topSim * 100).toFixed(1)}% < ${(ENTITY_MATCH_ACCEPT_THRESHOLD * 100).toFixed(0)}%: seeding as draft if new.`,
        { similarity: topSim, modelKey: candModelKey }
      );
    }

    return this.seedMasterProduct(
      candidate,
      safeModelKey,
      safeCategoryId,
      safeRawTitle,
      ambiguousFuzzy,
      undefined,
      effectiveBrand
    );
  }

  /** Validates and bounds the matcher input; throws on a missing candidate or key. */
  private sanitizeCandidateInput(
    candidate: NormalizedProductCandidate,
    categoryId?: string,
    rawTitle?: string
  ): {
    candidate: NormalizedProductCandidate;
    safeModelKey: string;
    safeCategoryId: string | undefined;
    safeRawTitle: string | undefined;
  } {
    if (!isPlainRecord(candidate)) {
      throw new Error('[EntityMatcher] candidate must be a non-null object');
    }
    const rawModelKey = ownProp(candidate, 'model_key');
    const safeModelKey =
      typeof rawModelKey === 'string'
        ? sliceWellFormedUtf16(rawModelKey.replace(/\p{Cc}+/gu, '').trim(), 200).trim()
        : '';
    if (!safeModelKey) {
      throw new Error('[EntityMatcher] candidate.model_key must be a non-empty string');
    }
    const rawKeyable = ownProp(candidate, 'keyable');
    const rawCandName = ownProp(candidate, 'name');
    if (rawKeyable === false) {
      throw new UnkeyableProductTitleError(
        rawTitle ?? (typeof rawCandName === 'string' ? rawCandName : '')
      );
    }
    const safeCategoryId = sanitizeMatcherEntityId(categoryId, 128) || undefined;
    const safeRawTitle =
      typeof rawTitle === 'string'
        ? sliceWellFormedUtf16(
            toWellFormedUtf16(
              rawTitle.length > 2000 ? sliceWellFormedUtf16(rawTitle, 2000) : rawTitle
            )
              .replace(/\p{Cc}+/gu, ' ')
              .replace(/\s+/g, ' ')
              .trim(),
            500
          ).trim()
        : undefined;
    const safeCandidate = copySafePlainRecord(candidate) as unknown as NormalizedProductCandidate;
    safeCandidate.model_key = safeModelKey;
    if (typeof safeCandidate.brand !== 'string') safeCandidate.brand = '';
    if (typeof safeCandidate.model !== 'string') safeCandidate.model = '';
    if (typeof safeCandidate.name !== 'string') safeCandidate.name = '';
    if (
      typeof safeCandidate.category_slug !== 'string' ||
      isUnsafeObjectKey(safeCandidate.category_slug)
    ) {
      safeCandidate.category_slug = '' as CanonicalCategorySlug;
    }
    return { candidate: safeCandidate, safeModelKey, safeCategoryId, safeRawTitle };
  }

  /**
   * Tier 3: no existing master matches. Enriches the candidate (AI Spec Enricher,
   * unless it is in the local benchmark registry) and seeds a new master.
   */
  private async seedMasterProduct(
    candidate: NormalizedProductCandidate,
    safeModelKey: string,
    safeCategoryId: string | undefined,
    safeRawTitle: string | undefined,
    ambiguousFuzzy: boolean,
    parent?: ParentItem,
    effectiveBrand?: string
  ): Promise<{ masterId: string; isNew: boolean }> {
    // Tier 3: No existing master product matches -> Enrich with AI Spec Enricher (if not in local benchmark registry)
    // and seed a new Master Product. A variant of a known Item takes the Item's specs
    // instead: no AI call, and only storage and RAM are its own (DOS/Rate#1152).
    const inherited = parent?.profile ?? null;
    const enrichCandidateFn =
      this.getEnricherMethod<
        (
          cand: NormalizedProductCandidate,
          rawTitleArg?: string,
          opts?: { perItem?: boolean }
        ) => Promise<NormalizedProductCandidate>
      >('enrichCandidate');
    const enrichedCandidate = inherited
      ? inheritItemProfile(candidate, inherited)
      : await enrichCandidateFn(candidate, safeRawTitle, {
          perItem: true,
        });
    candidate = isPlainRecord(enrichedCandidate)
      ? (copySafePlainRecord(enrichedCandidate) as unknown as NormalizedProductCandidate)
      : candidate;

    // - Upsert on model_key (unique) so a concurrent crawler inserting the same
    //   canonical entity resolves instead of crashing (plan v7 §5.1 / Gemini B3).
    // - Low-confidence identities (unparseable storage, non-new condition,
    //   ambiguous trigram match, or unverified AI/heuristic specs) are seeded as
    //   'draft', never auto-published; the live status CHECK allows only
    //   draft/published/archived, so 'draft' is the needs-review state.
    const rawSpecSource = ownProp(candidate, 'spec_source');
    const rawIsBenchmark = ownProp(candidate, 'is_benchmark_enriched');
    const rawNeedsReview = ownProp(candidate, 'needs_review');
    const rawCondition = ownProp(candidate, 'condition');
    const rawNameLog = ownProp(candidate, 'name');
    const rawModelKeyLog = ownProp(candidate, 'model_key');
    const candCategorySlug = ownProp(candidate, 'category_slug') as CanonicalCategorySlug;
    const rawEntityType = ownProp(candidate, 'entity_type');

    const isUnverifiedSpec =
      rawSpecSource === 'ai_unverified' || rawSpecSource === 'crawled_title' || !rawIsBenchmark;
    // A stated size of a published Item is published like its Item, unless the listing
    // itself is not a new device.
    // Under an Item that is not published (draft or archived) a new variant is a draft.
    // Under a published Item, an inherited variant is published for a stated size of a
    // new device; one with no Item specs yet follows the Tier 3 rule.
    const tier3Status =
      Boolean(rawNeedsReview) || ambiguousFuzzy || isUnverifiedSpec ? 'draft' : 'published';
    const seedStatus = !parent
      ? tier3Status
      : parent.status !== 'published'
        ? 'draft'
        : !inherited
          ? tier3Status
          : parent.variantKnown &&
              !rawNeedsReview &&
              (typeof rawCondition === 'string' ? rawCondition : 'new') === 'new'
            ? 'published'
            : 'draft';
    logger.info(
      'entity_match.tier3_create_start',
      `Tier 3: Creating new canonical Master Product: ${typeof rawNameLog === 'string' ? rawNameLog : safeModelKey} (status: ${seedStatus}, spec_source: ${typeof rawSpecSource === 'string' ? rawSpecSource : 'unknown'})...`,
      {
        modelKey: typeof rawModelKeyLog === 'string' ? rawModelKeyLog : safeModelKey,
        seedStatus,
        specSource: typeof rawSpecSource === 'string' ? rawSpecSource : 'unknown',
      }
    );

    // Insert-only with ignoreDuplicates: the LOSING worker must refetch the
    // winner WITHOUT overwriting its canonical metadata or status (Codex
    // blocker: a re-asserting upsert could re-publish a draft/archived master).
    const candidateImages = sanitizeHttpUrlList(ownProp(candidate, 'images'));
    const safeImages = this.imageProbe
      ? (await selectWorkingImages(candidateImages, this.imageProbe)).images
      : candidateImages;
    const safeColors = sanitizeStringList(ownProp(candidate, 'colors'), 80, 50);
    const rawSlug = ownProp(candidate, 'slug');
    const safeSlug =
      (typeof rawSlug === 'string'
        ? sliceWellFormedUtf16(rawSlug.replace(/\p{Cc}+/gu, '').trim(), 300).trim()
        : '') ||
      safeModelKey
        .replace(/[^a-z0-9-]+/gi, '-')
        .toLowerCase()
        .slice(0, 300);
    const rawBrand = ownProp(candidate, 'brand');
    const rawModel = ownProp(candidate, 'model');
    const rawVariantName = ownProp(candidate, 'variant_name');
    const rawCandidateModelKey = ownProp(candidate, 'model_key');
    const rawName = ownProp(candidate, 'name');
    const rawDescription = ownProp(candidate, 'description');
    const rawSpecs = ownProp(candidate, 'specifications');
    const rawKeySpecs = ownProp(candidate, 'key_specs');
    const rawMetadata = ownProp(candidate, 'metadata');
    const safeCandidateModelKey =
      (typeof rawCandidateModelKey === 'string'
        ? sliceWellFormedUtf16(rawCandidateModelKey.replace(/\p{Cc}+/gu, '').trim(), 200).trim()
        : '') || safeModelKey;
    // Only the spec fields the category has: no screen or RAM on earbuds, no
    // 5G on a watch (DOS/Rate#1142).
    const baseInsertRow = applyCategorySpecTemplate(
      candCategorySlug,
      {
        category_id: safeCategoryId || null,
        brand:
          (typeof rawBrand === 'string'
            ? sliceWellFormedUtf16(rawBrand.replace(/\p{Cc}+/gu, ' ').trim(), 100).trim()
            : '') || 'Unknown',
        model:
          (typeof rawModel === 'string'
            ? sliceWellFormedUtf16(rawModel.replace(/\p{Cc}+/gu, ' ').trim(), 200).trim()
            : '') || 'Unknown',
        variant_name:
          typeof rawVariantName === 'string'
            ? sliceWellFormedUtf16(rawVariantName.replace(/\p{Cc}+/gu, ' ').trim(), 200).trim() ||
              null
            : null,
        ...(toValidExplicitSortOrder(ownProp(candidate, 'sort_order')) !== null
          ? { sort_order: toValidExplicitSortOrder(ownProp(candidate, 'sort_order')) }
          : {}),
        model_key: safeCandidateModelKey,
        name:
          (typeof rawName === 'string'
            ? sliceWellFormedUtf16(rawName.replace(/\p{Cc}+/gu, ' ').trim(), 300).trim()
            : '') || safeModelKey,
        slug: safeSlug,
        description:
          typeof rawDescription === 'string'
            ? sliceWellFormedUtf16(rawDescription.replace(/\p{Cc}+/gu, ' ').trim(), 10_000).trim()
            : '',
        ram_gb: toBoundedPositiveInt(ownProp(candidate, 'ram_gb'), MAX_RAM_GB),
        storage_gb: toBoundedPositiveInt(ownProp(candidate, 'storage_gb'), MAX_STORAGE_GB),
        screen_size_inch: toBoundedPositiveNumber(
          ownProp(candidate, 'screen_size_inch'),
          MAX_SCREEN_SIZE_INCH
        ),
        battery_mah: toBoundedPositiveInt(ownProp(candidate, 'battery_mah'), MAX_BATTERY_MAH),
        has_5g: toBooleanOrNull(ownProp(candidate, 'has_5g')),
        specifications: isPlainRecord(rawSpecs) ? copySafePlainRecord(rawSpecs) : {},
        key_specs: isPlainRecord(rawKeySpecs) ? copySafePlainRecord(rawKeySpecs) : {},
        entity_type:
          rawEntityType === 'service' ||
          rawEntityType === 'place' ||
          rawEntityType === 'organization' ||
          rawEntityType === 'product'
            ? rawEntityType
            : SERVICE_CATEGORY_SLUGS.has(candCategorySlug)
              ? 'service'
              : PLACE_CATEGORY_SLUGS.has(candCategorySlug)
                ? 'place'
                : ORGANIZATION_CATEGORY_SLUGS.has(candCategorySlug)
                  ? 'organization'
                  : 'product',
        ...(isPlainRecord(rawMetadata) ? { metadata: copySafePlainRecord(rawMetadata) } : {}),
        images: safeImages,
        thumbnail: safeImages.length > 0 ? safeImages[0]! : null,
        colors: safeColors,
        status: seedStatus,
      },
      { forStorage: true }
    );

    const insertFrom = this.callSupabaseFrom('master_products');
    const insertUpsert = this.callChainMethod(insertFrom, 'upsert', baseInsertRow, {
      onConflict: 'model_key',
      ignoreDuplicates: true,
    });
    const insertRaw = await this.callChainMethod(insertUpsert, 'select', 'id');
    let { data: createdRows, error: createErr } = this.readSupabaseResponse(insertRaw);

    if (
      createErr &&
      (createErr.code === '23505' ||
        /master_products_slug_key|duplicate key/i.test(createErr.message ?? ''))
    ) {
      const slugSuffix = crypto
        .createHash('sha256')
        .update(safeCandidateModelKey)
        .digest('hex')
        .slice(0, 8);
      const fallbackSlug = `${sliceWellFormedUtf16(safeSlug, 170)}-${slugSuffix}`;
      const retryFrom = this.callSupabaseFrom('master_products');
      const retryUpsert = this.callChainMethod(
        retryFrom,
        'upsert',
        { ...baseInsertRow, slug: fallbackSlug },
        { onConflict: 'model_key', ignoreDuplicates: true }
      );
      const retryRaw = await this.callChainMethod(retryUpsert, 'select', 'id');
      const retry = this.readSupabaseResponse(retryRaw);
      createdRows = retry.data;
      createErr = retry.error;
    }

    if (createErr) {
      throw new Error(
        `Failed to create master product (model_key ${safeCandidateModelKey})${errorDetail(createErr)}`
      );
    }
    const createdRowList = expectRowList(
      createdRows,
      `Failed to create master product (model_key ${safeCandidateModelKey})`
    );
    const createdRowRecord = denseArrayElements(createdRowList).find(
      (r): r is Record<string, unknown> =>
        isPlainRecord(r) && Boolean(sanitizeMatcherEntityId(ownProp(r, 'id'), 128))
    );
    if (createdRowRecord) {
      const createdMasterId = sanitizeMatcherEntityId(ownProp(createdRowRecord, 'id'), 128);
      logger.info(
        'entity_match.tier3_created',
        `Successfully created Master Product ID: ${createdMasterId}`,
        { masterId: createdMasterId, modelKey: safeCandidateModelKey, seedStatus }
      );
      return { masterId: createdMasterId, isNew: true };
    }

    // Lost the race: another worker inserted this model_key first. Adopt the
    // winner as-is after confirming its brand does not conflict (DOS/Rate#3676).
    const winnerFrom = this.callSupabaseFrom('master_products');
    const winnerSelect = this.callChainMethod(winnerFrom, 'select', 'id, brand, model_key');
    const winnerEq = this.callChainMethod(winnerSelect, 'eq', 'model_key', safeCandidateModelKey);
    const winnerRaw = await this.callChainMethod(winnerEq, 'maybeSingle');
    const { data: winnerRawData, error: winnerErr } = this.readSupabaseResponse(winnerRaw);
    const winner = expectSingleRow(
      winnerRawData,
      `Master product race lost and winner fetch failed (model_key ${safeCandidateModelKey})`
    );
    const winnerId = winner ? sanitizeMatcherEntityId(ownProp(winner, 'id'), 128) : '';
    if (winnerErr || !winnerId) {
      throw new Error(
        `Master product race lost and winner fetch failed (model_key ${safeCandidateModelKey})${errorDetail(winnerErr)}`
      );
    }
    const checkBrand =
      typeof effectiveBrand === 'string' && !isUnknownBrand(effectiveBrand)
        ? effectiveBrand
        : typeof rawBrand === 'string'
          ? rawBrand
          : '';
    const winnerBrand = resolveRowBrand(
      ownProp(winner, 'brand'),
      ownProp(winner, 'model_key') ?? safeCandidateModelKey
    );
    if (brandsConflict(checkBrand, winnerBrand)) {
      logger.warn(
        'entity_match.tier3_race_brand_conflict',
        `Master product race winner ${winnerId} rejected: offer brand "${checkBrand}" conflicts with winner brand "${winnerBrand ?? ''}"`,
        {
          masterId: winnerId,
          modelKey: safeCandidateModelKey,
          offerBrand: checkBrand,
          masterBrand: winnerBrand,
        }
      );
      throw new BrandMismatchError(
        checkBrand,
        winnerBrand ?? '',
        safeCandidateModelKey || winnerId
      );
    }
    logger.info(
      'entity_match.tier3_race_winner',
      `Master product already existed (race): ${winnerId}`,
      { masterId: winnerId, modelKey: safeCandidateModelKey }
    );
    return { masterId: winnerId, isNew: false };
  }

  private async resolveCategorySlugById(
    categoryId: unknown
  ): Promise<CanonicalCategorySlug | undefined> {
    const safeCategoryId = sanitizeMatcherEntityId(categoryId, 128);
    if (!safeCategoryId) return undefined;

    if (this.categorySlugCache.has(safeCategoryId)) {
      return this.categorySlugCache.get(safeCategoryId) ?? undefined;
    }

    let catRow: Record<string, unknown> | null = null;
    try {
      const fromBuilder = this.callSupabaseFrom('categories');
      const selectBuilder = this.callChainMethod(fromBuilder, 'select', 'slug');
      const eqBuilder = this.callChainMethod(selectBuilder, 'eq', 'id', safeCategoryId);
      const rawRes = await this.callChainMethod(eqBuilder, 'maybeSingle');
      const { data, error: catErr } = this.readSupabaseResponse(rawRes);

      if (catErr) {
        logger.warn(
          'entity_match.category_lookup_failed',
          `Failed to resolve category_id ${safeCategoryId}: ${catErr.message ?? 'unknown error'}`,
          { categoryId: safeCategoryId }
        );
        return undefined;
      }
      catRow = expectSingleRow(data, 'category lookup failed');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(
        'entity_match.category_lookup_failed',
        `Failed to resolve category_id ${safeCategoryId}: ${msg}`,
        { categoryId: safeCategoryId }
      );
      return undefined;
    }

    const rawSlugVal = catRow ? ownProp(catRow, 'slug') : undefined;
    const rawSlug = typeof rawSlugVal === 'string' ? rawSlugVal.trim().toLowerCase() : '';
    const resolvedSlug = VALID_CATEGORY_SLUGS.has(rawSlug as CanonicalCategorySlug)
      ? (rawSlug as CanonicalCategorySlug)
      : undefined;

    if (this.categorySlugCache.size < 500) {
      this.categorySlugCache.set(safeCategoryId, resolvedSlug ?? null);
    }
    return resolvedSlug;
  }

  /**
   * Enriches an existing Master Product row in Supabase with full 10-Field-Group specs via AI
   */
  public async enrichMasterProductById(masterId: string): Promise<boolean> {
    const safeMasterId = sanitizeMatcherEntityId(masterId, 128);
    if (!safeMasterId) {
      throw new Error('[EntityMatcher] masterId must be a non-empty string');
    }

    const fromBuilder = this.callSupabaseFrom('master_products');
    const selectBuilder = this.callChainMethod(
      fromBuilder,
      'select',
      'id, category_id, brand, model, storage_gb, ram_gb, screen_size_inch, battery_mah, has_5g, name, description, colors, specifications, key_specs'
    );
    const eqBuilder = this.callChainMethod(selectBuilder, 'eq', 'id', safeMasterId);
    const rawRes = await this.callChainMethod(eqBuilder, 'maybeSingle');
    const { data: rawRow, error: fetchErr } = this.readSupabaseResponse(rawRes);

    if (fetchErr) {
      throw new Error(
        `[EntityMatcher] Master product ${safeMasterId} lookup failed: ${fetchErr.message}`
      );
    }
    const row = expectSingleRow(
      rawRow,
      `[EntityMatcher] Master product ${safeMasterId} lookup failed`
    );
    if (!row) {
      throw new Error(`[EntityMatcher] Master product ${safeMasterId} not found`);
    }

    const rawSpecs = ownProp(row, 'specifications');
    const existingSpecsRecord = isPlainRecord(rawSpecs) ? copySafePlainRecord(rawSpecs) : undefined;
    const rawSpecCatSlug = existingSpecsRecord
      ? ownProp(existingSpecsRecord, 'category_slug')
      : undefined;
    const rawExistingCatSlug =
      typeof rawSpecCatSlug === 'string' ? rawSpecCatSlug.trim().toLowerCase() : '';
    const existingCategorySlug = VALID_CATEGORY_SLUGS.has(
      rawExistingCatSlug as CanonicalCategorySlug
    )
      ? (rawExistingCatSlug as CanonicalCategorySlug)
      : await this.resolveCategorySlugById(ownProp(row, 'category_id'));

    const rawRowBrandVal = ownProp(row, 'brand');
    const rawRowModelVal = ownProp(row, 'model');
    const rawRowNameVal = ownProp(row, 'name');
    const rawRowDescVal = ownProp(row, 'description');

    const safeRowBrand =
      typeof rawRowBrandVal === 'string'
        ? sliceWellFormedUtf16(rawRowBrandVal.replace(/\p{Cc}+/gu, ' ').trim(), 100).trim() ||
          'Unknown'
        : 'Unknown';
    const safeRowModel =
      typeof rawRowModelVal === 'string'
        ? sliceWellFormedUtf16(rawRowModelVal.replace(/\p{Cc}+/gu, ' ').trim(), 200).trim() ||
          'Unknown'
        : 'Unknown';
    const safeRowName =
      typeof rawRowNameVal === 'string'
        ? sliceWellFormedUtf16(rawRowNameVal.replace(/\p{Cc}+/gu, ' ').trim(), 300).trim()
        : undefined;
    const safeRowDescription =
      typeof rawRowDescVal === 'string'
        ? sliceWellFormedUtf16(rawRowDescVal.replace(/\p{Cc}+/gu, ' ').trim(), 4_000).trim()
        : undefined;

    const inferredCategorySlug =
      existingCategorySlug ??
      detectCategorySlug(
        `${typeof rawRowBrandVal === 'string' ? rawRowBrandVal : ''} ${typeof rawRowModelVal === 'string' ? rawRowModelVal : ''} ${typeof rawRowNameVal === 'string' ? rawRowNameVal : ''}`
      );

    const existingRamGb = toBoundedPositiveInt(ownProp(row, 'ram_gb'), MAX_RAM_GB);
    const existingStorageGb = toBoundedPositiveInt(ownProp(row, 'storage_gb'), MAX_STORAGE_GB);
    const existingScreenInch = toBoundedPositiveNumber(
      ownProp(row, 'screen_size_inch'),
      MAX_SCREEN_SIZE_INCH
    );
    const existingBatteryMah = toBoundedPositiveInt(ownProp(row, 'battery_mah'), MAX_BATTERY_MAH);

    // No call when it cannot add a value (DOS/Rate#1956): the category has no device
    // spec groups, or the stored specifications already hold a value in every group it has.
    // Only a stored category decides: a guess from the title must not suppress a call.
    if (existingCategorySlug && !categoryNeedsAiSpecs(existingCategorySlug)) {
      logger.info(
        'entity_match.enrich_skipped',
        `Master ${safeMasterId}: category "${existingCategorySlug}" has no device spec groups, no AI call`,
        { masterId: safeMasterId, reason: 'not_applicable', category: existingCategorySlug }
      );
      return false;
    }
    if (
      existingCategorySlug &&
      specificationsCompleteForCategory(existingSpecsRecord, existingCategorySlug)
    ) {
      logger.info(
        'entity_match.enrich_skipped',
        `Master ${safeMasterId}: every key spec of "${existingCategorySlug}" is already stored, no AI call`,
        { masterId: safeMasterId, reason: 'complete', category: existingCategorySlug }
      );
      return false;
    }

    const fetchSpecsFn =
      this.getEnricherMethod<
        (
          params: Parameters<AiSpecEnricher['fetchSpecsFromAi']>[0]
        ) => ReturnType<AiSpecEnricher['fetchSpecsFromAi']>
      >('fetchSpecsFromAi');
    const aiResult = await fetchSpecsFn({
      brand: safeRowBrand,
      model: safeRowModel,
      storageGb: existingStorageGb,
      ramGb: existingRamGb,
      rawTitle: safeRowName,
      rawDescription: safeRowDescription,
      categorySlug: inferredCategorySlug,
      categoryGuessed: !existingCategorySlug,
    });

    if (!isPlainRecord(aiResult)) {
      return false;
    }

    const safeRowColors = sanitizeStringList(ownProp(row, 'colors'), 80, 50);
    const rawAiSpecs = ownProp(aiResult, 'specifications');
    const safeAiSpecs = isPlainRecord(rawAiSpecs) ? copySafePlainRecord(rawAiSpecs) : undefined;
    const rawAiKeySpecs = ownProp(aiResult, 'key_specs');
    const safeAiKeySpecs = isPlainRecord(rawAiKeySpecs)
      ? copySafePlainRecord(rawAiKeySpecs)
      : undefined;
    const rawRowKeySpecs = ownProp(row, 'key_specs');
    const safeRowKeySpecs = isPlainRecord(rawRowKeySpecs)
      ? copySafePlainRecord(rawRowKeySpecs)
      : undefined;

    const mergedSpecifications = mergeProductSpecifications(
      existingSpecsRecord,
      safeAiSpecs,
      safeRowColors.length > 0 ? safeRowColors : undefined
    );
    const mergedSpecCatSlug = ownProp(mergedSpecifications, 'category_slug');
    if (existingCategorySlug) {
      mergedSpecifications.category_slug = existingCategorySlug;
    } else if (
      typeof mergedSpecCatSlug !== 'string' ||
      !mergedSpecCatSlug ||
      !VALID_CATEGORY_SLUGS.has(mergedSpecCatSlug.trim().toLowerCase() as CanonicalCategorySlug)
    ) {
      mergedSpecifications.category_slug = inferredCategorySlug;
    }

    const mergedKeySpecs = mergeKeySpecs(safeRowKeySpecs, safeAiKeySpecs);

    const updateFrom = this.callSupabaseFrom('master_products');
    const updateBuilder = this.callChainMethod(
      updateFrom,
      'update',
      // Only a stored category scopes the write: a guess from the title
      // could strip a phone's real RAM.
      applyCategorySpecTemplate(
        existingCategorySlug,
        {
          ram_gb: existingRamGb ?? toBoundedPositiveInt(ownProp(aiResult, 'ram_gb'), MAX_RAM_GB),
          storage_gb:
            existingStorageGb ??
            toBoundedPositiveInt(ownProp(aiResult, 'storage_gb'), MAX_STORAGE_GB),
          screen_size_inch:
            existingScreenInch ??
            toBoundedPositiveNumber(ownProp(aiResult, 'screen_size_inch'), MAX_SCREEN_SIZE_INCH),
          battery_mah:
            existingBatteryMah ??
            toBoundedPositiveInt(ownProp(aiResult, 'battery_mah'), MAX_BATTERY_MAH),
          // Unknown stays null rather than false (DOS/Rate#1196). A stored answer wins
          // like the other columns: the AI only fills a null (DOS/Rate#1451).
          has_5g:
            toBooleanOrNull(ownProp(row, 'has_5g')) ?? toBooleanOrNull(ownProp(aiResult, 'has_5g')),
          specifications: mergedSpecifications,
          key_specs: mergedKeySpecs,
          updated_at: new Date().toISOString(),
        },
        { forStorage: true }
      )
    );
    const updateRaw = await this.callChainMethod(updateBuilder, 'eq', 'id', safeMasterId);
    const { error: updateErr } = this.readSupabaseResponse(updateRaw, { allowNoContent: true });

    if (updateErr) {
      throw new Error(
        `[EntityMatcher] Failed to update enriched specs for ${safeMasterId}: ${updateErr.message ?? 'unknown error'}`
      );
    }

    return true;
  }
}
