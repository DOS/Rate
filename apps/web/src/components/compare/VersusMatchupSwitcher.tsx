'use client';

import React, {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
} from 'react';
import { useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { CompareIcon } from './CompareIcon';
import { useRouter } from '@/lib/navigation';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Select } from '@/components/ui/select';
import { startNavigationProgress } from '@/components/elementary/NavigationProgress';
import type { MasterProduct } from '@repo/shared-data';
import {
  MAX_VALID_VND_PRICE,
  getMasterProductCategorySlug,
  resolveListingPriceCurrency,
  type CanonicalCategorySlug,
} from '@/lib/rate-domain-shell';
import {
  formatListingPrice,
  resolveListingUnitSuffix,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import {
  canonicalVersusOrder,
  isParseableVersusPair,
  versusHref,
} from '@/lib/item-compare';
import {
  mergeUseCaseQueryIntoSearch,
  parseUseCaseWeightsFromParams,
} from '@/lib/use-case-weights';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  appendItem,
  forEachOwnArrayEntry,
  isPlainRecord,
  safeIsArray,
  setOwnProperty,
} from '@/lib/client-guards';
import type { ItemCatalogRow } from '@/lib/item-directory';

export function sanitizeVersusPeerPriceVnd(
  value: unknown,
  currency?: string | null
): number {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  let num: number;
  if (typeof value === 'string') {
    if (/\p{Cc}/u.test(value)) return 0;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 32 || /^[+-]?0[xbo]/i.test(trimmed)) {
      return 0;
    }
    num = Number(trimmed);
  } else {
    num = value;
  }
  if (!Number.isFinite(num) || num <= 0 || num > MAX_VALID_VND_PRICE) {
    return 0;
  }
  const normalized = sanitizeCurrencyPriceValue(num, currency);
  return normalized > 0 && normalized <= MAX_VALID_VND_PRICE ? normalized : 0;
}

export function formatVersusPeerPriceBadge(
  value: unknown,
  options?:
    | {
        readonly currency?: string | null;
        readonly categorySlug?: string | null;
        readonly locale?: string | null;
      }
    | string
    | null
): string {
  const opts =
    typeof options === 'string' ? { currency: options } : (options ?? {});
  const currency = resolveListingPriceCurrency({
    categorySlug: opts.categorySlug,
    currency: opts.currency,
  });
  const num = sanitizeVersusPeerPriceVnd(value, currency);
  if (num <= 0) {
    return 'N/A';
  }
  if (currency === 'PCT') {
    return formatListingPrice(num, 'PCT', opts.locale, {
      categorySlug: opts.categorySlug,
      includeUnitSuffix: false,
    });
  }
  const suffix = resolveListingUnitSuffix(
    'VND',
    opts.categorySlug,
    opts.locale
  );
  if (num >= 1_000_000) {
    return `${Math.max(1, Math.round(num / 1_000_000))}M${suffix}`;
  }
  if (num < 1_000) {
    return `${num}${suffix}`;
  }
  return `${Math.max(1, Math.round(num / 1_000))}K${suffix}`;
}

const MAX_VERSUS_SWITCHER_SEARCH_LEN = 8_192;
const MAX_VERSUS_SWITCHER_PARAM_LEN = 2_048;
export const MAX_VERSUS_PEER_SCAN = 5_000;
export const MAX_VERSUS_ITEM_SLUG_ENTRIES = 5_000;
export const MAX_PREFETCHED_VERSUS_HREFS = 32;
const MAX_VERSUS_HREF_LEN = 8_512;
const SAFE_VERSUS_HREF_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const UNSAFE_VERSUS_HREF_SLUGS = new Set([
  '0',
  'null',
  'undefined',
  'nan',
  'none',
  'na',
  'false',
  'true',
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  ...Object.getOwnPropertyNames(Object.prototype).map((key) =>
    key.toLowerCase()
  ),
]);

export function isSafeVersusHrefSlug(slug: unknown): slug is string {
  return (
    typeof slug === 'string' &&
    !HAS_CONTROL_CHAR_RE.test(slug) &&
    !HAS_LONE_SURROGATE_RE.test(slug) &&
    SAFE_VERSUS_HREF_SLUG_RE.test(slug) &&
    !slug.includes('..') &&
    !slug.endsWith('.') &&
    !(slug in Object.prototype) &&
    !UNSAFE_VERSUS_HREF_SLUGS.has(slug.toLowerCase())
  );
}

export function isValidVersusPreservedQuery(query: unknown): query is string {
  return (
    typeof query === 'string' &&
    query.length > 1 &&
    query.length <= MAX_VERSUS_SWITCHER_SEARCH_LEN &&
    query.startsWith('?') &&
    query.indexOf('?', 1) === -1 &&
    !HAS_CONTROL_CHAR_RE.test(query) &&
    !HAS_LONE_SURROGATE_RE.test(query) &&
    !query.includes('#') &&
    !/\s/.test(query)
  );
}

export function isSafeVersusMatchupHref(href: unknown): href is string {
  if (
    typeof href !== 'string' ||
    href.length <= '/compare/'.length ||
    href.length > MAX_VERSUS_HREF_LEN ||
    HAS_CONTROL_CHAR_RE.test(href) ||
    HAS_LONE_SURROGATE_RE.test(href) ||
    href.includes('#') ||
    /\s/.test(href) ||
    !href.startsWith('/compare/')
  ) {
    return false;
  }
  const queryIdx = href.indexOf('?');
  const basePath = queryIdx === -1 ? href : href.slice(0, queryIdx);
  if (queryIdx !== -1) {
    const queryPart = href.slice(queryIdx);
    if (!isValidVersusPreservedQuery(queryPart)) {
      return false;
    }
  }
  const rawPair = basePath.slice('/compare/'.length);
  const parts = rawPair.split('-vs-');
  if (
    parts.length !== 2 ||
    !isSafeVersusHrefSlug(parts[0]) ||
    !isSafeVersusHrefSlug(parts[1])
  ) {
    return false;
  }
  const lowerA = parts[0].toLowerCase();
  const lowerB = parts[1].toLowerCase();
  return lowerA !== lowerB && isParseableVersusPair(lowerA, lowerB);
}

function readOwnNonEmptyString(
  record: unknown,
  key: string
): string | undefined {
  if (record === null || typeof record !== 'object' || safeIsArray(record)) {
    return undefined;
  }
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    const val = (record as Record<string, unknown>)[key];
    return typeof val === 'string' && val.length > 0 ? val : undefined;
  } catch {
    return undefined;
  }
}

function lookupVersusOwnSlug(
  map: Readonly<Record<string, string>> | null | undefined,
  slug: string
): string | undefined {
  if (!isPlainRecord(map) || typeof slug !== 'string' || !slug) {
    return undefined;
  }
  try {
    if (!Object.hasOwn(map, slug)) return undefined;
    const val = map[slug];
    return typeof val === 'string' && val.length > 0 ? val : undefined;
  } catch {
    return undefined;
  }
}

function setVersusOwnSlug(
  map: Record<string, string>,
  slug: string,
  value: string
): void {
  setOwnProperty(map, slug, value);
}

export function buildVersusPeerItemSlugMap(
  peers: readonly ItemCatalogRow[] | null | undefined,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): Record<string, string> {
  const map = Object.create(null) as Record<string, string>;
  let entryCount = 0;
  if (isPlainRecord(itemSlugBySlug)) {
    let keys: string[] = [];
    try {
      keys = Object.keys(itemSlugBySlug);
    } catch {
      keys = [];
    }
    for (
      let i = 0;
      i < keys.length && entryCount < MAX_VERSUS_ITEM_SLUG_ENTRIES;
      i += 1
    ) {
      const slug = keys[i];
      if (!slug) continue;
      let itemSlug: unknown;
      try {
        if (!Object.hasOwn(itemSlugBySlug, slug)) continue;
        itemSlug = itemSlugBySlug[slug];
      } catch {
        continue;
      }
      if (typeof itemSlug === 'string' && itemSlug.length > 0) {
        setVersusOwnSlug(map, slug, itemSlug);
        entryCount += 1;
      }
    }
  }
  forEachOwnArrayEntry(peers, MAX_VERSUS_PEER_SCAN, (peer) => {
    if (entryCount >= MAX_VERSUS_ITEM_SLUG_ENTRIES) return false;
    const slug = readOwnNonEmptyString(peer, 'slug');
    if (!slug || lookupVersusOwnSlug(map, slug)) return;
    const itemSlug = readOwnNonEmptyString(peer, 'item_slug');
    if (itemSlug) {
      setVersusOwnSlug(map, slug, itemSlug);
      entryCount += 1;
    }
  });
  return map;
}

export function resolveVersusPeerSideSlug(
  slug: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): string {
  if (typeof slug !== 'string' || !slug) return '';
  const mapped = lookupVersusOwnSlug(itemSlugBySlug, slug);
  return mapped && !mapped.toLowerCase().includes('-vs-') ? mapped : slug;
}

export function isSameVersusPeerItem(
  slugA: string,
  slugB: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): boolean {
  if (typeof slugA !== 'string' || typeof slugB !== 'string') return false;
  if (!slugA || !slugB) return false;
  if (slugA.toLowerCase() === slugB.toLowerCase()) return true;
  const sideA = resolveVersusPeerSideSlug(slugA, itemSlugBySlug);
  const sideB = resolveVersusPeerSideSlug(slugB, itemSlugBySlug);
  if (sideA.toLowerCase() === sideB.toLowerCase()) return true;
  const rawItemA = lookupVersusOwnSlug(itemSlugBySlug, slugA);
  const rawItemB = lookupVersusOwnSlug(itemSlugBySlug, slugB);
  return Boolean(
    rawItemA && rawItemB && rawItemA.toLowerCase() === rawItemB.toLowerCase()
  );
}

export function isValidVersusPeerPair(
  slugA: string,
  slugB: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): boolean {
  if (typeof slugA !== 'string' || typeof slugB !== 'string') return false;
  if (!slugA || !slugB) return false;
  if (isSameVersusPeerItem(slugA, slugB, itemSlugBySlug)) return false;
  if (
    lookupVersusOwnSlug(itemSlugBySlug, slugA)
      ?.toLowerCase()
      .includes('-vs-') ||
    lookupVersusOwnSlug(itemSlugBySlug, slugB)?.toLowerCase().includes('-vs-')
  ) {
    return false;
  }
  const sideA = resolveVersusPeerSideSlug(slugA, itemSlugBySlug);
  const sideB = resolveVersusPeerSideSlug(slugB, itemSlugBySlug);
  const [first, second] = canonicalVersusOrder(sideA, sideB);
  return Boolean(
    first &&
    second &&
    first.toLowerCase() !== second.toLowerCase() &&
    isParseableVersusPair(first.toLowerCase(), second.toLowerCase())
  );
}

interface EligiblePeerMeta {
  readonly slug: string;
  readonly slugLower: string;
  readonly sideLower: string;
  readonly endsWithVs: boolean;
}

function findFirstPairablePeerSlug(
  peerSlugs: readonly string[],
  mergedMap: Readonly<Record<string, string>>
): string | undefined {
  const eligible: EligiblePeerMeta[] = [];
  for (let i = 0; i < peerSlugs.length; i += 1) {
    const slug = peerSlugs[i]!;
    const rawItem = lookupVersusOwnSlug(mergedMap, slug);
    if (rawItem && rawItem.toLowerCase().includes('-vs-')) continue;
    const side = resolveVersusPeerSideSlug(slug, mergedMap);
    if (!side || HAS_LONE_SURROGATE_RE.test(side)) continue;
    const sideLower = side.toLowerCase();
    if (sideLower.includes('-vs-')) continue;
    appendItem(eligible, {
      slug,
      slugLower: slug.toLowerCase(),
      sideLower,
      endsWithVs: sideLower.endsWith('-vs'),
    });
  }
  if (eligible.length < 2) return undefined;

  const first = eligible[0]!;
  for (let i = 1; i < eligible.length; i += 1) {
    if (isValidVersusPeerPair(first.slug, eligible[i]!.slug, mergedMap)) {
      return first.slug;
    }
  }

  // `first` has no valid partner in `eligible`, so every remaining candidate
  // shares either `first.sideLower` or `first.slugLower` (or also ends with
  // `-vs` when `first.endsWithVs`). A bounded O(1) representative set covers
  // every possible cross-bucket valid pair in linear O(N) time.
  const partnerReps: string[] = [];
  let nonVsSameSide: string | undefined;
  let nonVsSameSlug: string | undefined;
  let vsSameSide: string | undefined;
  let vsSameSlug: string | undefined;
  const vsOtherSides = new Set<string>();
  const vsOtherSlugs = new Set<string>();

  for (let i = 1; i < eligible.length; i += 1) {
    const item = eligible[i]!;
    if (!item.endsWithVs) {
      if (
        !nonVsSameSide &&
        item.sideLower === first.sideLower &&
        item.slugLower !== first.slugLower
      ) {
        nonVsSameSide = item.slug;
        appendItem(partnerReps, item.slug);
      } else if (
        !nonVsSameSlug &&
        item.slugLower === first.slugLower &&
        item.sideLower !== first.sideLower
      ) {
        nonVsSameSlug = item.slug;
        appendItem(partnerReps, item.slug);
      }
    } else if (
      !vsSameSide &&
      item.sideLower === first.sideLower &&
      item.slugLower !== first.slugLower
    ) {
      vsSameSide = item.slug;
      appendItem(partnerReps, item.slug);
    } else if (
      !vsSameSlug &&
      item.slugLower === first.slugLower &&
      item.sideLower !== first.sideLower
    ) {
      vsSameSlug = item.slug;
      appendItem(partnerReps, item.slug);
    } else if (
      item.sideLower !== first.sideLower &&
      item.slugLower !== first.slugLower &&
      ((vsOtherSides.size < 2 && !vsOtherSides.has(item.sideLower)) ||
        (vsOtherSlugs.size < 2 && !vsOtherSlugs.has(item.slugLower)))
    ) {
      vsOtherSides.add(item.sideLower);
      vsOtherSlugs.add(item.slugLower);
      appendItem(partnerReps, item.slug);
    }
  }

  if (partnerReps.length === 0) return undefined;
  for (let i = 1; i < eligible.length; i += 1) {
    const candidate = eligible[i]!.slug;
    for (let j = 0; j < partnerReps.length; j += 1) {
      if (isValidVersusPeerPair(candidate, partnerReps[j]!, mergedMap)) {
        return candidate;
      }
    }
  }
  return undefined;
}

export function resolveEffectivePeerSlugs(
  peers: readonly ItemCatalogRow[] | null | undefined,
  requestedSlugA: string,
  requestedSlugB: string,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): { effectiveSlugA: string; effectiveSlugB: string } {
  const mergedMap = buildVersusPeerItemSlugMap(peers, itemSlugBySlug);
  const peerSlugs: string[] = [];
  const validSlugs = new Set<string>();
  forEachOwnArrayEntry(peers, MAX_VERSUS_PEER_SCAN, (peer) => {
    const slug = readOwnNonEmptyString(peer, 'slug');
    if (!slug || validSlugs.has(slug)) return;
    validSlugs.add(slug);
    appendItem(peerSlugs, slug);
  });

  if (peerSlugs.length === 0) {
    return { effectiveSlugA: '', effectiveSlugB: '' };
  }

  const safeReqA = typeof requestedSlugA === 'string' ? requestedSlugA : '';
  const safeReqB = typeof requestedSlugB === 'string' ? requestedSlugB : '';

  let effectiveSlugA = '';
  if (safeReqA && validSlugs.has(safeReqA)) {
    effectiveSlugA = safeReqA;
  } else {
    if (safeReqA) {
      for (let i = 0; i < peerSlugs.length; i += 1) {
        const slug = peerSlugs[i]!;
        if (isSameVersusPeerItem(slug, safeReqA, mergedMap)) {
          effectiveSlugA = slug;
          break;
        }
      }
    }
    if (!effectiveSlugA) {
      effectiveSlugA =
        findFirstPairablePeerSlug(peerSlugs, mergedMap) ?? peerSlugs[0] ?? '';
    }
  }

  let effectiveSlugB = '';
  if (
    safeReqB &&
    validSlugs.has(safeReqB) &&
    isValidVersusPeerPair(safeReqB, effectiveSlugA, mergedMap)
  ) {
    effectiveSlugB = safeReqB;
  } else {
    if (safeReqB) {
      for (let i = 0; i < peerSlugs.length; i += 1) {
        const slug = peerSlugs[i]!;
        if (
          isSameVersusPeerItem(slug, safeReqB, mergedMap) &&
          isValidVersusPeerPair(slug, effectiveSlugA, mergedMap)
        ) {
          effectiveSlugB = slug;
          break;
        }
      }
    }
    if (!effectiveSlugB) {
      for (let i = 0; i < peerSlugs.length; i += 1) {
        const slug = peerSlugs[i]!;
        if (isValidVersusPeerPair(slug, effectiveSlugA, mergedMap)) {
          effectiveSlugB = slug;
          break;
        }
      }
    }
  }
  return { effectiveSlugA, effectiveSlugB };
}

function hasSafeVersusPeerUrlSide(
  slug: string,
  candidateItemSlug: string | undefined,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): boolean {
  const mappedItemSlug =
    lookupVersusOwnSlug(itemSlugBySlug, slug) ?? candidateItemSlug;
  if (
    mappedItemSlug &&
    !mappedItemSlug.toLowerCase().includes('-vs-') &&
    isSafeVersusHrefSlug(mappedItemSlug)
  ) {
    return true;
  }
  return isSafeVersusHrefSlug(slug);
}

export function selectSameCategoryVersusPeers(
  catalogCandidates: readonly MasterProduct[] | null | undefined,
  categorySlug: string | null | undefined,
  resolveCategorySlug: (
    product: MasterProduct
  ) => string = getMasterProductCategorySlug,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): MasterProduct[] {
  if (typeof categorySlug !== 'string' || !categorySlug) return [];
  const out: MasterProduct[] = [];
  const seenSlugs = new Set<string>();
  forEachOwnArrayEntry(catalogCandidates, MAX_VERSUS_PEER_SCAN, (candidate) => {
    if (
      candidate === null ||
      typeof candidate !== 'object' ||
      safeIsArray(candidate)
    ) {
      return;
    }
    const slug = readOwnNonEmptyString(candidate, 'slug');
    if (!slug) return;
    const candidateItemSlug = readOwnNonEmptyString(candidate, 'item_slug');
    if (!hasSafeVersusPeerUrlSide(slug, candidateItemSlug, itemSlugBySlug)) {
      return;
    }
    const dedupeKey = slug.toLowerCase();
    if (seenSlugs.has(dedupeKey)) return;
    let candidateCategory: string;
    try {
      candidateCategory = resolveCategorySlug(candidate as MasterProduct);
    } catch {
      return;
    }
    if (candidateCategory !== categorySlug) return;
    seenSlugs.add(dedupeKey);
    appendItem(out, candidate as MasterProduct);
  });
  return out;
}

export type VersusSwitcherSearchInput =
  | URLSearchParams
  | { readonly get: (name: string) => string | null }
  | Readonly<Record<string, string | string[] | undefined>>
  | string
  | null
  | undefined;

function isSafeUseCaseParamValue(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_VERSUS_SWITCHER_PARAM_LEN &&
    !HAS_CONTROL_CHAR_RE.test(value) &&
    !HAS_LONE_SURROGATE_RE.test(value) &&
    !value.includes('#')
  );
}

function readOwnUseCaseParamFromArray(
  raw: readonly unknown[]
): string | undefined {
  let len: number;
  try {
    const rawLen = raw.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen <= 0
    ) {
      return undefined;
    }
    len = rawLen;
  } catch {
    return undefined;
  }
  if (len === 0) return undefined;
  try {
    if (!Object.hasOwn(raw, '0')) return undefined;
    const first = raw[0];
    return isSafeUseCaseParamValue(first) ? first : undefined;
  } catch {
    return undefined;
  }
}

export function extractUseCaseSearchInput(
  searchParams: VersusSwitcherSearchInput
): Readonly<Record<string, string | undefined>> | undefined {
  if (!searchParams) {
    return undefined;
  }
  const out = Object.create(null) as Record<string, string | undefined>;
  let hasAny = false;
  if (typeof searchParams === 'string') {
    if (
      searchParams.length > MAX_VERSUS_SWITCHER_SEARCH_LEN + 1 ||
      HAS_CONTROL_CHAR_RE.test(searchParams) ||
      searchParams.includes('#')
    ) {
      return undefined;
    }
    const clean = searchParams.startsWith('?')
      ? searchParams.slice(1)
      : searchParams;
    if (!clean || clean.length > MAX_VERSUS_SWITCHER_SEARCH_LEN) {
      return undefined;
    }
    try {
      const sp = new URLSearchParams(clean);
      const preset = sp.get('preset');
      const weights = sp.get('weights');
      if (isSafeUseCaseParamValue(preset)) {
        setOwnProperty(out, 'preset', preset);
        hasAny = true;
      }
      if (isSafeUseCaseParamValue(weights)) {
        setOwnProperty(out, 'weights', weights);
        hasAny = true;
      }
      return hasAny ? out : undefined;
    } catch {
      return undefined;
    }
  }
  if (typeof searchParams !== 'object' || safeIsArray(searchParams)) {
    return undefined;
  }
  let maybeGetter: unknown;
  try {
    maybeGetter = (searchParams as { readonly get?: unknown }).get;
  } catch {
    return undefined;
  }
  if (typeof maybeGetter === 'function') {
    const readParam = (key: 'preset' | 'weights'): string | undefined => {
      try {
        const val = maybeGetter.call(searchParams, key);
        return isSafeUseCaseParamValue(val) ? val : undefined;
      } catch {
        return undefined;
      }
    };
    const preset = readParam('preset');
    const weights = readParam('weights');
    if (preset !== undefined) {
      setOwnProperty(out, 'preset', preset);
      hasAny = true;
    }
    if (weights !== undefined) {
      setOwnProperty(out, 'weights', weights);
      hasAny = true;
    }
    return hasAny ? out : undefined;
  }
  if (!isPlainRecord(searchParams)) {
    return undefined;
  }
  const record: Record<string, unknown> = searchParams;
  for (const key of ['preset', 'weights'] as const) {
    let raw: unknown;
    try {
      if (!Object.hasOwn(record, key)) continue;
      raw = record[key];
    } catch {
      continue;
    }
    if (isSafeUseCaseParamValue(raw)) {
      setOwnProperty(out, key, raw);
      hasAny = true;
    } else if (safeIsArray(raw)) {
      const first = readOwnUseCaseParamFromArray(raw);
      if (first !== undefined) {
        setOwnProperty(out, key, first);
        hasAny = true;
      }
    }
  }
  return hasAny ? out : undefined;
}

/**
 * Extracts only recognized use-case weight or preset query parameters (`preset`
 * / `weights`) for `categorySlug`, stripping arbitrary or tracking parameters
 * and returning `''` when Balanced Default is active (DOS/Rate#3807).
 */
export function resolveVersusPreservedQuery(
  categorySlug: string | null | undefined,
  searchParams?: VersusSwitcherSearchInput
): string {
  const safeCategorySlug =
    typeof categorySlug === 'string' &&
    !HAS_CONTROL_CHAR_RE.test(categorySlug) &&
    !HAS_LONE_SURROGATE_RE.test(categorySlug)
      ? categorySlug
      : null;
  const normalizedInput = extractUseCaseSearchInput(searchParams);
  if (!normalizedInput) return '';
  try {
    const parsed = parseUseCaseWeightsFromParams(
      safeCategorySlug,
      normalizedInput
    );
    const merged = mergeUseCaseQueryIntoSearch(
      '',
      safeCategorySlug,
      parsed.mode,
      parsed.weights
    );
    return isValidVersusPreservedQuery(merged) ? merged : '';
  } catch {
    return '';
  }
}

/**
 * Builds the canonical `/compare/[slugA]-vs-[slugB]` matchup href, preserving
 * active recognized use-case preset or custom weight query parameters while
 * stripping unrelated query strings and avoiding trailing `?` (DOS/Rate#3807).
 */
export function buildVersusMatchupHref(
  slugA: string,
  slugB: string,
  categorySlug: string | null | undefined,
  searchParams?: VersusSwitcherSearchInput,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): string {
  if (!isValidVersusPeerPair(slugA, slugB, itemSlugBySlug)) return '';
  let baseHref: string;
  try {
    baseHref = versusHref(slugA, slugB, itemSlugBySlug);
  } catch {
    return '';
  }
  if (!isSafeVersusMatchupHref(baseHref) || baseHref.includes('?')) {
    return '';
  }
  const preservedQuery = resolveVersusPreservedQuery(
    categorySlug,
    searchParams
  );
  if (!preservedQuery || !isValidVersusPreservedQuery(preservedQuery)) {
    return baseHref;
  }
  const fullHref = `${baseHref}${preservedQuery}`;
  return isSafeVersusMatchupHref(fullHref) ? fullHref : '';
}

export interface VersusRouterLike {
  readonly prefetch?: (href: string) => unknown;
  readonly push?: (href: string, options?: { scroll?: boolean }) => unknown;
}

function swallowPromiseRejection(result: unknown): void {
  if (
    result !== null &&
    (typeof result === 'object' || typeof result === 'function')
  ) {
    try {
      const thenFn = (result as PromiseLike<unknown>).then;
      if (typeof thenFn === 'function') {
        void Promise.resolve(result).catch(() => {});
      }
    } catch {
      // Ignore hostile thenables.
    }
  }
}

export function prefetchVersusMatchupHref(
  router: VersusRouterLike | null | undefined,
  targetHref: unknown,
  prefetchedHrefs: Set<string>,
  maxEntries = MAX_PREFETCHED_VERSUS_HREFS
): boolean {
  if (!isSafeVersusMatchupHref(targetHref)) return false;
  if (prefetchedHrefs.has(targetHref)) return false;
  try {
    if (!router || typeof router !== 'object') return false;
    const prefetchFn = router.prefetch;
    if (typeof prefetchFn !== 'function') return false;
    const result = prefetchFn.call(router, targetHref);
    swallowPromiseRejection(result);
  } catch {
    return false;
  }
  const limit =
    typeof maxEntries === 'number' && Number.isFinite(maxEntries)
      ? Math.max(0, Math.floor(maxEntries))
      : MAX_PREFETCHED_VERSUS_HREFS;
  if (limit > 0) {
    while (prefetchedHrefs.size >= limit) {
      const oldest = prefetchedHrefs.values().next().value;
      if (oldest === undefined) break;
      prefetchedHrefs.delete(oldest);
    }
    prefetchedHrefs.add(targetHref);
  }
  return true;
}

export function resolveVersusLaunchHref(options: {
  readonly effectiveSlugA: string;
  readonly effectiveSlugB: string;
  readonly categorySlug: string | null | undefined;
  readonly resolvedItemSlugBySlug?: Readonly<Record<string, string>> | null;
  readonly fallbackTargetHref?: string | null;
  readonly readLiveSearch?: () => unknown;
}): string {
  const {
    effectiveSlugA,
    effectiveSlugB,
    categorySlug,
    resolvedItemSlugBySlug,
    fallbackTargetHref,
    readLiveSearch,
  } = options;
  if (typeof readLiveSearch === 'function') {
    let liveSearch: unknown;
    let readOk = false;
    try {
      liveSearch = readLiveSearch();
      readOk = true;
    } catch {
      readOk = false;
    }
    if (readOk && typeof liveSearch === 'string') {
      return buildVersusMatchupHref(
        effectiveSlugA,
        effectiveSlugB,
        categorySlug,
        liveSearch,
        resolvedItemSlugBySlug
      );
    }
  }
  if (typeof fallbackTargetHref === 'string' && fallbackTargetHref.length > 0) {
    if (!isSafeVersusMatchupHref(fallbackTargetHref)) {
      return '';
    }
    const queryIdx = fallbackTargetHref.indexOf('?');
    const fallbackQuery =
      queryIdx === -1 ? undefined : fallbackTargetHref.slice(queryIdx);
    return buildVersusMatchupHref(
      effectiveSlugA,
      effectiveSlugB,
      categorySlug,
      fallbackQuery,
      resolvedItemSlugBySlug
    );
  }
  return buildVersusMatchupHref(
    effectiveSlugA,
    effectiveSlugB,
    categorySlug,
    undefined,
    resolvedItemSlugBySlug
  );
}

export function executeVersusMatchupNavigation(options: {
  readonly href: unknown;
  readonly router: VersusRouterLike | null | undefined;
  readonly startProgress?: (href: string) => unknown;
  readonly scheduleTransition?: (callback: () => void) => void;
}): boolean {
  const { href, router, startProgress, scheduleTransition } = options;
  if (!isSafeVersusMatchupHref(href)) return false;
  if (typeof startProgress === 'function') {
    try {
      swallowPromiseRejection(startProgress(href));
    } catch {
      // Never allow navigation progress indicator failures to block routing.
    }
  }
  let invoked = false;
  let pushSucceeded = false;
  const runPush = (): boolean => {
    if (invoked) return pushSucceeded;
    invoked = true;
    try {
      if (!router || typeof router !== 'object') return false;
      const pushFn = router.push;
      if (typeof pushFn !== 'function') return false;
      const result = pushFn.call(router, href, { scroll: false });
      swallowPromiseRejection(result);
      pushSucceeded = true;
      return true;
    } catch {
      return false;
    }
  };
  if (typeof scheduleTransition === 'function') {
    try {
      scheduleTransition(() => {
        runPush();
      });
      return invoked ? pushSucceeded : true;
    } catch {
      return runPush();
    }
  }
  return runPush();
}

function safeResolvePeerCurrency(
  categorySlug: CanonicalCategorySlug,
  peer: MasterProduct
): ReturnType<typeof resolveListingPriceCurrency> {
  try {
    return resolveListingPriceCurrency({
      categorySlug,
      master: peer,
    });
  } catch {
    return 'VND';
  }
}

interface SyncedVersusQuery {
  readonly categorySlug: CanonicalCategorySlug;
  readonly query: string;
}

function VersusSwitcherQuerySync({
  categorySlug,
  onSync,
}: {
  readonly categorySlug: CanonicalCategorySlug;
  readonly onSync: (next: SyncedVersusQuery) => void;
}) {
  const searchParams = useSearchParams();
  const nextQuery = resolveVersusPreservedQuery(categorySlug, searchParams);
  useEffect(() => {
    onSync({ categorySlug, query: nextQuery });
  }, [categorySlug, nextQuery, onSync]);
  return null;
}

interface VersusMatchupSwitcherProps {
  readonly currentSlugA: string;
  readonly currentSlugB: string;
  readonly categorySlug: CanonicalCategorySlug;
  readonly categoryLabel?: string;
  readonly catalogCandidates: MasterProduct[];
  readonly locale?: string;
  /** RATE_ITEM_MODEL on: variant slug to Item slug, for versus links. */
  readonly itemSlugBySlug?: Readonly<Record<string, string>>;
  /** Optional selection captured on the SSR facade before lazy mount (DOS/Rate#3984). */
  readonly initialSelectedSlugA?: string;
  /** Optional selection captured on the SSR facade before lazy mount (DOS/Rate#3984). */
  readonly initialSelectedSlugB?: string;
}

export default function VersusMatchupSwitcher({
  currentSlugA,
  currentSlugB,
  categorySlug,
  categoryLabel,
  catalogCandidates,
  itemSlugBySlug,
  initialSelectedSlugA,
  initialSelectedSlugB,
}: VersusMatchupSwitcherProps) {
  const t = useTranslations('compare');
  const locale = useLocale();
  const router = useRouter();
  const safeCurrentSlugA = typeof currentSlugA === 'string' ? currentSlugA : '';
  const safeCurrentSlugB = typeof currentSlugB === 'string' ? currentSlugB : '';
  const [slugA, setSlugA] = useState<string>(
    typeof initialSelectedSlugA === 'string' && initialSelectedSlugA
      ? initialSelectedSlugA
      : safeCurrentSlugA
  );
  const [slugB, setSlugB] = useState<string>(
    typeof initialSelectedSlugB === 'string' && initialSelectedSlugB
      ? initialSelectedSlugB
      : safeCurrentSlugB
  );
  const prevCurrentPairRef = useRef({
    currentSlugA: safeCurrentSlugA,
    currentSlugB: safeCurrentSlugB,
  });
  const prefetchedHrefsRef = useRef<Set<string>>(new Set());
  const [syncedQuery, setSyncedQuery] = useState<SyncedVersusQuery | null>(
    null
  );
  const [isPending, startTransition] = useTransition();

  const handleSyncPreservedQuery = useCallback((next: SyncedVersusQuery) => {
    const safeQuery = isValidVersusPreservedQuery(next.query) ? next.query : '';
    setSyncedQuery((prev) =>
      prev &&
      prev.categorySlug === next.categorySlug &&
      prev.query === safeQuery
        ? prev
        : { categorySlug: next.categorySlug, query: safeQuery }
    );
  }, []);

  // Keep controlled select values synced across client-side matchup transitions
  // and browser back/forward navigation without clobbering initial facade handoff.
  useEffect(() => {
    if (
      prevCurrentPairRef.current.currentSlugA === safeCurrentSlugA &&
      prevCurrentPairRef.current.currentSlugB === safeCurrentSlugB
    ) {
      return;
    }
    prevCurrentPairRef.current = {
      currentSlugA: safeCurrentSlugA,
      currentSlugB: safeCurrentSlugB,
    };
    setSlugA(safeCurrentSlugA);
    setSlugB(safeCurrentSlugB);
  }, [safeCurrentSlugA, safeCurrentSlugB]);

  const sameCategoryPeers = useMemo(
    () =>
      selectSameCategoryVersusPeers(
        catalogCandidates,
        categorySlug,
        getMasterProductCategorySlug,
        itemSlugBySlug
      ),
    [catalogCandidates, categorySlug, itemSlugBySlug]
  );

  const resolvedItemSlugBySlug = useMemo(
    () => buildVersusPeerItemSlugMap(sameCategoryPeers, itemSlugBySlug),
    [sameCategoryPeers, itemSlugBySlug]
  );

  const { effectiveSlugA, effectiveSlugB } = useMemo(
    () =>
      resolveEffectivePeerSlugs(
        sameCategoryPeers,
        slugA,
        slugB,
        resolvedItemSlugBySlug
      ),
    [sameCategoryPeers, slugA, slugB, resolvedItemSlugBySlug]
  );

  const baseTargetHref = buildVersusMatchupHref(
    effectiveSlugA,
    effectiveSlugB,
    categorySlug,
    undefined,
    resolvedItemSlugBySlug
  );
  const canLaunchMatchup = Boolean(baseTargetHref);
  const baseCurrentHref = buildVersusMatchupHref(
    safeCurrentSlugA,
    safeCurrentSlugB,
    categorySlug,
    undefined,
    resolvedItemSlugBySlug
  );
  const isDifferentFromCurrent = Boolean(
    baseTargetHref && baseTargetHref !== baseCurrentHref
  );
  const isQuerySynced = syncedQuery?.categorySlug === categorySlug;
  const preservedQuery =
    isQuerySynced && isValidVersusPreservedQuery(syncedQuery.query)
      ? syncedQuery.query
      : '';
  const targetHref = canLaunchMatchup
    ? buildVersusMatchupHref(
        effectiveSlugA,
        effectiveSlugB,
        categorySlug,
        preservedQuery,
        resolvedItemSlugBySlug
      )
    : '';

  // Prefetch the selected matchup route as soon as the user picks a new pair
  // so launching the 1v1 transition feels immediate without layout jump.
  useEffect(() => {
    if (
      !isQuerySynced ||
      !canLaunchMatchup ||
      !isDifferentFromCurrent ||
      !targetHref
    ) {
      return;
    }
    prefetchVersusMatchupHref(router, targetHref, prefetchedHrefsRef.current);
  }, [
    canLaunchMatchup,
    isDifferentFromCurrent,
    isQuerySynced,
    router,
    targetHref,
  ]);

  const handleLaunchMatchup = (e: React.FormEvent) => {
    e.preventDefault();
    if (
      !canLaunchMatchup ||
      !isDifferentFromCurrent ||
      !baseTargetHref ||
      isPending
    ) {
      return;
    }
    const launchHref = resolveVersusLaunchHref({
      effectiveSlugA,
      effectiveSlugB,
      categorySlug,
      resolvedItemSlugBySlug,
      fallbackTargetHref: targetHref,
      readLiveSearch:
        typeof window !== 'undefined'
          ? () => window.location?.search
          : undefined,
    });
    if (!launchHref) return;
    executeVersusMatchupNavigation({
      href: launchHref,
      router,
      startProgress: startNavigationProgress,
      scheduleTransition: startTransition,
    });
  };

  if (sameCategoryPeers.length < 2 || !canLaunchMatchup) {
    return null;
  }

  const displayCategoryLabel =
    typeof categoryLabel === 'string' && categoryLabel.trim()
      ? categoryLabel.trim()
      : categorySlug;

  return (
    <Card
      data-testid="versus-matchup-switcher"
      data-switching={isPending ? 'true' : 'false'}
      aria-busy={isPending}
      className={`mt-[12px] border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)]! p-[16px] transition-opacity duration-150 motion-reduce:transition-none ${
        isPending ? 'opacity-80' : 'opacity-100'
      }`}
    >
      <Suspense fallback={null}>
        <VersusSwitcherQuerySync
          categorySlug={categorySlug}
          onSync={handleSyncPreservedQuery}
        />
      </Suspense>
      <form onSubmit={handleLaunchMatchup}>
        <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[8px]">
          <div className="flex items-center gap-[6px] text-[13px] font-semibold text-fg-primary">
            <CompareIcon
              name="lightningCharge"
              aria-hidden="true"
              className="shrink-0"
            />
            <span>{t('switcherTitle')}</span>
          </div>
          <span className="text-[13px] text-fg-secondary">
            {t('switcherPeerCount', { count: sameCategoryPeers.length })}{' '}
            <span className="font-medium text-ink-info!">
              {displayCategoryLabel}
            </span>
          </span>
        </div>

        <div className="grid grid-cols-1 items-center gap-[8px] md:grid-cols-2 lg:grid-cols-12">
          <div className="min-w-0 lg:col-span-5">
            <Select
              size="sm"
              aria-label={t('selectDeviceAAria')}
              data-versus-select="a"
              value={effectiveSlugA}
              disabled={isPending}
              onChange={(e) => setSlugA(e.target.value)}
              className="min-h-[44px] py-[6px] sm:min-h-9"
            >
              {sameCategoryPeers.map((peer) => {
                const peerCurrency = safeResolvePeerCurrency(
                  categorySlug,
                  peer
                );
                return (
                  <option
                    key={`a-${peer.slug}`}
                    value={peer.slug}
                    disabled={
                      !isValidVersusPeerPair(
                        peer.slug,
                        effectiveSlugB,
                        resolvedItemSlugBySlug
                      )
                    }
                  >
                    [A] {peer.name} (
                    {formatVersusPeerPriceBadge(peer.min_price, {
                      currency: peerCurrency,
                      categorySlug,
                      locale,
                    })}
                    )
                  </option>
                );
              })}
            </Select>
          </div>

          <div className="min-w-0 lg:col-span-5">
            <Select
              size="sm"
              aria-label={t('selectDeviceBAria')}
              data-versus-select="b"
              value={effectiveSlugB}
              disabled={isPending}
              onChange={(e) => setSlugB(e.target.value)}
              className="min-h-[44px] py-[6px] sm:min-h-9"
            >
              {sameCategoryPeers.map((peer) => {
                const peerCurrency = safeResolvePeerCurrency(
                  categorySlug,
                  peer
                );
                return (
                  <option
                    key={`b-${peer.slug}`}
                    value={peer.slug}
                    disabled={
                      !isValidVersusPeerPair(
                        peer.slug,
                        effectiveSlugA,
                        resolvedItemSlugBySlug
                      )
                    }
                  >
                    [B] {peer.name} (
                    {formatVersusPeerPriceBadge(peer.min_price, {
                      currency: peerCurrency,
                      categorySlug,
                      locale,
                    })}
                    )
                  </option>
                );
              })}
            </Select>
          </div>

          <div className="md:col-span-2 lg:col-span-2">
            <Button
              type="submit"
              variant="primary"
              size="sm"
              wrap
              disabled={
                !canLaunchMatchup || !isDifferentFromCurrent || isPending
              }
              className="min-h-[44px] w-full sm:min-h-9"
            >
              {isPending ? t('switchingMatchupBtn') : t('launch1v1Btn')}
            </Button>
          </div>
        </div>
      </form>
    </Card>
  );
}
