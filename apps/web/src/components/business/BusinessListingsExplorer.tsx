'use client';

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { BusinessIcon } from './BusinessIcon';
import {
  LISTING_KINDS,
  LISTING_RELATIONSHIP_ROLES,
  type ListingKind,
  type ListingRelationshipRole,
  type PublicBusinessListing,
} from '@/lib/business-directory';
import { listingCurrencyForCategory } from '@/lib/listing-price-currency';
import {
  formatListingPrice,
  formatNumber,
  resolveListingUnitSuffix,
  toFormatLocale,
} from '@/lib/locale-format';
import type { CanonicalCategorySlug } from '@/lib/canonical-category-slugs';
import {
  resolveEffectiveReviewCount,
  resolveMarketplaceAverageRating5,
} from '@/lib/rating-score-resolvers';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import {
  isRecordAutomatedBenchmarkOnly,
  type ExpertScoreOrigin,
} from '@/lib/expert-citations';
import { IntentLink } from '@/components/elementary/IntentLink';
import ProductImage from '@/components/elementary/ProductImage';
import RatingRoleIcon from '@/components/elementary/RatingRoleIcon';
import StarRating from '@/components/elementary/StarRating';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  BUSINESS_CANONICAL_CATEGORY_SLUGS,
  BUSINESS_EXPLORER_COPY_BY_LOCALE,
  BUSINESS_LABELS_BY_LOCALE,
  getLocalizedBusinessCategoryLabel,
  normalizeBusinessCategorySlug,
  normalizeBusinessUiLocale,
  type BusinessListingsSortKey,
  type BusinessUiLocale,
} from './business-labels';
import BusinessListingCtaLink, {
  sanitizeInternalHref,
} from './BusinessListingCtaLink';
import { isPlainRecord, safeIsArray } from '@/lib/client-guards';

export type { BusinessListingsSortKey };

export const MAX_BUSINESS_LISTINGS_QUERY_LENGTH = 100;

export const BUSINESS_LISTINGS_SORT_KEYS: readonly BusinessListingsSortKey[] =
  Object.freeze([
    'newest',
    'rating',
    'reviews',
    'price_asc',
    'price_desc',
    'name',
  ]);

export type BusinessListingRoleFilter = 'all' | ListingRelationshipRole;
export type BusinessListingKindFilter =
  'all' | ListingKind | CanonicalCategorySlug;

export interface BusinessListingsUrlState {
  readonly q: string;
  readonly role: BusinessListingRoleFilter;
  readonly kind: BusinessListingKindFilter;
  readonly sort: BusinessListingsSortKey;
}

export const DEFAULT_BUSINESS_LISTINGS_URL_STATE: BusinessListingsUrlState =
  Object.freeze({
    q: '',
    role: 'all',
    kind: 'all',
    sort: 'newest',
  });

export type BusinessListingsSearchInput =
  | string
  | URLSearchParams
  | Record<string, string | readonly string[] | undefined>
  | null
  | undefined;

export interface BusinessProfileLocationLike {
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}

export interface BusinessProfileHistoryLike {
  readonly state: unknown;
  pushState?: (
    data: unknown,
    unused: string,
    url?: string | URL | null
  ) => void;
  replaceState: (
    data: unknown,
    unused: string,
    url?: string | URL | null
  ) => void;
}

export interface BuildBusinessListingsUrlOptions {
  readonly basePath?: string;
  readonly currentSearch?: BusinessListingsSearchInput;
  readonly hash?: string;
}

export interface SyncBusinessListingsHistoryOptions {
  readonly mode?: 'push' | 'replace';
}

export type PublicBusinessListingWithMeta = PublicBusinessListing & {
  readonly price_currency?: string | null;
  readonly currency?: string | null;
  readonly price_unit?: string | null;
  readonly expert_score_10?: number | null;
  readonly expert_score_origin?: ExpertScoreOrigin | null;
};

export interface BusinessListingPriceInfo {
  readonly value: number;
  readonly currency: string;
  readonly categorySlug: CanonicalCategorySlug | null;
  readonly priceUnit: string | null;
}

export interface BusinessListingFacets {
  readonly roles: readonly {
    readonly value: ListingRelationshipRole;
    readonly count: number;
  }[];
  readonly kinds: readonly {
    readonly value: ListingKind;
    readonly count: number;
  }[];
  readonly categories: readonly {
    readonly value: CanonicalCategorySlug;
    readonly count: number;
  }[];
}

export interface BusinessListingsExplorerProps {
  readonly locale: string;
  readonly businessSlug: string;
  readonly listings: readonly PublicBusinessListingWithMeta[];
  readonly initialSearch?: BusinessListingsSearchInput;
}

const EXPLORER_URL_PARAM_KEYS = ['q', 'role', 'kind', 'sort'] as const;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const VALID_ROLE_MAP: ReadonlyMap<string, ListingRelationshipRole> = new Map(
  LISTING_RELATIONSHIP_ROLES.map((role) => [role, role])
);

const VALID_KIND_MAP: ReadonlyMap<string, ListingKind> = new Map(
  LISTING_KINDS.map((kind) => [kind, kind])
);

const SORT_ALIAS_MAP: ReadonlyMap<string, BusinessListingsSortKey> = new Map([
  ['newest', 'newest'],
  ['default', 'newest'],
  ['latest', 'newest'],
  ['rating', 'rating'],
  ['top_rated', 'rating'],
  ['highest_rated', 'rating'],
  ['reviews', 'reviews'],
  ['most_reviewed', 'reviews'],
  ['price_asc', 'price_asc'],
  ['price-asc', 'price_asc'],
  ['price_desc', 'price_desc'],
  ['price-desc', 'price_desc'],
  ['name', 'name'],
  ['az', 'name'],
  ['title', 'name'],
]);

const MAX_SEARCH_PARAMS_SCAN = 512;
const MAX_RAW_SEARCH_STRING_LENGTH = 16_384;
const MAX_RAW_QUERY_INPUT_LENGTH = 4_096;
const MAX_PARAM_VALUE_LENGTH = 256;
const MAX_URL_PART_LEN = 2_048;
const MAX_PRESERVED_PARAM_KEY_LENGTH = 256;
const MAX_PRESERVED_PARAM_VALUE_LENGTH = 2_048;
const MAX_RAW_SEGMENT_KEY_LENGTH = MAX_PRESERVED_PARAM_KEY_LENGTH * 3;
const MAX_RAW_SEGMENT_VALUE_LENGTH = MAX_RAW_QUERY_INPUT_LENGTH * 3;

const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const BIDI_AND_FORMAT_RE =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]+/g;
const HAS_CONTROL_OR_BIDI_RE =
  /[\p{Cc}\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/u;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const BUSINESS_PROFILE_PATH_RE =
  /^(?:\/(?:vi|en|cs))?\/businesses\/[a-z0-9][a-z0-9._-]{0,254}\/?$/i;
const ISO_CURRENCY_CODE_RE = /^[A-Z]{3}$/;
const COMBINING_DIACRITICS_RE = /[\u0300-\u036f]/g;
const VIETNAMESE_D_RE = /[đĐ]/g;

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function readObjectOrHostProp(obj: object, key: string): unknown {
  if (UNSAFE_KEYS.has(key)) return undefined;
  try {
    let cur: object | null = obj;
    let depth = 0;
    while (cur !== null && cur !== Object.prototype && depth < 16) {
      if (Object.hasOwn(cur, key)) {
        return (obj as Record<string, unknown>)[key];
      }
      cur = Object.getPrototypeOf(cur);
      depth += 1;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function isNativeURLSearchParams(value: unknown): value is URLSearchParams {
  if (value === null || typeof value !== 'object') return false;
  try {
    URLSearchParams.prototype.has.call(value, '');
    return true;
  } catch {
    return false;
  }
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function collectOwnStringArray(
  arr: readonly unknown[],
  maxItems: number
): string[] {
  const out: string[] = [];
  if (maxItems <= 0) return out;
  const len = Math.min(safeArrayLength(arr), maxItems);
  for (let i = 0; i < len; i += 1) {
    try {
      if (!Object.hasOwn(arr, String(i))) continue;
      const item = arr[i];
      if (typeof item === 'string') {
        out.push(item);
      }
    } catch {
      continue;
    }
  }
  return out;
}

function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function clipCodePoints(value: string, maxUnits: number): string {
  let out = '';
  for (const ch of value) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  return out;
}

function decodeQueryComponent(raw: string): string {
  const spaced = raw.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(spaced);
  } catch {
    return spaced;
  }
}

function foldForSearch(text: string): string {
  return text
    .normalize('NFD')
    .replace(COMBINING_DIACRITICS_RE, '')
    .replace(VIETNAMESE_D_RE, 'd')
    .toLowerCase();
}

function cleanToken(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  if (raw.length === 0 || raw.length > MAX_PARAM_VALUE_LENGTH) return '';
  if (HAS_LONE_SURROGATE_RE.test(raw)) return '';
  return raw
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(CONTROL_CHAR_RE, '')
    .trim()
    .toLowerCase();
}

/**
 * Sanitizes and bounds a business profile listing search query.
 */
export function sanitizeBusinessListingsQuery(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const bounded =
    raw.length > MAX_RAW_QUERY_INPUT_LENGTH
      ? truncateUtf16Safe(raw, MAX_RAW_QUERY_INPUT_LENGTH)
      : raw;
  const cleaned = bounded
    .replace(LONE_SURROGATE_RE, '')
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return clipCodePoints(cleaned, MAX_BUSINESS_LISTINGS_QUERY_LENGTH).trim();
}

export function sanitizeBusinessListingRoleFilter(
  raw: unknown
): BusinessListingRoleFilter {
  const token = cleanToken(raw);
  if (!token || token === 'all' || UNSAFE_KEYS.has(token)) return 'all';
  return VALID_ROLE_MAP.get(token) ?? 'all';
}

export function sanitizeBusinessListingKindFilter(
  raw: unknown
): BusinessListingKindFilter {
  const token = cleanToken(raw);
  if (!token || token === 'all' || UNSAFE_KEYS.has(token)) return 'all';
  const kind = VALID_KIND_MAP.get(token);
  if (kind) return kind;
  const canonicalCategory = normalizeBusinessCategorySlug(token);
  return canonicalCategory ?? 'all';
}

export function sanitizeBusinessListingsSort(
  raw: unknown
): BusinessListingsSortKey {
  const token = cleanToken(raw);
  if (!token || UNSAFE_KEYS.has(token)) return 'newest';
  return SORT_ALIAS_MAP.get(token) ?? 'newest';
}

export function normalizeBusinessListingsUrlState(
  input:
    Partial<Record<keyof BusinessListingsUrlState, unknown>> | null | undefined
): BusinessListingsUrlState {
  if (!input || typeof input !== 'object') {
    return DEFAULT_BUSINESS_LISTINGS_URL_STATE;
  }
  const q = sanitizeBusinessListingsQuery(
    ownProp(input as Record<string, unknown>, 'q')
  );
  const role = sanitizeBusinessListingRoleFilter(
    ownProp(input as Record<string, unknown>, 'role')
  );
  const kind = sanitizeBusinessListingKindFilter(
    ownProp(input as Record<string, unknown>, 'kind')
  );
  const sort = sanitizeBusinessListingsSort(
    ownProp(input as Record<string, unknown>, 'sort')
  );
  if (q === '' && role === 'all' && kind === 'all' && sort === 'newest') {
    return DEFAULT_BUSINESS_LISTINGS_URL_STATE;
  }
  return { q, role, kind, sort };
}

export function isDefaultBusinessListingsUrlState(
  state: BusinessListingsUrlState
): boolean {
  return (
    state.q === '' &&
    state.role === 'all' &&
    state.kind === 'all' &&
    state.sort === 'newest'
  );
}

function readFirstSearchParams(search: unknown): {
  keysPresent: Set<string>;
  q?: string;
  role?: string;
  kind?: string;
  sort?: string;
} {
  const keysPresent = new Set<string>();
  const result: {
    keysPresent: Set<string>;
    q?: string;
    role?: string;
    kind?: string;
    sort?: string;
  } = { keysPresent };
  if (search === null || search === undefined) return result;

  const accept = (key: string, value: string) => {
    if (key === 'q') {
      keysPresent.add('q');
      if (result.q === undefined) result.q = value;
    } else if (key === 'role') {
      keysPresent.add('role');
      if (result.role === undefined) result.role = value;
    } else if (key === 'kind') {
      keysPresent.add('kind');
      if (result.kind === undefined) result.kind = value;
    } else if (key === 'sort') {
      keysPresent.add('sort');
      if (result.sort === undefined) result.sort = value;
    }
  };

  if (typeof search === 'string') {
    if (search.length === 0) return result;
    const scanEnd = Math.min(search.length, MAX_RAW_SEARCH_STRING_LENGTH);
    let start = search.startsWith('?') ? 1 : 0;
    let count = 0;
    while (start < scanEnd && count < MAX_SEARCH_PARAMS_SCAN) {
      const ampIdx = search.indexOf('&', start);
      const end = ampIdx === -1 || ampIdx > scanEnd ? scanEnd : ampIdx;
      count += 1;
      if (end > start) {
        const eqIdx = search.indexOf('=', start);
        const keyEnd = eqIdx === -1 || eqIdx >= end ? end : eqIdx;
        const rawKeyLen = keyEnd - start;
        const valStart = keyEnd < end ? keyEnd + 1 : end;
        const rawValLen = end - valStart;
        if (rawKeyLen > 0 && rawKeyLen <= MAX_RAW_SEGMENT_KEY_LENGTH) {
          const key = decodeQueryComponent(search.slice(start, keyEnd));
          if (
            key === 'q' ||
            key === 'role' ||
            key === 'kind' ||
            key === 'sort'
          ) {
            if (rawValLen <= MAX_RAW_SEGMENT_VALUE_LENGTH) {
              const value = decodeQueryComponent(search.slice(valStart, end));
              accept(key, value);
            } else if (key === 'q') {
              const clamped = decodeQueryComponent(
                search.slice(valStart, valStart + MAX_RAW_SEGMENT_VALUE_LENGTH)
              );
              accept('q', clamped);
            } else {
              // Oversized enum param fails closed and prevents duplicate override.
              accept(key, '');
            }
          }
        }
      }
      if (ampIdx === -1 || ampIdx >= scanEnd) break;
      start = ampIdx + 1;
    }
    return result;
  }

  if (isNativeURLSearchParams(search)) {
    try {
      let count = 0;
      for (const [key, value] of URLSearchParams.prototype.entries.call(
        search
      )) {
        if (count >= MAX_SEARCH_PARAMS_SCAN) break;
        count += 1;
        accept(key, value);
      }
    } catch {
      return { keysPresent: new Set<string>() };
    }
    return result;
  }

  if (isPlainRecord(search)) {
    for (const key of EXPLORER_URL_PARAM_KEYS) {
      const rawVal = ownProp(search, key);
      if (typeof rawVal === 'string') {
        accept(key, rawVal);
      } else if (safeIsArray(rawVal)) {
        const len = safeArrayLength(rawVal);
        if (len === 0) {
          keysPresent.add(key);
        } else {
          const items = collectOwnStringArray(rawVal, 1);
          if (items.length > 0) {
            accept(key, items[0]!);
          } else {
            keysPresent.add(key);
          }
        }
      }
    }
  }

  return result;
}

export function hasBusinessListingsUrlParams(
  search: BusinessListingsSearchInput
): boolean {
  return readFirstSearchParams(search).keysPresent.size > 0;
}

export function parseBusinessListingsUrlState(
  search: BusinessListingsSearchInput
): BusinessListingsUrlState {
  const raw = readFirstSearchParams(search);
  return normalizeBusinessListingsUrlState(raw);
}

function toPreservedSearchParams(search: unknown): URLSearchParams {
  const params = new URLSearchParams();
  if (search === null || search === undefined) return params;

  const appendSafe = (key: string, value: string) => {
    if (
      key.length === 0 ||
      key.length > MAX_PRESERVED_PARAM_KEY_LENGTH ||
      value.length > MAX_PRESERVED_PARAM_VALUE_LENGTH ||
      UNSAFE_KEYS.has(key) ||
      HAS_LONE_SURROGATE_RE.test(key) ||
      HAS_LONE_SURROGATE_RE.test(value)
    ) {
      return;
    }
    URLSearchParams.prototype.append.call(params, key, value);
  };

  if (typeof search === 'string') {
    if (search.length === 0) return params;
    const scanEnd = Math.min(search.length, MAX_RAW_SEARCH_STRING_LENGTH);
    let start = search.startsWith('?') ? 1 : 0;
    let count = 0;
    while (start < scanEnd && count < MAX_SEARCH_PARAMS_SCAN) {
      const ampIdx = search.indexOf('&', start);
      const end = ampIdx === -1 || ampIdx > scanEnd ? scanEnd : ampIdx;
      count += 1;
      if (end > start) {
        const eqIdx = search.indexOf('=', start);
        const keyEnd = eqIdx === -1 || eqIdx >= end ? end : eqIdx;
        const rawKeyLen = keyEnd - start;
        const valStart = keyEnd < end ? keyEnd + 1 : end;
        const rawValLen = end - valStart;
        if (
          rawKeyLen > 0 &&
          rawKeyLen <= MAX_RAW_SEGMENT_KEY_LENGTH &&
          rawValLen <= MAX_PRESERVED_PARAM_VALUE_LENGTH * 3
        ) {
          const key = decodeQueryComponent(search.slice(start, keyEnd));
          const value = decodeQueryComponent(search.slice(valStart, end));
          appendSafe(key, value);
        }
      }
      if (ampIdx === -1 || ampIdx >= scanEnd) break;
      start = ampIdx + 1;
    }
    return params;
  }

  if (isNativeURLSearchParams(search)) {
    try {
      let count = 0;
      for (const [key, value] of URLSearchParams.prototype.entries.call(
        search
      )) {
        if (count >= MAX_SEARCH_PARAMS_SCAN) break;
        appendSafe(key, value);
        count += 1;
      }
    } catch {
      return new URLSearchParams();
    }
    return params;
  }

  if (isPlainRecord(search)) {
    let keys: string[];
    try {
      keys = Object.keys(search);
    } catch {
      return params;
    }
    const maxKeys = Math.min(keys.length, MAX_SEARCH_PARAMS_SCAN);
    let count = 0;
    for (let i = 0; i < maxKeys && count < MAX_SEARCH_PARAMS_SCAN; i += 1) {
      const key = keys[i]!;
      if (
        key.length > MAX_PRESERVED_PARAM_KEY_LENGTH ||
        UNSAFE_KEYS.has(key) ||
        HAS_LONE_SURROGATE_RE.test(key)
      ) {
        continue;
      }
      const rawVal = ownProp(search, key);
      if (typeof rawVal === 'string') {
        appendSafe(key, rawVal);
        count += 1;
      } else if (safeIsArray(rawVal)) {
        const items = collectOwnStringArray(
          rawVal,
          MAX_SEARCH_PARAMS_SCAN - count
        );
        for (
          let j = 0;
          j < items.length && count < MAX_SEARCH_PARAMS_SCAN;
          j += 1
        ) {
          appendSafe(key, items[j]!);
          count += 1;
        }
      }
    }
  }

  return params;
}

export function mergeBusinessListingsSearchParams(
  currentSearch: BusinessListingsSearchInput,
  state: BusinessListingsUrlState
): URLSearchParams {
  const normalized = normalizeBusinessListingsUrlState(state);
  const params = toPreservedSearchParams(currentSearch);
  for (const key of EXPLORER_URL_PARAM_KEYS) {
    URLSearchParams.prototype.delete.call(params, key);
  }
  if (normalized.q) {
    URLSearchParams.prototype.set.call(params, 'q', normalized.q);
  }
  if (normalized.role !== 'all') {
    URLSearchParams.prototype.set.call(params, 'role', normalized.role);
  }
  if (normalized.kind !== 'all') {
    URLSearchParams.prototype.set.call(params, 'kind', normalized.kind);
  }
  if (normalized.sort !== 'newest') {
    URLSearchParams.prototype.set.call(params, 'sort', normalized.sort);
  }
  return params;
}

export function isBusinessProfilePathname(pathname: unknown): boolean {
  if (typeof pathname !== 'string') return false;
  if (pathname.length === 0 || pathname.length > MAX_URL_PART_LEN) return false;
  if (
    pathname.includes('//') ||
    pathname.includes('..') ||
    pathname.includes('\\') ||
    HAS_CONTROL_OR_BIDI_RE.test(pathname) ||
    HAS_LONE_SURROGATE_RE.test(pathname)
  ) {
    return false;
  }
  return BUSINESS_PROFILE_PATH_RE.test(pathname);
}

function sanitizeSafeHash(hash: unknown): string {
  if (typeof hash !== 'string') return '';
  if (
    hash.length === 0 ||
    hash.length > MAX_URL_PART_LEN ||
    !hash.startsWith('#') ||
    HAS_CONTROL_OR_BIDI_RE.test(hash) ||
    HAS_LONE_SURROGATE_RE.test(hash)
  ) {
    return '';
  }
  return hash;
}

export function buildBusinessListingsHref(
  state: BusinessListingsUrlState,
  options: BuildBusinessListingsUrlOptions = {}
): string {
  const safeOptions = isPlainRecord(options) ? options : null;
  const rawBasePath = safeOptions
    ? ownProp(safeOptions, 'basePath')
    : undefined;
  const rawCurrentSearch = safeOptions
    ? (ownProp(safeOptions, 'currentSearch') as BusinessListingsSearchInput)
    : undefined;
  const rawHash = safeOptions ? ownProp(safeOptions, 'hash') : undefined;
  const basePath =
    typeof rawBasePath === 'string' && isBusinessProfilePathname(rawBasePath)
      ? rawBasePath
      : '/businesses';
  const params = mergeBusinessListingsSearchParams(rawCurrentSearch, state);
  const query = URLSearchParams.prototype.toString.call(params);
  const hash = sanitizeSafeHash(rawHash);
  return `${basePath}${query ? `?${query}` : ''}${hash}`;
}

export function syncBusinessListingsHistory(
  location: BusinessProfileLocationLike,
  history: BusinessProfileHistoryLike,
  state: BusinessListingsUrlState,
  options: SyncBusinessListingsHistoryOptions = {}
): boolean {
  if (
    !location ||
    typeof location !== 'object' ||
    safeIsArray(location) ||
    !history ||
    typeof history !== 'object' ||
    safeIsArray(history)
  ) {
    return false;
  }
  const pathname = readObjectOrHostProp(location, 'pathname');
  if (typeof pathname !== 'string' || !isBusinessProfilePathname(pathname)) {
    return false;
  }
  const rawSearch = readObjectOrHostProp(location, 'search');
  const currentSearch = typeof rawSearch === 'string' ? rawSearch : '';
  const normalizedState = normalizeBusinessListingsUrlState(state);
  if (
    currentSearch !== '?' &&
    !hasBusinessListingsUrlParams(currentSearch) &&
    isDefaultBusinessListingsUrlState(normalizedState)
  ) {
    return false;
  }
  const rawHash = readObjectOrHostProp(location, 'hash');
  const hash = sanitizeSafeHash(rawHash);
  const nextUrl = buildBusinessListingsHref(normalizedState, {
    basePath: pathname,
    currentSearch,
    hash,
  });
  const currentUrl = `${pathname}${currentSearch}${hash}`;
  if (nextUrl === currentUrl) {
    return false;
  }
  const safeOptions = isPlainRecord(options) ? options : null;
  const rawMode = safeOptions ? ownProp(safeOptions, 'mode') : undefined;
  const mode = rawMode === 'replace' ? 'replace' : 'push';
  const historyState = readObjectOrHostProp(history, 'state') ?? null;
  const pushFn = readObjectOrHostProp(history, 'pushState');
  const replaceFn = readObjectOrHostProp(history, 'replaceState');
  try {
    if (mode === 'push' && typeof pushFn === 'function') {
      (
        pushFn as (
          data: unknown,
          unused: string,
          url?: string | URL | null
        ) => void
      ).call(history, historyState, '', nextUrl);
      return true;
    }
    if (typeof replaceFn === 'function') {
      (
        replaceFn as (
          data: unknown,
          unused: string,
          url?: string | URL | null
        ) => void
      ).call(history, historyState, '', nextUrl);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function resolveListingDisplayName(
  listing: Pick<PublicBusinessListing, 'public_href' | 'item_name' | 'title'>
): string {
  return listing.public_href
    ? (listing.item_name ?? listing.title)
    : listing.title;
}

export function resolveListingCategorySlug(
  listing: Pick<PublicBusinessListing, 'item_category_slug' | 'category_slug'>
): CanonicalCategorySlug | null {
  return (
    normalizeBusinessCategorySlug(listing.item_category_slug) ??
    normalizeBusinessCategorySlug(listing.category_slug)
  );
}

export function resolveListingEffectiveRating(
  listing: Pick<
    PublicBusinessListing,
    | 'user_rating_weighted'
    | 'average_rating'
    | 'authentic_review_count'
    | 'total_reviews'
  >
): number | null {
  if (
    typeof listing.user_rating_weighted === 'number' &&
    Number.isFinite(listing.user_rating_weighted) &&
    listing.user_rating_weighted > 0
  ) {
    return listing.user_rating_weighted;
  }
  const avg = resolveMarketplaceAverageRating5(listing);
  return avg > 0 ? avg : null;
}

export function resolveListingEffectiveReviewCount(
  listing: Pick<
    PublicBusinessListing,
    'authentic_review_count' | 'total_reviews'
  >
): number {
  return resolveEffectiveReviewCount(listing);
}

function normalizeExplicitCurrency(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(LONE_SURROGATE_RE, '')
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(CONTROL_CHAR_RE, '')
    .trim()
    .toUpperCase();
  if (cleaned === 'PCT') return 'PCT';
  if (ISO_CURRENCY_CODE_RE.test(cleaned)) return cleaned;
  return null;
}

/**
 * Resolves the effective numeric price/rate and currency for a business listing,
 * handling `bank-savings` percentage rates (`PCT`), explicit non-VND ISO
 * currencies (`USD`, `EUR`, `CZK`, etc.), and standard `VND` amounts.
 */
export function resolveBusinessListingPriceInfo(
  listing: PublicBusinessListingWithMeta
): BusinessListingPriceInfo | null {
  const categorySlug = resolveListingCategorySlug(listing);
  const minPrice =
    typeof listing.min_price === 'number' &&
    Number.isFinite(listing.min_price) &&
    listing.min_price > 0
      ? listing.min_price
      : null;
  const fallbackPrice =
    typeof listing.price_vnd === 'number' &&
    Number.isFinite(listing.price_vnd) &&
    listing.price_vnd > 0
      ? listing.price_vnd
      : null;

  const value = minPrice ?? fallbackPrice;
  if (value === null) return null;

  const listingRecord = listing as unknown as Record<string, unknown>;
  const explicitCurrency =
    normalizeExplicitCurrency(ownProp(listingRecord, 'price_currency')) ??
    normalizeExplicitCurrency(ownProp(listingRecord, 'currency'));
  const categoryDefaultCurrency = listingCurrencyForCategory(categorySlug);

  let currency: string;
  if (explicitCurrency) {
    currency = explicitCurrency;
  } else if (minPrice !== null) {
    currency = categoryDefaultCurrency;
  } else if (categoryDefaultCurrency === 'PCT' && value <= 100) {
    currency = 'PCT';
  } else {
    currency = 'VND';
  }

  const rawPriceUnit = ownProp(listingRecord, 'price_unit');
  const priceUnit =
    typeof rawPriceUnit === 'string' && rawPriceUnit.trim()
      ? rawPriceUnit.trim()
      : null;

  return {
    value,
    currency,
    categorySlug,
    priceUnit,
  };
}

const INTL_LOCALE_BY_FORMAT_LOCALE: Readonly<Record<BusinessUiLocale, string>> =
  Object.freeze({
    vi: 'vi-VN',
    en: 'en-US',
  });

/**
 * Formats a business listing's price or interest rate cleanly for `vi` and `en`
 * without forcing `formatPriceVnd()` on `bank-savings` percentages
 * or non-VND currencies.
 */
export function formatBusinessListingPrice(
  listing: PublicBusinessListingWithMeta,
  locale: string
): string {
  const info = resolveBusinessListingPriceInfo(listing);
  if (!info) return '';

  const formatLoc = toFormatLocale(locale);
  if (info.currency === 'PCT' || info.currency === 'VND') {
    return formatListingPrice(info.value, info.currency, formatLoc, {
      categorySlug: info.categorySlug,
      priceUnit: info.priceUnit,
    });
  }

  const suffix = resolveListingUnitSuffix(
    'VND',
    info.categorySlug,
    formatLoc,
    info.priceUnit
  );
  const scaled = Math.round(info.value * 100) / 100;
  const rounded = Number.isFinite(scaled) ? scaled : info.value;
  const hasFraction = Math.abs(rounded - Math.trunc(rounded)) > 1e-9;
  const intlLocale = INTL_LOCALE_BY_FORMAT_LOCALE[formatLoc];

  try {
    const formatted = new Intl.NumberFormat(intlLocale, {
      style: 'currency',
      currency: info.currency,
      minimumFractionDigits: hasFraction ? 2 : 0,
      maximumFractionDigits: 2,
    }).format(rounded);
    return `${formatted}${suffix}`;
  } catch {
    return `${formatNumber(rounded, formatLoc)} ${info.currency}${suffix}`;
  }
}

export function buildBusinessListingFacets(
  listings: readonly PublicBusinessListingWithMeta[],
  activeState: BusinessListingsUrlState
): BusinessListingFacets {
  const roleCounts = new Map<ListingRelationshipRole, number>();
  const kindCounts = new Map<ListingKind, number>();
  const categoryCounts = new Map<CanonicalCategorySlug, number>();

  for (const listing of listings) {
    roleCounts.set(
      listing.relationship_role,
      (roleCounts.get(listing.relationship_role) ?? 0) + 1
    );
    kindCounts.set(
      listing.listing_kind,
      (kindCounts.get(listing.listing_kind) ?? 0) + 1
    );
    const canonicalCat = resolveListingCategorySlug(listing);
    if (canonicalCat) {
      categoryCounts.set(
        canonicalCat,
        (categoryCounts.get(canonicalCat) ?? 0) + 1
      );
    }
  }

  const roles: Array<{
    readonly value: ListingRelationshipRole;
    readonly count: number;
  }> = [];
  for (const role of LISTING_RELATIONSHIP_ROLES) {
    const count = roleCounts.get(role) ?? 0;
    if (count > 0 || activeState.role === role) {
      roles.push({ value: role, count });
    }
  }

  const kinds: Array<{ readonly value: ListingKind; readonly count: number }> =
    [];
  for (const kind of LISTING_KINDS) {
    const count = kindCounts.get(kind) ?? 0;
    if (count > 0 || activeState.kind === kind) {
      kinds.push({ value: kind, count });
    }
  }

  const categories: Array<{
    readonly value: CanonicalCategorySlug;
    readonly count: number;
  }> = [];
  for (const slug of BUSINESS_CANONICAL_CATEGORY_SLUGS) {
    const count = categoryCounts.get(slug) ?? 0;
    if (count > 0 || activeState.kind === slug) {
      categories.push({ value: slug, count });
    }
  }

  return { roles, kinds, categories };
}

function parseTimestampMs(iso: string | null | undefined): number {
  if (typeof iso !== 'string' || !iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function currencySortRank(currency: string): number {
  if (currency === 'VND') return 0;
  if (currency === 'PCT') return 1;
  return 2;
}

export function filterAndSortBusinessListings(
  listings: readonly PublicBusinessListingWithMeta[],
  state: BusinessListingsUrlState,
  locale: string
): readonly PublicBusinessListingWithMeta[] {
  const normalized = normalizeBusinessListingsUrlState(state);
  const lang = normalizeBusinessUiLocale(locale);
  const labels = BUSINESS_LABELS_BY_LOCALE[lang];
  const foldedQuery = normalized.q ? foldForSearch(normalized.q) : '';

  const filtered = listings
    .map((listing, index) => ({ listing, index }))
    .filter(({ listing }) => {
      if (
        normalized.role !== 'all' &&
        listing.relationship_role !== normalized.role
      ) {
        return false;
      }

      if (normalized.kind !== 'all') {
        if (VALID_KIND_MAP.has(normalized.kind)) {
          if (listing.listing_kind !== normalized.kind) return false;
        } else {
          const catSlug = resolveListingCategorySlug(listing);
          if (catSlug !== normalized.kind) return false;
        }
      }

      if (foldedQuery) {
        const displayName = resolveListingDisplayName(listing);
        const catSlug = resolveListingCategorySlug(listing);
        const catLabel = catSlug
          ? (getLocalizedBusinessCategoryLabel(catSlug, lang) ?? '')
          : '';
        const roleLabel = labels.relationshipRoles[listing.relationship_role];
        const kindLabel = labels.listingKinds[listing.listing_kind];
        const haystack = foldForSearch(
          [
            displayName,
            listing.title,
            listing.summary ?? '',
            listing.address ?? '',
            listing.province ?? '',
            catLabel,
            catSlug ?? '',
            roleLabel,
            kindLabel,
          ].join(' ')
        );
        if (!haystack.includes(foldedQuery)) {
          return false;
        }
      }

      return true;
    });

  const intlLocale = INTL_LOCALE_BY_FORMAT_LOCALE[lang];

  filtered.sort((a, b) => {
    if (normalized.sort === 'newest') {
      const diff =
        parseTimestampMs(b.listing.created_at) -
        parseTimestampMs(a.listing.created_at);
      return diff !== 0 ? diff : a.index - b.index;
    }

    if (normalized.sort === 'rating') {
      const ratingA = resolveListingEffectiveRating(a.listing);
      const ratingB = resolveListingEffectiveRating(b.listing);
      if (ratingA !== null && ratingB === null) return -1;
      if (ratingA === null && ratingB !== null) return 1;
      if (ratingA !== null && ratingB !== null && ratingB !== ratingA) {
        return ratingB - ratingA;
      }
      const reviewsDiff =
        resolveListingEffectiveReviewCount(b.listing) -
        resolveListingEffectiveReviewCount(a.listing);
      if (reviewsDiff !== 0) return reviewsDiff;
      return a.index - b.index;
    }

    if (normalized.sort === 'reviews') {
      const reviewsDiff =
        resolveListingEffectiveReviewCount(b.listing) -
        resolveListingEffectiveReviewCount(a.listing);
      if (reviewsDiff !== 0) return reviewsDiff;
      const ratingA = resolveListingEffectiveRating(a.listing) ?? 0;
      const ratingB = resolveListingEffectiveRating(b.listing) ?? 0;
      if (ratingB !== ratingA) return ratingB - ratingA;
      return a.index - b.index;
    }

    if (normalized.sort === 'price_asc' || normalized.sort === 'price_desc') {
      const priceA = resolveBusinessListingPriceInfo(a.listing);
      const priceB = resolveBusinessListingPriceInfo(b.listing);
      if (priceA !== null && priceB === null) return -1;
      if (priceA === null && priceB !== null) return 1;
      if (priceA !== null && priceB !== null) {
        if (priceA.currency !== priceB.currency) {
          const rankDiff =
            currencySortRank(priceA.currency) -
            currencySortRank(priceB.currency);
          if (rankDiff !== 0) return rankDiff;
          return priceA.currency < priceB.currency ? -1 : 1;
        }
        const diff =
          normalized.sort === 'price_asc'
            ? priceA.value - priceB.value
            : priceB.value - priceA.value;
        if (diff !== 0) return diff;
      }
      return a.index - b.index;
    }

    if (normalized.sort === 'name') {
      const nameA = resolveListingDisplayName(a.listing);
      const nameB = resolveListingDisplayName(b.listing);
      const cmp = nameA.localeCompare(nameB, intlLocale, {
        sensitivity: 'base',
      });
      return cmp !== 0 ? cmp : a.index - b.index;
    }

    return a.index - b.index;
  });

  return filtered.map((entry) => entry.listing);
}

export default function BusinessListingsExplorer({
  locale,
  businessSlug,
  listings,
  initialSearch,
}: BusinessListingsExplorerProps) {
  const lang = normalizeBusinessUiLocale(locale);
  const copy = BUSINESS_EXPLORER_COPY_BY_LOCALE[lang];
  const labels = BUSINESS_LABELS_BY_LOCALE[lang];
  const searchInputId = useId();

  const initialUrlState = parseBusinessListingsUrlState(initialSearch);

  const [query, setQuery] = useState(() => initialUrlState.q);
  const [activeRole, setActiveRole] = useState<BusinessListingRoleFilter>(
    () => initialUrlState.role
  );
  const [activeKind, setActiveKind] = useState<BusinessListingKindFilter>(
    () => initialUrlState.kind
  );
  const [activeSort, setActiveSort] = useState<BusinessListingsSortKey>(
    () => initialUrlState.sort
  );

  const committedStateRef = useRef<BusinessListingsUrlState>(initialUrlState);
  const prevBusinessSlugRef = useRef(businessSlug);
  const queryTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearQueryTimeout = useCallback(() => {
    if (queryTimeoutRef.current !== null) {
      clearTimeout(queryTimeoutRef.current);
      queryTimeoutRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearQueryTimeout();
    };
  }, [clearQueryTimeout]);

  const syncUrlState = useCallback(
    (
      nextState: BusinessListingsUrlState,
      mode: 'push' | 'replace' = 'push'
    ) => {
      if (typeof window === 'undefined') return;
      try {
        syncBusinessListingsHistory(
          window.location,
          window.history,
          nextState,
          { mode }
        );
      } catch {
        // Ignore history errors in restricted browser environments.
      }
    },
    []
  );

  // Re-initialize from live window.location.search on mount or when navigating
  // between different business profiles, keeping /businesses/[slug] statically cached.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    clearQueryTimeout();
    const slugChanged = prevBusinessSlugRef.current !== businessSlug;
    prevBusinessSlugRef.current = businessSlug;
    try {
      if (!isBusinessProfilePathname(window.location.pathname)) {
        return;
      }
      const liveState = parseBusinessListingsUrlState(window.location.search);
      const current = committedStateRef.current;
      if (
        slugChanged ||
        liveState.q !== current.q ||
        liveState.role !== current.role ||
        liveState.kind !== current.kind ||
        liveState.sort !== current.sort
      ) {
        committedStateRef.current = liveState;
        setQuery(liveState.q);
        setActiveRole(liveState.role);
        setActiveKind(liveState.kind);
        setActiveSort(liveState.sort);
      }
      syncUrlState(liveState, 'replace');
    } catch {
      // Ignore restricted location access.
    }
    return () => {
      clearQueryTimeout();
    };
  }, [businessSlug, clearQueryTimeout, syncUrlState]);

  // Keep explorer filters and sort synced on browser Back/Forward navigation.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handlePopState = () => {
      clearQueryTimeout();
      try {
        if (!isBusinessProfilePathname(window.location.pathname)) {
          return;
        }
        const parsed = parseBusinessListingsUrlState(window.location.search);
        committedStateRef.current = parsed;
        setQuery(parsed.q);
        setActiveRole(parsed.role);
        setActiveKind(parsed.kind);
        setActiveSort(parsed.sort);
      } catch {
        // Ignore restricted location access on popstate.
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => {
      clearQueryTimeout();
      window.removeEventListener('popstate', handlePopState);
    };
  }, [clearQueryTimeout]);

  const activeState: BusinessListingsUrlState = useMemo(
    () =>
      normalizeBusinessListingsUrlState({
        q: query,
        role: activeRole,
        kind: activeKind,
        sort: activeSort,
      }),
    [query, activeRole, activeKind, activeSort]
  );

  const facets = useMemo(
    () => buildBusinessListingFacets(listings, activeState),
    [listings, activeState]
  );

  const filteredListings = useMemo(
    () => filterAndSortBusinessListings(listings, activeState, lang),
    [listings, activeState, lang]
  );

  const hasActiveFilters = !isDefaultBusinessListingsUrlState(activeState);

  const commitState = useCallback(
    (next: BusinessListingsUrlState, mode: 'push' | 'replace' = 'push') => {
      const normalized = normalizeBusinessListingsUrlState(next);
      committedStateRef.current = normalized;
      syncUrlState(normalized, mode);
    },
    [syncUrlState]
  );

  const handleQueryChange = (rawValue: string) => {
    setQuery(rawValue);
    clearQueryTimeout();
    const nextState: BusinessListingsUrlState = {
      q: rawValue,
      role: activeRole,
      kind: activeKind,
      sort: activeSort,
    };
    if (rawValue.trim().length === 0) {
      commitState(nextState, 'replace');
      return;
    }
    queryTimeoutRef.current = setTimeout(() => {
      queryTimeoutRef.current = null;
      commitState(nextState, 'replace');
    }, 250);
  };

  const handleSearchSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    clearQueryTimeout();
    const cleaned = sanitizeBusinessListingsQuery(query);
    setQuery(cleaned);
    commitState(
      {
        q: cleaned,
        role: activeRole,
        kind: activeKind,
        sort: activeSort,
      },
      'push'
    );
  };

  const handleClearQuery = () => {
    clearQueryTimeout();
    setQuery('');
    commitState(
      {
        q: '',
        role: activeRole,
        kind: activeKind,
        sort: activeSort,
      },
      'push'
    );
  };

  const handleSelectRole = (nextRole: BusinessListingRoleFilter) => {
    clearQueryTimeout();
    const safeRole = sanitizeBusinessListingRoleFilter(nextRole);
    setActiveRole(safeRole);
    commitState(
      {
        q: sanitizeBusinessListingsQuery(query),
        role: safeRole,
        kind: activeKind,
        sort: activeSort,
      },
      'push'
    );
  };

  const handleSelectKind = (nextKind: BusinessListingKindFilter) => {
    clearQueryTimeout();
    const safeKind = sanitizeBusinessListingKindFilter(nextKind);
    setActiveKind(safeKind);
    commitState(
      {
        q: sanitizeBusinessListingsQuery(query),
        role: activeRole,
        kind: safeKind,
        sort: activeSort,
      },
      'push'
    );
  };

  const handleSelectSort = (nextSort: BusinessListingsSortKey) => {
    clearQueryTimeout();
    const safeSort = sanitizeBusinessListingsSort(nextSort);
    setActiveSort(safeSort);
    commitState(
      {
        q: sanitizeBusinessListingsQuery(query),
        role: activeRole,
        kind: activeKind,
        sort: safeSort,
      },
      'push'
    );
  };

  const handleResetFilters = () => {
    clearQueryTimeout();
    setQuery('');
    setActiveRole('all');
    setActiveKind('all');
    setActiveSort('newest');
    commitState(DEFAULT_BUSINESS_LISTINGS_URL_STATE, 'push');
  };

  return (
    <div
      className="flex flex-col gap-[14px]"
      data-testid="business-listings-explorer"
      data-business-slug={businessSlug}
    >
      <div className="flex flex-wrap items-center justify-between gap-[8px]">
        <h2 className="m-[0px] flex items-center gap-[8px] text-[1.25rem] font-bold text-fg-primary">
          <BusinessIcon
            name="layers"
            aria-hidden="true"
            className="text-ink-primary"
          />
          <span>{copy.relatedItemsHeading}</span>
        </h2>
        <Badge variant="secondary">
          {copy.relatedItemsCount(listings.length)}
        </Badge>
      </div>

      {listings.length === 0 ? (
        <Card className="border-[1px] border-solid border-border-subtle">
          <CardContent className="py-[32px] text-center text-[14px] text-fg-secondary">
            {copy.emptyListings}
          </CardContent>
        </Card>
      ) : (
        <>
          <Card
            className="border-[1px] border-solid border-border-subtle"
            data-testid="business-listings-explorer-controls"
          >
            <CardContent className="flex flex-col gap-[14px] p-[16px] sm:p-[20px]">
              <search aria-label={copy.searchLabel}>
                <form
                  onSubmit={handleSearchSubmit}
                  className="flex flex-col gap-[10px] sm:flex-row sm:items-end"
                  data-testid="business-listings-search-form"
                >
                  <div className="flex flex-1 flex-col gap-[6px]">
                    <label
                      htmlFor={searchInputId}
                      className="text-[13px] font-semibold text-fg-primary"
                    >
                      {copy.searchLabel}
                    </label>
                    <div className="relative flex items-center">
                      <Input
                        id={searchInputId}
                        name="q"
                        type="search"
                        value={query}
                        onChange={(event) =>
                          handleQueryChange(event.target.value)
                        }
                        placeholder={copy.searchPlaceholder}
                        maxLength={MAX_BUSINESS_LISTINGS_QUERY_LENGTH}
                        autoCorrect="off"
                        autoCapitalize="none"
                        spellCheck={false}
                        enterKeyHint="search"
                        className="min-h-[44px] pr-[48px] sm:min-h-10 sm:pr-[40px]"
                        data-testid="business-listings-search-input"
                      />
                      {query.trim().length > 0 && (
                        <button
                          type="button"
                          onClick={handleClearQuery}
                          aria-label={copy.clearSearchAria}
                          className="absolute right-[0px] inline-flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center rounded-[6px] bg-[transparent] text-fg-secondary hover:bg-elevated hover:text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:right-[8px] sm:h-7 sm:w-7 sm:min-h-0 sm:min-w-0"
                          data-testid="business-listings-clear-search"
                        >
                          <BusinessIcon name="x" aria-hidden="true" size={18} />
                        </button>
                      )}
                    </div>
                  </div>
                  <Button
                    type="submit"
                    variant="primary"
                    size="sm"
                    className="min-h-[44px] shrink-0 px-[16px] sm:h-10 sm:min-h-10"
                    data-testid="business-listings-search-submit"
                  >
                    <BusinessIcon name="search" aria-hidden="true" />
                    <span>{copy.searchSubmit}</span>
                  </Button>
                </form>
              </search>

              {/* Role filters */}
              <div className="flex flex-col gap-[6px]">
                <span className="text-[12px] font-semibold text-fg-secondary">
                  {copy.roleFilterLabel}
                </span>
                <div
                  className="flex flex-wrap items-center gap-[6px]"
                  role="group"
                  aria-label={copy.roleFilterLabel}
                  data-testid="business-listings-role-filters"
                >
                  <Button
                    type="button"
                    size="sm"
                    variant={activeState.role === 'all' ? 'primary' : 'outline'}
                    aria-pressed={activeState.role === 'all'}
                    onClick={() => handleSelectRole('all')}
                    className="min-h-[44px] sm:min-h-9"
                    data-testid="business-listings-role-all"
                  >
                    {copy.allOption}
                  </Button>
                  {facets.roles.map(({ value, count }) => {
                    const active = activeState.role === value;
                    return (
                      <Button
                        key={value}
                        type="button"
                        size="sm"
                        variant={active ? 'primary' : 'outline'}
                        aria-pressed={active}
                        onClick={() => handleSelectRole(value)}
                        className="min-h-[44px] sm:min-h-9"
                        data-testid={`business-listings-role-${value}`}
                      >
                        <span>{labels.relationshipRoles[value]}</span>
                        <span className="rate-tabular opacity-80">
                          ({count})
                        </span>
                      </Button>
                    );
                  })}
                </div>
              </div>

              {/* Kind & Category filters */}
              <div className="flex flex-col gap-[6px]">
                <span className="text-[12px] font-semibold text-fg-secondary">
                  {copy.kindFilterLabel}
                </span>
                <div
                  className="flex flex-wrap items-center gap-[6px]"
                  role="group"
                  aria-label={copy.kindFilterLabel}
                  data-testid="business-listings-kind-filters"
                >
                  <Button
                    type="button"
                    size="sm"
                    variant={activeState.kind === 'all' ? 'primary' : 'outline'}
                    aria-pressed={activeState.kind === 'all'}
                    onClick={() => handleSelectKind('all')}
                    className="min-h-[44px] sm:min-h-9"
                    data-testid="business-listings-kind-all"
                  >
                    {copy.allOption}
                  </Button>
                  {facets.kinds.map(({ value, count }) => {
                    const active = activeState.kind === value;
                    return (
                      <Button
                        key={`kind-${value}`}
                        type="button"
                        size="sm"
                        variant={active ? 'primary' : 'outline'}
                        aria-pressed={active}
                        onClick={() => handleSelectKind(value)}
                        className="min-h-[44px] sm:min-h-9"
                        data-testid={`business-listings-kind-${value}`}
                      >
                        <span>{labels.listingKinds[value]}</span>
                        <span className="rate-tabular opacity-80">
                          ({count})
                        </span>
                      </Button>
                    );
                  })}
                  {facets.categories.map(({ value, count }) => {
                    const active = activeState.kind === value;
                    const catLabel = getLocalizedBusinessCategoryLabel(
                      value,
                      lang
                    );
                    if (!catLabel) return null;
                    return (
                      <Button
                        key={`cat-${value}`}
                        type="button"
                        size="sm"
                        variant={active ? 'primary' : 'outline'}
                        aria-pressed={active}
                        onClick={() => handleSelectKind(value)}
                        className="min-h-[44px] sm:min-h-9"
                        data-testid={`business-listings-kind-${value}`}
                      >
                        <span>{catLabel}</span>
                        <span className="rate-tabular opacity-80">
                          ({count})
                        </span>
                      </Button>
                    );
                  })}
                </div>
              </div>

              {/* Sort controls */}
              <div className="flex flex-col gap-[6px]">
                <span className="text-[12px] font-semibold text-fg-secondary">
                  {copy.sortLabel}
                </span>
                <div
                  className="flex flex-wrap items-center gap-[6px]"
                  role="group"
                  aria-label={copy.sortLabel}
                  data-testid="business-listings-sort-controls"
                >
                  {BUSINESS_LISTINGS_SORT_KEYS.map((sortKey) => {
                    const active = activeState.sort === sortKey;
                    return (
                      <Button
                        key={sortKey}
                        type="button"
                        size="sm"
                        variant={active ? 'primary' : 'outline'}
                        aria-pressed={active}
                        onClick={() => handleSelectSort(sortKey)}
                        className="min-h-[44px] sm:min-h-9"
                        data-testid={`business-listings-sort-${sortKey}`}
                      >
                        {copy.sortOptions[sortKey]}
                      </Button>
                    );
                  })}
                </div>
              </div>

              {/* Results summary & reset */}
              <div className="flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[10px]">
                <p
                  className="m-[0px] text-[13px] font-medium text-fg-secondary"
                  role="status"
                  aria-live="polite"
                  data-testid="business-listings-results-summary"
                >
                  {copy.resultsSummary(
                    filteredListings.length,
                    listings.length
                  )}
                </p>
                {hasActiveFilters && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={handleResetFilters}
                    className="min-h-[44px] sm:min-h-9"
                    data-testid="business-listings-reset-filters"
                  >
                    <BusinessIcon
                      name="arrowCounterclockwise"
                      aria-hidden="true"
                    />
                    <span>{copy.resetFilters}</span>
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>

          {filteredListings.length === 0 ? (
            <Card
              className="border-[1px] border-solid border-border-subtle"
              data-testid="business-listings-no-matches"
            >
              <CardContent className="flex flex-col items-center gap-[10px] px-[20px] py-[32px] text-center">
                <h3 className="m-[0px] text-[1rem] font-bold text-fg-primary">
                  {copy.noMatchesTitle}
                </h3>
                <p className="m-[0px] max-w-[54ch] text-[13px] leading-[1.6] text-fg-secondary">
                  {copy.noMatchesDescription}
                </p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={handleResetFilters}
                  className="min-h-[44px] sm:min-h-9"
                  data-testid="business-listings-empty-reset"
                >
                  <BusinessIcon
                    name="arrowCounterclockwise"
                    aria-hidden="true"
                  />
                  <span>{copy.resetFilters}</span>
                </Button>
              </CardContent>
            </Card>
          ) : (
            <div
              className="grid grid-cols-1 gap-[16px] md:grid-cols-2"
              data-testid="business-related-listings-grid"
            >
              {filteredListings.map((listing, index) => {
                const effectiveRating = resolveListingEffectiveRating(listing);
                const effectiveReviewCount =
                  resolveListingEffectiveReviewCount(listing);
                const formattedPrice = formatBusinessListingPrice(
                  listing,
                  lang
                );
                const listingDisplayName = resolveListingDisplayName(listing);
                const resolvedCategorySlug =
                  resolveListingCategorySlug(listing);
                const localizedCategoryLabel =
                  getLocalizedBusinessCategoryLabel(resolvedCategorySlug, lang);
                const hasExpertScoreField = Object.hasOwn(
                  listing,
                  'expert_score_10'
                );
                const safePublicHref = sanitizeInternalHref(
                  listing.public_href
                );
                const cardContainmentClass =
                  index >= 2
                    ? '[@media_screen]:[content-visibility:auto] [@media_screen]:[contain-intrinsic-block-size:auto_220px]'
                    : '[@media_screen]:[contain:layout_style]';

                return (
                  <Card
                    key={listing.id}
                    className={`flex flex-col border-[1px] border-solid border-border-subtle ${cardContainmentClass}`}
                    data-testid={`business-listing-card-${listing.id}`}
                  >
                    <CardContent className="flex flex-1 flex-col justify-between gap-[12px] p-[16px]">
                      <div className="flex items-start gap-[14px]">
                        {listing.item_thumbnail && (
                          <div className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-[8px] border-[1px] border-solid border-border-subtle bg-surface p-[4px]">
                            <ProductImage
                              src={listing.item_thumbnail}
                              alt={listingDisplayName}
                              width={56}
                              height={56}
                              loading="lazy"
                              decoding="async"
                              className="max-h-full max-w-full object-contain"
                              fallback={
                                <BusinessIcon
                                  name="layers"
                                  aria-hidden="true"
                                  className="text-fg-muted"
                                />
                              }
                            />
                          </div>
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="mb-[6px] flex flex-wrap items-center gap-[6px]">
                            <Badge variant="brand">
                              <BusinessIcon
                                name="checkCircleFill"
                                aria-hidden="true"
                              />
                              <span>
                                {
                                  labels.relationshipRoles[
                                    listing.relationship_role
                                  ]
                                }
                              </span>
                            </Badge>
                            <Badge variant="secondary">
                              {labels.listingKinds[listing.listing_kind]}
                            </Badge>
                            {localizedCategoryLabel && (
                              <Badge
                                variant="outline"
                                data-testid={`business-listing-category-${listing.id}`}
                              >
                                {localizedCategoryLabel}
                              </Badge>
                            )}
                          </div>

                          <h3 className="m-[0px] text-[1rem] leading-[1.35] font-bold text-fg-primary">
                            {safePublicHref ? (
                              <IntentLink
                                href={safePublicHref}
                                className="text-fg-primary no-underline hover:underline"
                              >
                                {listingDisplayName}
                              </IntentLink>
                            ) : (
                              listingDisplayName
                            )}
                          </h3>

                          {(effectiveRating !== null ||
                            hasExpertScoreField) && (
                            <div className="mt-[6px] flex flex-wrap items-center gap-[8px]">
                              <span
                                className="rate-user-stars"
                                {...(effectiveRating === null
                                  ? {
                                      title:
                                        lang === 'en'
                                          ? 'User: No reviews yet'
                                          : 'Người dùng: Chưa có đánh giá',
                                    }
                                  : {})}
                              >
                                <RatingRoleIcon
                                  kind="user"
                                  muted={effectiveRating === null}
                                />
                                <StarRating
                                  value={effectiveRating}
                                  count={
                                    effectiveRating !== null
                                      ? effectiveReviewCount
                                      : null
                                  }
                                  size="sm"
                                  showEmptyStars
                                  emptyAriaLabel={
                                    lang === 'en'
                                      ? 'User: No reviews yet'
                                      : 'Người dùng: Chưa có đánh giá'
                                  }
                                />
                              </span>
                              {hasExpertScoreField && (
                                <ExpertStarRating
                                  score10={listing.expert_score_10}
                                  size="sm"
                                  showEmptyStars
                                  isAutomatedBenchmark={isRecordAutomatedBenchmarkOnly(
                                    listing
                                  )}
                                />
                              )}
                            </div>
                          )}

                          {listing.summary && (
                            <p className="mt-[6px] mb-[0px] line-clamp-2 text-[13px] leading-[1.5] text-fg-secondary">
                              {listing.summary}
                            </p>
                          )}

                          {(listing.address || listing.province) && (
                            <p className="mt-[6px] mb-[0px] flex items-center gap-[5px] text-[12px] text-fg-secondary">
                              <BusinessIcon name="geoAlt" aria-hidden="true" />
                              <span>
                                {[listing.address, listing.province]
                                  .filter(Boolean)
                                  .join(', ')}
                              </span>
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[10px]">
                        <span
                          className="rate-tabular text-[13px] font-bold text-fg-primary"
                          data-testid={`business-listing-price-${listing.id}`}
                        >
                          {formattedPrice}
                        </span>
                        <div className="flex flex-wrap items-center gap-[10px]">
                          <BusinessListingCtaLink
                            locale={lang}
                            listingName={listingDisplayName}
                            publicHref={listing.public_href}
                            websiteUrl={listing.website_url}
                          />
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
