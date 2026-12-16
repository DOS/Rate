'use client';

import {
  MAX_VALID_VND_PRICE,
  isCanonicalCategorySlug,
  isOrganizationCategorySlug,
  isPlaceCategorySlug,
  type CanonicalCategorySlug,
} from '@/lib/rate-domain-shell';
import { roundScore } from '@/lib/rating-display';
import type {
  SavedShoppingIntent,
  ShoppingIntentCriteria,
} from '@/lib/shopping-intent-types';

export const SHOPPING_INTENT_STORAGE_KEY = 'rate_shopping_intents_v1';
export const SHOPPING_INTENT_EVENT_NAME = 'rate:shopping-intents:change';
export const MAX_SAVED_SHOPPING_INTENTS = 20;
export const MAX_SHOPPING_INTENT_QUERY_LENGTH = 300;
export const MAX_SHOPPING_INTENT_BRANDS = 5;
export const MAX_SHOPPING_INTENT_KEYWORDS = 8;

const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const SAFE_INTENT_ID_RE = /^[a-zA-Z0-9._:-]{1,64}$/;
const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'object.prototype',
]);

const MAX_STORAGE_BYTES = 131_072;
const MAX_JSON_DEPTH = 24;
const MAX_INSPECTED_ARRAY_ITEMS = 200;
const MAX_RAM_GB = 2048;
const MAX_STORAGE_GB = 65536;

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key.toLowerCase())) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function sliceUtf16Safe(value: string, maxLen: number): string {
  if (typeof maxLen !== 'number' || !Number.isFinite(maxLen) || maxLen <= 0) {
    return '';
  }
  const limit = Math.floor(maxLen);
  if (value.length <= limit) return value;
  let end = limit;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return end > 0 ? value.slice(0, end) : '';
}

function cleanBoundedText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const safe = sanitizeLoneSurrogates(raw)
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!safe) return '';
  return sliceUtf16Safe(safe, maxLen).trim();
}

function iterateDenseOwnArray(
  items: unknown,
  maxItems: number,
  visitor: (entry: unknown) => void
): void {
  if (!safeIsArray(items)) return;
  let len = 0;
  try {
    const rawLen = items.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen <= 0
    ) {
      return;
    }
    len = rawLen;
  } catch {
    return;
  }
  let keys: string[];
  try {
    keys = Object.keys(items);
  } catch {
    return;
  }
  const indices: number[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (typeof key !== 'string' || !ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number.parseInt(key, 10);
    if (Number.isSafeInteger(idx) && idx >= 0 && idx < len) {
      appendItem(indices, idx);
    }
  }
  indices.sort((a, b) => a - b);
  const limit = Math.min(indices.length, maxItems);
  for (let i = 0; i < limit; i += 1) {
    const idx = indices[i];
    if (idx === undefined) continue;
    let entry: unknown;
    try {
      if (!Object.hasOwn(items, idx)) continue;
      entry = items[idx];
    } catch {
      continue;
    }
    visitor(entry);
  }
}

function isSafeJsonDepth(raw: string, maxDepth: number): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (code === 0x5c) {
        escaped = true;
      } else if (code === 0x22) {
        inString = false;
      }
      continue;
    }
    if (code === 0x22) {
      inString = true;
    } else if (code === 0x5b || code === 0x7b) {
      depth += 1;
      if (depth > maxDepth) return false;
    } else if (code === 0x5d || code === 0x7d) {
      depth = depth > 0 ? depth - 1 : 0;
    }
  }
  return true;
}

function parseSafeJsonArray(raw: unknown): readonly unknown[] | null {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_STORAGE_BYTES
  ) {
    return null;
  }
  if (!isSafeJsonDepth(raw, MAX_JSON_DEPTH)) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw, (key, value) => {
      if (UNSAFE_KEYS.has(key.toLowerCase())) {
        return undefined;
      }
      return value;
    });
    return safeIsArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseOptionalBoundedInt(
  raw: unknown,
  min: number,
  max: number
): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  const rounded = Math.round(raw);
  if (rounded < min || rounded > max) return null;
  return normalizeZero(rounded);
}

function parseOptionalStars5(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  if (raw < 0.1 || raw > 5) return null;
  const rounded = roundScore(raw, 1);
  return rounded >= 0.1 && rounded <= 5 ? normalizeZero(rounded) : null;
}

function sanitizeRetailCategorySlug(
  raw: unknown
): CanonicalCategorySlug | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const cleaned = cleanBoundedText(raw, 64).toLowerCase();
  if (!cleaned || !isCanonicalCategorySlug(cleaned)) return null;
  if (isPlaceCategorySlug(cleaned) || isOrganizationCategorySlug(cleaned)) {
    return null;
  }
  return cleaned;
}

function sanitizeTokenList(
  raw: unknown,
  maxItems: number,
  maxTokenLen: number,
  preserveCase: boolean
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  iterateDenseOwnArray(raw, MAX_INSPECTED_ARRAY_ITEMS, (entry) => {
    if (out.length >= maxItems) return;
    const token = cleanBoundedText(entry, maxTokenLen);
    if (!token || UNSAFE_KEYS.has(token.toLowerCase())) return;
    const normalized = preserveCase ? token : token.toLowerCase();
    const dedupeKey = token.toLowerCase();
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    appendItem(out, normalized);
  });
  return out;
}

export function sanitizeShoppingIntentCriteriaClient(
  raw: unknown
): ShoppingIntentCriteria | null {
  if (!isPlainRecord(raw)) return null;
  const categorySlug = sanitizeRetailCategorySlug(ownProp(raw, 'categorySlug'));
  let minPriceVnd = parseOptionalBoundedInt(
    ownProp(raw, 'minPriceVnd'),
    1_000,
    MAX_VALID_VND_PRICE
  );
  let maxPriceVnd = parseOptionalBoundedInt(
    ownProp(raw, 'maxPriceVnd'),
    1_000,
    MAX_VALID_VND_PRICE
  );
  if (
    minPriceVnd !== null &&
    maxPriceVnd !== null &&
    minPriceVnd > maxPriceVnd
  ) {
    const swap = minPriceVnd;
    minPriceVnd = maxPriceVnd;
    maxPriceVnd = swap;
  }
  const minRamGb = parseOptionalBoundedInt(
    ownProp(raw, 'minRamGb'),
    1,
    MAX_RAM_GB
  );
  const minStorageGb = parseOptionalBoundedInt(
    ownProp(raw, 'minStorageGb'),
    1,
    MAX_STORAGE_GB
  );
  const brands = sanitizeTokenList(
    ownProp(raw, 'brands'),
    MAX_SHOPPING_INTENT_BRANDS,
    40,
    true
  );
  const trustedMerchantsOnly = ownProp(raw, 'trustedMerchantsOnly') === true;
  const genuineDealsOnly = ownProp(raw, 'genuineDealsOnly') === true;
  const minStars5 = parseOptionalStars5(ownProp(raw, 'minStars5'));
  const keywords = sanitizeTokenList(
    ownProp(raw, 'keywords'),
    MAX_SHOPPING_INTENT_KEYWORDS,
    40,
    false
  );

  return {
    categorySlug,
    minPriceVnd,
    maxPriceVnd,
    minRamGb,
    minStorageGb,
    brands,
    trustedMerchantsOnly,
    genuineDealsOnly,
    minStars5,
    keywords,
  };
}

export function hasActiveShoppingIntentCriteria(
  criteria: ShoppingIntentCriteria
): boolean {
  return (
    criteria.categorySlug !== null ||
    criteria.minPriceVnd !== null ||
    criteria.maxPriceVnd !== null ||
    criteria.minRamGb !== null ||
    criteria.minStorageGb !== null ||
    criteria.brands.length > 0 ||
    criteria.trustedMerchantsOnly ||
    criteria.genuineDealsOnly ||
    criteria.minStars5 !== null ||
    criteria.keywords.length > 0
  );
}

function buildCriteriaSignature(criteria: ShoppingIntentCriteria): string {
  return JSON.stringify([
    criteria.categorySlug,
    criteria.minPriceVnd,
    criteria.maxPriceVnd,
    criteria.minRamGb,
    criteria.minStorageGb,
    [...criteria.brands].map((b) => b.toLowerCase()).sort(),
    criteria.trustedMerchantsOnly,
    criteria.genuineDealsOnly,
    criteria.minStars5,
    [...criteria.keywords].sort(),
  ]);
}

function sanitizeIsoString(raw: unknown, fallback: string): string {
  const cleaned = cleanBoundedText(raw, 64);
  if (!cleaned) return fallback;
  const ms = Date.parse(cleaned);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallback;
}

function sanitizeSavedIntentRecord(raw: unknown): SavedShoppingIntent | null {
  if (!isPlainRecord(raw)) return null;
  const rawId = cleanBoundedText(ownProp(raw, 'id'), 64);
  if (
    !rawId ||
    !SAFE_INTENT_ID_RE.test(rawId) ||
    UNSAFE_KEYS.has(rawId.toLowerCase())
  ) {
    return null;
  }
  const query = cleanBoundedText(
    ownProp(raw, 'query'),
    MAX_SHOPPING_INTENT_QUERY_LENGTH
  );
  if (!query) return null;
  const criteria = sanitizeShoppingIntentCriteriaClient(
    ownProp(raw, 'criteria')
  );
  if (!criteria || !hasActiveShoppingIntentCriteria(criteria)) return null;
  const fallbackIso = '2026-01-01T00:00:00.000Z';
  const createdAt = sanitizeIsoString(ownProp(raw, 'createdAt'), fallbackIso);
  const updatedAt = sanitizeIsoString(ownProp(raw, 'updatedAt'), createdAt);
  const rawSync = ownProp(raw, 'syncState');
  const syncState: 'local_only' | 'synced' =
    rawSync === 'synced' ? 'synced' : 'local_only';
  return {
    id: rawId,
    query,
    criteria,
    createdAt,
    updatedAt,
    syncState,
  };
}

let fallbackIntentSeq = 0;

function generateIntentId(): string {
  try {
    if (
      typeof crypto !== 'undefined' &&
      typeof crypto.randomUUID === 'function'
    ) {
      return `intent-${crypto.randomUUID().slice(0, 12)}`;
    }
    if (
      typeof crypto !== 'undefined' &&
      typeof crypto.getRandomValues === 'function'
    ) {
      const bytes = new Uint8Array(6);
      crypto.getRandomValues(bytes);
      let hex = '';
      for (let i = 0; i < bytes.length; i += 1) {
        hex += bytes[i]!.toString(16).padStart(2, '0');
      }
      return `intent-${hex}`;
    }
  } catch {
    // Fall back to deterministic timestamp and monotonic sequence counter.
  }
  fallbackIntentSeq += 1;
  return `intent-${Date.now().toString(36)}-${fallbackIntentSeq.toString(36)}`;
}

function readLocalStorageRaw(): string | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage.getItem(SHOPPING_INTENT_STORAGE_KEY);
  } catch {
    return null;
  }
}

export interface ShoppingIntentStorageWriteResult {
  readonly persisted: boolean;
  readonly items: SavedShoppingIntent[];
}

function writeLocalStorageList(list: readonly SavedShoppingIntent[]): boolean {
  let persisted = false;
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    window.localStorage.setItem(
      SHOPPING_INTENT_STORAGE_KEY,
      JSON.stringify(list)
    );
    persisted = true;
  } catch {
    return false;
  }
  try {
    if (
      typeof window !== 'undefined' &&
      typeof window.dispatchEvent === 'function' &&
      typeof CustomEvent === 'function'
    ) {
      window.dispatchEvent(new CustomEvent(SHOPPING_INTENT_EVENT_NAME));
    }
  } catch {
    // Ignore synthetic event dispatch errors after localStorage commit.
  }
  return persisted;
}

export function getSavedShoppingIntents(): SavedShoppingIntent[] {
  const raw = readLocalStorageRaw();
  const parsed = parseSafeJsonArray(raw);
  if (!parsed) return [];
  const out: SavedShoppingIntent[] = [];
  const seenIds = new Set<string>();
  iterateDenseOwnArray(parsed, MAX_INSPECTED_ARRAY_ITEMS, (entry) => {
    if (out.length >= MAX_SAVED_SHOPPING_INTENTS) return;
    const item = sanitizeSavedIntentRecord(entry);
    if (!item || seenIds.has(item.id)) return;
    seenIds.add(item.id);
    appendItem(out, item);
  });
  return out;
}

export function saveShoppingIntent(input: {
  readonly id?: string;
  readonly query: string;
  readonly criteria: ShoppingIntentCriteria;
}): ShoppingIntentStorageWriteResult {
  if (!isPlainRecord(input)) {
    return { persisted: false, items: getSavedShoppingIntents() };
  }
  const query = cleanBoundedText(
    ownProp(input, 'query'),
    MAX_SHOPPING_INTENT_QUERY_LENGTH
  );
  const criteria = sanitizeShoppingIntentCriteriaClient(
    ownProp(input, 'criteria')
  );
  if (!query || !criteria || !hasActiveShoppingIntentCriteria(criteria)) {
    return { persisted: false, items: getSavedShoppingIntents() };
  }

  const nowIso = new Date().toISOString();
  const current = getSavedShoppingIntents();
  const explicitId = cleanBoundedText(ownProp(input, 'id'), 64);
  const safeExplicitId =
    explicitId &&
    SAFE_INTENT_ID_RE.test(explicitId) &&
    !UNSAFE_KEYS.has(explicitId.toLowerCase())
      ? explicitId
      : null;

  const sig = buildCriteriaSignature(criteria);
  const normQuery = query.toLowerCase();

  let existingMatch: SavedShoppingIntent | null = null;
  const remaining: SavedShoppingIntent[] = [];
  for (let i = 0; i < current.length; i += 1) {
    const entry = current[i]!;
    const sameId = safeExplicitId !== null && entry.id === safeExplicitId;
    const sameGoal =
      safeExplicitId === null &&
      entry.query.toLowerCase() === normQuery &&
      buildCriteriaSignature(entry.criteria) === sig;
    if (!existingMatch && (sameId || sameGoal)) {
      existingMatch = entry;
    } else {
      appendItem(remaining, entry);
    }
  }

  const saved: SavedShoppingIntent = {
    id: existingMatch?.id ?? safeExplicitId ?? generateIntentId(),
    query,
    criteria,
    createdAt: existingMatch?.createdAt ?? nowIso,
    updatedAt: nowIso,
    syncState: 'local_only',
  };

  const next = [saved, ...remaining].slice(0, MAX_SAVED_SHOPPING_INTENTS);
  if (!writeLocalStorageList(next)) {
    return { persisted: false, items: current };
  }
  return { persisted: true, items: next };
}

export function removeShoppingIntent(
  id: string
): ShoppingIntentStorageWriteResult {
  const cleanId = cleanBoundedText(id, 64);
  if (!cleanId) {
    return { persisted: false, items: getSavedShoppingIntents() };
  }
  let storageReadable = false;
  try {
    if (typeof window !== 'undefined' && Boolean(window.localStorage)) {
      window.localStorage.getItem(SHOPPING_INTENT_STORAGE_KEY);
      storageReadable = true;
    }
  } catch {
    storageReadable = false;
  }
  if (!storageReadable) {
    return { persisted: false, items: [] };
  }
  const current = getSavedShoppingIntents();
  const next = current.filter((item) => item.id !== cleanId);
  if (next.length === current.length) {
    return { persisted: true, items: current };
  }
  if (!writeLocalStorageList(next)) {
    return { persisted: false, items: current };
  }
  return { persisted: true, items: next };
}

export function subscribeShoppingIntents(listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof listener !== 'function') {
    return () => {};
  }
  const onCustomChange = () => {
    listener();
  };
  const onStorage = (event: StorageEvent) => {
    if (!event.key || event.key === SHOPPING_INTENT_STORAGE_KEY) {
      listener();
    }
  };
  try {
    window.addEventListener(SHOPPING_INTENT_EVENT_NAME, onCustomChange);
    window.addEventListener('storage', onStorage);
  } catch {
    return () => {};
  }
  return () => {
    try {
      window.removeEventListener(SHOPPING_INTENT_EVENT_NAME, onCustomChange);
      window.removeEventListener('storage', onStorage);
    } catch {
      // Ignore cleanup errors.
    }
  };
}
