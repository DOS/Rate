'use client';

import React, {
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { CatalogUiIcon } from '@/components/elementary/CatalogUiIcon';
import { IntentLink } from '@/components/elementary/IntentLink';
import { buildAffiliateOutboundLink } from '@/lib/affiliate-outbound';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import { readBoundedJsonResponse } from '@/lib/fetch-response';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  safeIsArray,
} from '@/lib/client-guards';
import ContentText from '@/components/elementary/ContentText';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { cn } from '@/lib/utils';
import scrollStyles from '@/components/elementary/scroll-affordance.module.css';
import {
  OG_COMBO_SHIPPING_PRESETS,
  SHARE_IMAGE,
  buildOgTruthCardPath,
  isOgComboMaxStores,
  isOgComboMinTrust,
  isOgComboShippingPreset,
} from '@/lib/seo';
import { buildComboTruthCardFilename } from '@/lib/combo-cart-links';
import type { MasterProduct } from '@repo/shared-data';
import type { WatchlistItem } from './watchlist-store';
import {
  COMBO_CART_DEFAULT_MAX_STORES,
  COMBO_CART_DEFAULT_MIN_TRUST,
  COMBO_CART_DEFAULT_SHIPPING_VND,
  COMBO_CART_MAX_ITEMS,
  COMBO_CART_MAX_MAX_STORES,
  COMBO_CART_MAX_SHIPPING_VND,
  COMBO_CART_MIN_ITEMS,
  COMBO_CART_MIN_MAX_STORES,
  type ComboCartDiagnostics,
  type ComboCartPlan,
  type ComboCartSelectedAllocation,
  type ComboCartStoreGroup,
} from '@/lib/combo-cart-optimizer';
import type { MerchantTrustBadgeResult } from '@/lib/merchant-trust-badge';
import {
  getMasterProductCategorySlug,
  isCanonicalCategorySlug,
} from '@/lib/rate-domain-shell';
import {
  formatDecimal,
  formatNumber,
  formatPercent,
  formatPriceVnd,
  toFormatLocale,
} from '@/lib/locale-format';
import {
  formatProductDisplayTitle,
  type LocalizedDisplayNames,
} from '@/lib/product-display-title';

export interface ComboCartApiMerchantBadge extends MerchantTrustBadgeResult {
  storeKey: string;
  merchantId: string | null;
  merchantName: string;
  platform: string;
  auditScope: 'merchant_wide' | 'cart_only_unverified';
  cartOfferCount: number;
  cartFakeDiscountCount: number;
}

export interface ComboCartApiSelectedAllocation extends ComboCartSelectedAllocation {
  display_name?: string;
}

export interface ComboCartApiStoreGroup extends Omit<
  ComboCartStoreGroup,
  'items'
> {
  items: ComboCartApiSelectedAllocation[];
  trustBadge: ComboCartApiMerchantBadge;
}

export interface ComboCartApiPlan extends Omit<
  ComboCartPlan,
  'allocations' | 'storeGroups'
> {
  allocations: ComboCartApiSelectedAllocation[];
  storeGroups: ComboCartApiStoreGroup[];
}

export interface ComboCartApiItemSummary {
  requestedSlug: string;
  resolvedSlug: string | null;
  itemSlug: string | null;
  masterProductId: string | null;
  name: string;
  display_name?: string;
  displayNames?: LocalizedDisplayNames;
  brand: string | null;
  categorySlug: string | null;
  productHref: string | null;
  sizeRequired: boolean;
  retiredVariant: boolean;
  found: boolean;
  offerCount: number;
}

export interface ComboCartApiPayload {
  query: {
    items: string[];
    officialOnly: boolean;
    minTrust: number;
    maxStores: number;
    shippingVnd: number;
  };
  items: ComboCartApiItemSummary[];
  missingSlugs: string[];
  singleStoreBest: ComboCartApiPlan | null;
  multiStoreOptimal: ComboCartApiPlan | null;
  savingsVsSingleStoreVnd: number;
  savingsVsSingleStorePct: number;
  cheapestPerItemSubtotalVnd: number | null;
  uncoveredSlugs: string[];
  merchantBadges: ComboCartApiMerchantBadge[];
  diagnostics: ComboCartDiagnostics;
}

export interface ComboCartQueryState {
  items: string[];
  officialOnly: boolean;
  minTrust: number;
  maxStores: number;
  shippingVnd: number;
}

const VALID_ITEM_SLUG_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const UNSAFE_SLUG_TOKENS = new Set([
  '0',
  'null',
  'undefined',
  'nan',
  'none',
  'n/a',
  'na',
  'false',
  'true',
  'infinity',
  '-infinity',
  '__proto__',
  'constructor',
  'prototype',
  ...Object.getOwnPropertyNames(Object.prototype).map((key) =>
    key.toLowerCase()
  ),
]);

const DEFAULT_QUERY_STATE: ComboCartQueryState = {
  items: [],
  officialOnly: false,
  minTrust: COMBO_CART_DEFAULT_MIN_TRUST,
  maxStores: COMBO_CART_DEFAULT_MAX_STORES,
  shippingVnd: COMBO_CART_DEFAULT_SHIPPING_VND,
};

export function isSafeComboSlugToken(token: unknown): token is string {
  if (typeof token !== 'string' || !VALID_ITEM_SLUG_REGEX.test(token)) {
    return false;
  }
  const lower = token.toLowerCase();
  if (
    /^0+$/.test(token) ||
    token.endsWith('.') ||
    token.includes('..') ||
    Object.prototype.hasOwnProperty.call(Object.prototype, token) ||
    Object.prototype.hasOwnProperty.call(Object.prototype, lower) ||
    UNSAFE_SLUG_TOKENS.has(lower)
  ) {
    return false;
  }
  return true;
}

/**
 * Parses comma-separated `?items=slug1,slug2,...` safely, deduplicating
 * case-insensitively and capping at `COMBO_CART_MAX_ITEMS` (5).
 */
export function parseComboCartItemsQueryParam(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  if (/[\p{Cc}]/u.test(raw)) return [];
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1000) return [];
  const unique: string[] = [];
  const seenLower = new Set<string>();
  for (const part of trimmed.split(',')) {
    const token = part.replace(/\p{Cc}+/gu, '').trim();
    if (!isSafeComboSlugToken(token)) continue;
    const lower = token.toLowerCase();
    if (seenLower.has(lower)) continue;
    seenLower.add(lower);
    unique.push(token);
    if (unique.length >= COMBO_CART_MAX_ITEMS) break;
  }
  return unique;
}

function clampComboMinTrust(raw: unknown): number {
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' &&
          raw.trim() !== '' &&
          !/^[+-]?0[xbo]/i.test(raw.trim())
        ? Number(raw.trim())
        : Number.NaN;
  if (!Number.isFinite(num)) return COMBO_CART_DEFAULT_MIN_TRUST;
  const clamped = Math.max(0, Math.min(100, Math.round(num)));
  return clamped === 0 ? 0 : clamped;
}

function clampComboMaxStores(raw: unknown): number {
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' &&
          raw.trim() !== '' &&
          !/^[+-]?0[xbo]/i.test(raw.trim())
        ? Number(raw.trim())
        : Number.NaN;
  if (!Number.isFinite(num)) return COMBO_CART_DEFAULT_MAX_STORES;
  return Math.max(
    COMBO_CART_MIN_MAX_STORES,
    Math.min(COMBO_CART_MAX_MAX_STORES, Math.trunc(num))
  );
}

function clampComboShippingVnd(raw: unknown): number {
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' &&
          raw.trim() !== '' &&
          !/^[+-]?0[xbo]/i.test(raw.trim())
        ? Number(raw.trim())
        : Number.NaN;
  if (!Number.isFinite(num)) return COMBO_CART_DEFAULT_SHIPPING_VND;
  const clamped = Math.max(
    0,
    Math.min(COMBO_CART_MAX_SHIPPING_VND, Math.round(num))
  );
  return clamped === 0 ? 0 : clamped;
}

export function parseComboCartQueryState(
  searchParams: Pick<URLSearchParams, 'get'>
): ComboCartQueryState {
  const items = parseComboCartItemsQueryParam(searchParams.get('items'));
  const rawOfficial = (searchParams.get('officialOnly') ?? '').trim();
  const officialOnly = rawOfficial === '1' || rawOfficial === 'true';
  const minTrust = clampComboMinTrust(searchParams.get('minTrust'));
  const maxStores = clampComboMaxStores(searchParams.get('maxStores'));
  const shippingVnd = clampComboShippingVnd(searchParams.get('shippingVnd'));
  return { items, officialOnly, minTrust, maxStores, shippingVnd };
}

/**
 * Updates combo query params inside an existing search string without clobbering
 * `?add=`, `?target=`, `?unsubscribe=`, or other parameters unless `stripTransient`
 * is enabled (used when creating a shareable URL).
 */
export function mergeComboCartSearchParams(
  existingSearch: string,
  state: ComboCartQueryState,
  options?: { stripTransient?: boolean }
): URLSearchParams {
  const params = new URLSearchParams(existingSearch);
  if (options?.stripTransient) {
    params.delete('add');
    params.delete('target');
    params.delete('unsubscribe');
  }
  const cleanItems = parseComboCartItemsQueryParam(state.items.join(','));
  if (cleanItems.length > 0) {
    params.set('items', cleanItems.join(','));
  } else {
    params.delete('items');
  }
  if (state.officialOnly) {
    params.set('officialOnly', '1');
  } else {
    params.delete('officialOnly');
  }
  const safeMinTrust = clampComboMinTrust(state.minTrust);
  if (safeMinTrust !== COMBO_CART_DEFAULT_MIN_TRUST) {
    params.set('minTrust', String(safeMinTrust));
  } else {
    params.delete('minTrust');
  }
  const safeMaxStores = clampComboMaxStores(state.maxStores);
  if (safeMaxStores !== COMBO_CART_DEFAULT_MAX_STORES) {
    params.set('maxStores', String(safeMaxStores));
  } else {
    params.delete('maxStores');
  }
  const safeShipping = clampComboShippingVnd(state.shippingVnd);
  if (safeShipping !== COMBO_CART_DEFAULT_SHIPPING_VND) {
    params.set('shippingVnd', String(safeShipping));
  } else {
    params.delete('shippingVnd');
  }
  return params;
}

export function buildComboCartApiUrl(
  state: ComboCartQueryState,
  locale?: string
): string {
  const cleanItems = parseComboCartItemsQueryParam(state.items.join(','));
  const params = new URLSearchParams();
  params.set('items', cleanItems.join(','));
  params.set('officialOnly', state.officialOnly ? '1' : '0');
  params.set('minTrust', String(clampComboMinTrust(state.minTrust)));
  params.set('maxStores', String(clampComboMaxStores(state.maxStores)));
  params.set('shippingVnd', String(clampComboShippingVnd(state.shippingVnd)));
  if (typeof locale === 'string' && locale.trim() !== '') {
    params.set('locale', toFormatLocale(locale));
  }
  return `/api/v1/rate/combo-cart?${params.toString()}`;
}

/**
 * Resolves the localized display name for a combo API item summary with
 * precedence: `display_name` > `displayNames[locale]` > `fallbackName` > `item.name`.
 */
export function resolveComboApiItemDisplayName(
  item: Pick<ComboCartApiItemSummary, 'name' | 'display_name' | 'displayNames'>,
  locale: string,
  fallbackName?: string
): string {
  const loc = toFormatLocale(locale);
  return (
    item.display_name?.trim() ||
    item.displayNames?.[loc]?.trim() ||
    fallbackName?.trim() ||
    item.name
  );
}

export function sanitizeComboOfferHref(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.replace(/\p{Cc}+/gu, '').trim();
  if (!trimmed || trimmed.length > 2048 || /\s/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      !host.includes('.') ||
      host.startsWith('.') ||
      host.endsWith('.') ||
      host.includes('..') ||
      host.startsWith('[') ||
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      /^\d+(?:\.\d+){3}$/.test(host)
    ) {
      return null;
    }
    if (parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function sanitizeComboProductHref(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.replace(/\p{Cc}+/gu, '').trim();
  const match = /^\/([a-z]+)\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,119})$/.exec(
    trimmed
  );
  if (!match) return null;
  const category = match[1]!;
  const slug = match[2]!;
  if (!isCanonicalCategorySlug(category) || !isSafeComboSlugToken(slug)) {
    return null;
  }
  return `/${category}/${slug}`;
}

export function formatComboTrustScore(
  score: number | null | undefined,
  locale: string
): string | null {
  if (typeof score !== 'number' || !Number.isFinite(score)) return null;
  const clamped = Math.max(0, Math.min(100, score));
  const rounded = Math.round(clamped * 10) / 10;
  return Number.isInteger(rounded)
    ? formatNumber(rounded, locale)
    : formatDecimal(rounded, locale, 1);
}

const PLATFORM_DISPLAY: Record<string, string> = {
  shopee: 'Shopee',
  lazada: 'Lazada',
  tiki: 'Tiki',
  tiktok: 'TikTok Shop',
  cellphones: 'CellphoneS',
  tgdd: 'Thế Giới Di Động',
  fptshop: 'FPT Shop',
  hoangha: 'Hoàng Hà Mobile',
  didongviet: 'Di Động Việt',
  phongvu: 'Phong Vũ',
  dienmayxanh: 'Điện Máy Xanh',
  topzone: 'TopZone',
  gearvn: 'GearVN',
  nguyenkim: 'Nguyễn Kim',
  shopdunk: 'ShopDunk',
  hacom: 'HACOM',
  clickbuy: 'Clickbuy',
  viettelstore: 'Viettel Store',
  pico: 'Pico',
  mediamart: 'MediaMart',
  memoryzone: 'MemoryZone',
  anphatpc: 'An Phát Computer',
  avakids: 'AVAKids',
  pharmacity: 'Pharmacity',
  kidsplaza: 'Kids Plaza',
  concung: 'Con Cưng',
};

const VIETNAMESE_PLATFORMS = new Set([
  'tgdd',
  'hoangha',
  'didongviet',
  'phongvu',
  'dienmayxanh',
  'nguyenkim',
  'anphatpc',
  'concung',
]);

function displayPlatformLabel(platform: string): string {
  const lower = platform.trim().toLowerCase();
  return Object.hasOwn(PLATFORM_DISPLAY, lower)
    ? PLATFORM_DISPLAY[lower]!
    : platform.toUpperCase();
}

export type ComboFetchErrorKey =
  'comboRateLimitError' | 'comboInvalidRequestError' | 'comboFetchError';

export const MAX_COMBO_CART_RESPONSE_BYTES = 512 * 1024;

const MAX_COMBO_CONTENT_TYPE_LENGTH = 512;
const COMBO_JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const STRICT_CONTENT_LENGTH_RE = /^\d+$/;
const ABORTED_COMBO_RACE = Symbol('aborted_combo_race');
const MAX_COMBO_PAYLOAD_ITEMS = 50;
const MAX_COMBO_PAYLOAD_STORE_GROUPS = 50;
const MAX_COMBO_PAYLOAD_ALLOCATIONS = 100;
const MAX_COMBO_PAYLOAD_BADGES = 100;

function noopCombo(): void {}

function isSignalAborted(signal: AbortSignal | null | undefined): boolean {
  if (!signal) return false;
  try {
    return Boolean(signal.aborted);
  } catch {
    return true;
  }
}

function isComboAbortError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') {
    return false;
  }
  try {
    return (err as { name?: unknown }).name === 'AbortError';
  } catch {
    return false;
  }
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

async function raceComboPromiseWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | null | undefined
): Promise<
  { readonly aborted: true } | { readonly aborted: false; readonly value: T }
> {
  if (!signal) {
    return { aborted: false, value: await promise };
  }
  promise.then(noopCombo, noopCombo);
  if (isSignalAborted(signal)) {
    // Keep `promise` first so an already-settled response can still be cancelled synchronously.
    const raced = await Promise.race([
      promise,
      Promise.resolve(ABORTED_COMBO_RACE),
    ]);
    if (raced === ABORTED_COMBO_RACE) {
      return { aborted: true };
    }
    return { aborted: false, value: raced };
  }
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<typeof ABORTED_COMBO_RACE>((resolve) => {
    onAbort = () => resolve(ABORTED_COMBO_RACE);
    try {
      signal.addEventListener('abort', onAbort, { once: true });
    } catch {
      resolve(ABORTED_COMBO_RACE);
    }
  });
  try {
    const raced = await Promise.race([promise, abortPromise]);
    if (raced === ABORTED_COMBO_RACE) {
      return { aborted: true };
    }
    return { aborted: false, value: raced };
  } finally {
    if (onAbort) {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore listener teardown failures on custom signals.
      }
    }
  }
}

function readComboHeaderSafe(
  res: unknown,
  name: string
):
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false } {
  try {
    const headers = (res as { headers?: unknown }).headers;
    if (headers === null || headers === undefined) {
      return { ok: true, value: null };
    }
    if (
      typeof headers !== 'object' ||
      typeof (headers as { get?: unknown }).get !== 'function'
    ) {
      return { ok: false };
    }
    const raw = (headers as { get: (headerName: string) => unknown }).get(name);
    if (raw === null || raw === undefined) {
      return { ok: true, value: null };
    }
    return typeof raw === 'string' ? { ok: true, value: raw } : { ok: false };
  } catch {
    return { ok: false };
  }
}

function isComboJsonContentType(res: unknown): boolean {
  const header = readComboHeaderSafe(res, 'content-type');
  if (!header.ok || header.value === null) return false;
  const raw = header.value;
  if (
    raw.length === 0 ||
    raw.length > MAX_COMBO_CONTENT_TYPE_LENGTH ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const mediaType = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return COMBO_JSON_MEDIA_TYPE_RE.test(mediaType);
}

function isComboBoundedContentLength(res: unknown, maxBytes: number): boolean {
  const header = readComboHeaderSafe(res, 'content-length');
  if (!header.ok) return false;
  if (header.value === null) return true;
  const trimmed = header.value.trim();
  if (trimmed === '') return true;
  if (!STRICT_CONTENT_LENGTH_RE.test(trimmed)) return false;
  const declared = Number(trimmed);
  return Number.isSafeInteger(declared) && declared <= maxBytes;
}

function hasUnsafeOwnKey(obj: Record<string, unknown>): boolean {
  try {
    return (
      Object.hasOwn(obj, '__proto__') ||
      Object.hasOwn(obj, 'constructor') ||
      Object.hasOwn(obj, 'prototype')
    );
  } catch {
    return true;
  }
}

function readOwnDataProp(
  obj: Record<string, unknown>,
  key: string
): {
  readonly present: boolean;
  readonly valid: boolean;
  readonly value: unknown;
} {
  try {
    if (!Object.hasOwn(obj, key)) {
      return { present: false, valid: true, value: undefined };
    }
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc || !('value' in desc)) {
      return { present: true, valid: false, value: undefined };
    }
    return { present: true, valid: true, value: desc.value };
  } catch {
    return { present: false, valid: false, value: undefined };
  }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNullableFiniteNumber(value: unknown): value is number | null {
  return value === null || isFiniteNumber(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function readDenseArray(
  raw: unknown,
  maxLength: number
): readonly unknown[] | null {
  if (!safeIsArray(raw)) return null;
  let len: number;
  try {
    len = raw.length;
  } catch {
    return null;
  }
  if (!Number.isSafeInteger(len) || len < 0 || len > maxLength) {
    return null;
  }
  const out: unknown[] = [];
  for (let i = 0; i < len; i += 1) {
    try {
      if (!Object.hasOwn(raw, i)) return null;
      const desc = Object.getOwnPropertyDescriptor(raw, i);
      if (!desc || !('value' in desc)) return null;
      out.push(desc.value);
    } catch {
      return null;
    }
  }
  return out;
}

function isStringArray(raw: unknown, maxLength: number): raw is string[] {
  const arr = readDenseArray(raw, maxLength);
  if (!arr) return false;
  for (let i = 0; i < arr.length; i += 1) {
    if (typeof arr[i] !== 'string') return false;
  }
  return true;
}

function isValidComboAllocation(raw: unknown): boolean {
  if (!isPlainRecord(raw) || hasUnsafeOwnKey(raw)) return false;
  const itemSlug = readOwnDataProp(raw, 'itemSlug');
  const itemName = readOwnDataProp(raw, 'itemName');
  const offerId = readOwnDataProp(raw, 'offerId');
  const offerTitle = readOwnDataProp(raw, 'offerTitle');
  const offerUrl = readOwnDataProp(raw, 'offerUrl');
  const platform = readOwnDataProp(raw, 'platform');
  const storeKey = readOwnDataProp(raw, 'storeKey');
  const merchantId = readOwnDataProp(raw, 'merchantId');
  const merchantName = readOwnDataProp(raw, 'merchantName');
  const isOfficial = readOwnDataProp(raw, 'isOfficial');
  const riskScore = readOwnDataProp(raw, 'riskScore');
  const trustScore = readOwnDataProp(raw, 'trustScore');
  const priceVnd = readOwnDataProp(raw, 'priceVnd');
  const displayName = readOwnDataProp(raw, 'display_name');

  if (
    !itemSlug.present ||
    !itemSlug.valid ||
    typeof itemSlug.value !== 'string' ||
    !itemName.present ||
    !itemName.valid ||
    typeof itemName.value !== 'string' ||
    !offerId.present ||
    !offerId.valid ||
    typeof offerId.value !== 'string' ||
    !offerTitle.present ||
    !offerTitle.valid ||
    typeof offerTitle.value !== 'string' ||
    !offerUrl.present ||
    !offerUrl.valid ||
    typeof offerUrl.value !== 'string' ||
    !platform.present ||
    !platform.valid ||
    typeof platform.value !== 'string' ||
    !storeKey.present ||
    !storeKey.valid ||
    typeof storeKey.value !== 'string' ||
    !merchantId.present ||
    !merchantId.valid ||
    !isNullableString(merchantId.value) ||
    !merchantName.present ||
    !merchantName.valid ||
    typeof merchantName.value !== 'string' ||
    !isOfficial.present ||
    !isOfficial.valid ||
    typeof isOfficial.value !== 'boolean' ||
    !riskScore.present ||
    !riskScore.valid ||
    !isNullableFiniteNumber(riskScore.value) ||
    !trustScore.present ||
    !trustScore.valid ||
    !isNullableFiniteNumber(trustScore.value) ||
    !priceVnd.present ||
    !priceVnd.valid ||
    !isFiniteNumber(priceVnd.value)
  ) {
    return false;
  }

  if (
    displayName.present &&
    (!displayName.valid ||
      (displayName.value !== undefined &&
        typeof displayName.value !== 'string'))
  ) {
    return false;
  }

  return true;
}

function isValidComboStoreGroup(raw: unknown): boolean {
  if (!isPlainRecord(raw) || hasUnsafeOwnKey(raw)) return false;
  const storeKey = readOwnDataProp(raw, 'storeKey');
  const merchantId = readOwnDataProp(raw, 'merchantId');
  const merchantName = readOwnDataProp(raw, 'merchantName');
  const platform = readOwnDataProp(raw, 'platform');
  const isOfficial = readOwnDataProp(raw, 'isOfficial');
  const riskScore = readOwnDataProp(raw, 'riskScore');
  const trustScore = readOwnDataProp(raw, 'trustScore');
  const itemCount = readOwnDataProp(raw, 'itemCount');
  const itemsSubtotalVnd = readOwnDataProp(raw, 'itemsSubtotalVnd');
  const shippingVnd = readOwnDataProp(raw, 'shippingVnd');
  const storeTotalVnd = readOwnDataProp(raw, 'storeTotalVnd');
  const items = readOwnDataProp(raw, 'items');
  const trustBadge = readOwnDataProp(raw, 'trustBadge');

  if (
    !storeKey.present ||
    !storeKey.valid ||
    typeof storeKey.value !== 'string' ||
    !merchantId.present ||
    !merchantId.valid ||
    !isNullableString(merchantId.value) ||
    !merchantName.present ||
    !merchantName.valid ||
    typeof merchantName.value !== 'string' ||
    !platform.present ||
    !platform.valid ||
    typeof platform.value !== 'string' ||
    !isOfficial.present ||
    !isOfficial.valid ||
    typeof isOfficial.value !== 'boolean' ||
    !riskScore.present ||
    !riskScore.valid ||
    !isNullableFiniteNumber(riskScore.value) ||
    !trustScore.present ||
    !trustScore.valid ||
    !isNullableFiniteNumber(trustScore.value) ||
    !itemCount.present ||
    !itemCount.valid ||
    !isFiniteNumber(itemCount.value) ||
    !itemsSubtotalVnd.present ||
    !itemsSubtotalVnd.valid ||
    !isFiniteNumber(itemsSubtotalVnd.value) ||
    !shippingVnd.present ||
    !shippingVnd.valid ||
    !isFiniteNumber(shippingVnd.value) ||
    !storeTotalVnd.present ||
    !storeTotalVnd.valid ||
    !isFiniteNumber(storeTotalVnd.value) ||
    !items.present ||
    !items.valid ||
    !trustBadge.present ||
    !trustBadge.valid
  ) {
    return false;
  }

  const groupItems = readDenseArray(items.value, MAX_COMBO_PAYLOAD_ITEMS);
  if (!groupItems) return false;
  for (let i = 0; i < groupItems.length; i += 1) {
    if (!isValidComboAllocation(groupItems[i])) return false;
  }

  if (!isPlainRecord(trustBadge.value) || hasUnsafeOwnKey(trustBadge.value)) {
    return false;
  }
  const verifiedSafe = readOwnDataProp(trustBadge.value, 'verifiedSafe');
  if (
    !verifiedSafe.present ||
    !verifiedSafe.valid ||
    typeof verifiedSafe.value !== 'boolean'
  ) {
    return false;
  }

  return true;
}

function isValidComboPlan(
  raw: unknown,
  expectedKind: 'single_store' | 'multi_store'
): boolean {
  if (raw === null) return true;
  if (!isPlainRecord(raw) || hasUnsafeOwnKey(raw)) return false;

  const kind = readOwnDataProp(raw, 'kind');
  const distinctStoreCount = readOwnDataProp(raw, 'distinctStoreCount');
  const itemsSubtotalVnd = readOwnDataProp(raw, 'itemsSubtotalVnd');
  const shippingVnd = readOwnDataProp(raw, 'shippingVnd');
  const totalVnd = readOwnDataProp(raw, 'totalVnd');
  const allOfficial = readOwnDataProp(raw, 'allOfficial');
  const avgTrustScore = readOwnDataProp(raw, 'avgTrustScore');
  const allocations = readOwnDataProp(raw, 'allocations');
  const storeGroups = readOwnDataProp(raw, 'storeGroups');

  if (
    !kind.present ||
    !kind.valid ||
    kind.value !== expectedKind ||
    !distinctStoreCount.present ||
    !distinctStoreCount.valid ||
    !isFiniteNumber(distinctStoreCount.value) ||
    !itemsSubtotalVnd.present ||
    !itemsSubtotalVnd.valid ||
    !isFiniteNumber(itemsSubtotalVnd.value) ||
    !shippingVnd.present ||
    !shippingVnd.valid ||
    !isFiniteNumber(shippingVnd.value) ||
    !totalVnd.present ||
    !totalVnd.valid ||
    !isFiniteNumber(totalVnd.value) ||
    !allOfficial.present ||
    !allOfficial.valid ||
    typeof allOfficial.value !== 'boolean' ||
    !avgTrustScore.present ||
    !avgTrustScore.valid ||
    !isNullableFiniteNumber(avgTrustScore.value) ||
    !allocations.present ||
    !allocations.valid ||
    !storeGroups.present ||
    !storeGroups.valid
  ) {
    return false;
  }

  const allocList = readDenseArray(
    allocations.value,
    MAX_COMBO_PAYLOAD_ALLOCATIONS
  );
  if (!allocList) return false;
  for (let i = 0; i < allocList.length; i += 1) {
    if (!isValidComboAllocation(allocList[i])) return false;
  }

  const groupList = readDenseArray(
    storeGroups.value,
    MAX_COMBO_PAYLOAD_STORE_GROUPS
  );
  if (!groupList) return false;
  for (let i = 0; i < groupList.length; i += 1) {
    if (!isValidComboStoreGroup(groupList[i])) return false;
  }

  return true;
}

function isValidComboItemSummary(raw: unknown): boolean {
  if (!isPlainRecord(raw) || hasUnsafeOwnKey(raw)) return false;

  const requestedSlug = readOwnDataProp(raw, 'requestedSlug');
  const resolvedSlug = readOwnDataProp(raw, 'resolvedSlug');
  const itemSlug = readOwnDataProp(raw, 'itemSlug');
  const masterProductId = readOwnDataProp(raw, 'masterProductId');
  const name = readOwnDataProp(raw, 'name');
  const displayName = readOwnDataProp(raw, 'display_name');
  const displayNames = readOwnDataProp(raw, 'displayNames');
  const brand = readOwnDataProp(raw, 'brand');
  const categorySlug = readOwnDataProp(raw, 'categorySlug');
  const productHref = readOwnDataProp(raw, 'productHref');
  const sizeRequired = readOwnDataProp(raw, 'sizeRequired');
  const retiredVariant = readOwnDataProp(raw, 'retiredVariant');
  const found = readOwnDataProp(raw, 'found');
  const offerCount = readOwnDataProp(raw, 'offerCount');

  if (
    !requestedSlug.present ||
    !requestedSlug.valid ||
    typeof requestedSlug.value !== 'string' ||
    !resolvedSlug.present ||
    !resolvedSlug.valid ||
    !isNullableString(resolvedSlug.value) ||
    !itemSlug.present ||
    !itemSlug.valid ||
    !isNullableString(itemSlug.value) ||
    !masterProductId.present ||
    !masterProductId.valid ||
    !isNullableString(masterProductId.value) ||
    !name.present ||
    !name.valid ||
    typeof name.value !== 'string' ||
    !brand.present ||
    !brand.valid ||
    !isNullableString(brand.value) ||
    !categorySlug.present ||
    !categorySlug.valid ||
    !isNullableString(categorySlug.value) ||
    !productHref.present ||
    !productHref.valid ||
    !isNullableString(productHref.value) ||
    !sizeRequired.present ||
    !sizeRequired.valid ||
    typeof sizeRequired.value !== 'boolean' ||
    !retiredVariant.present ||
    !retiredVariant.valid ||
    typeof retiredVariant.value !== 'boolean' ||
    !found.present ||
    !found.valid ||
    typeof found.value !== 'boolean' ||
    !offerCount.present ||
    !offerCount.valid ||
    !isFiniteNumber(offerCount.value)
  ) {
    return false;
  }

  if (
    displayName.present &&
    (!displayName.valid ||
      (displayName.value !== undefined &&
        typeof displayName.value !== 'string'))
  ) {
    return false;
  }

  if (displayNames.present && displayNames.value !== undefined) {
    if (
      !displayNames.valid ||
      !isPlainRecord(displayNames.value) ||
      hasUnsafeOwnKey(displayNames.value)
    ) {
      return false;
    }
    for (const locKey of ['vi', 'en'] as const) {
      const locProp = readOwnDataProp(displayNames.value, locKey);
      if (
        locProp.present &&
        (!locProp.valid ||
          (locProp.value !== undefined && typeof locProp.value !== 'string'))
      ) {
        return false;
      }
    }
  }

  return true;
}

function isValidComboDiagnostics(raw: unknown): boolean {
  if (!isPlainRecord(raw) || hasUnsafeOwnKey(raw)) return false;

  const itemCount = readOwnDataProp(raw, 'itemCount');
  const maxStores = readOwnDataProp(raw, 'maxStores');
  const minTrust = readOwnDataProp(raw, 'minTrust');
  const officialOnly = readOwnDataProp(raw, 'officialOnly');
  const shippingVndPerOrder = readOwnDataProp(raw, 'shippingVndPerOrder');
  const searchNodesVisited = readOwnDataProp(raw, 'searchNodesVisited');
  const maxSearchNodes = readOwnDataProp(raw, 'maxSearchNodes');
  const nodeCapReached = readOwnDataProp(raw, 'nodeCapReached');
  const candidateCapPerItem = readOwnDataProp(raw, 'candidateCapPerItem');
  const candidateTrimmed = readOwnDataProp(raw, 'candidateTrimmed');
  const searchComplete = readOwnDataProp(raw, 'searchComplete');
  const itemDiagnostics = readOwnDataProp(raw, 'itemDiagnostics');

  if (
    !itemCount.present ||
    !itemCount.valid ||
    !isFiniteNumber(itemCount.value) ||
    !maxStores.present ||
    !maxStores.valid ||
    !isFiniteNumber(maxStores.value) ||
    !minTrust.present ||
    !minTrust.valid ||
    !isFiniteNumber(minTrust.value) ||
    !officialOnly.present ||
    !officialOnly.valid ||
    typeof officialOnly.value !== 'boolean' ||
    !shippingVndPerOrder.present ||
    !shippingVndPerOrder.valid ||
    !isFiniteNumber(shippingVndPerOrder.value) ||
    !searchNodesVisited.present ||
    !searchNodesVisited.valid ||
    !isFiniteNumber(searchNodesVisited.value) ||
    !maxSearchNodes.present ||
    !maxSearchNodes.valid ||
    !isFiniteNumber(maxSearchNodes.value) ||
    !nodeCapReached.present ||
    !nodeCapReached.valid ||
    typeof nodeCapReached.value !== 'boolean' ||
    !candidateCapPerItem.present ||
    !candidateCapPerItem.valid ||
    !isFiniteNumber(candidateCapPerItem.value) ||
    !candidateTrimmed.present ||
    !candidateTrimmed.valid ||
    typeof candidateTrimmed.value !== 'boolean' ||
    !searchComplete.present ||
    !searchComplete.valid ||
    typeof searchComplete.value !== 'boolean' ||
    !itemDiagnostics.present ||
    !itemDiagnostics.valid
  ) {
    return false;
  }

  const diagItems = readDenseArray(
    itemDiagnostics.value,
    MAX_COMBO_PAYLOAD_ITEMS
  );
  if (!diagItems) return false;
  for (let i = 0; i < diagItems.length; i += 1) {
    const entry = diagItems[i];
    if (!isPlainRecord(entry) || hasUnsafeOwnKey(entry)) return false;
  }

  return true;
}

export function parseComboCartApiPayload(
  raw: unknown
): ComboCartApiPayload | null {
  if (!isPlainRecord(raw) || hasUnsafeOwnKey(raw)) {
    return null;
  }

  const query = readOwnDataProp(raw, 'query');
  const items = readOwnDataProp(raw, 'items');
  const missingSlugs = readOwnDataProp(raw, 'missingSlugs');
  const singleStoreBest = readOwnDataProp(raw, 'singleStoreBest');
  const multiStoreOptimal = readOwnDataProp(raw, 'multiStoreOptimal');
  const savingsVsSingleStoreVnd = readOwnDataProp(
    raw,
    'savingsVsSingleStoreVnd'
  );
  const savingsVsSingleStorePct = readOwnDataProp(
    raw,
    'savingsVsSingleStorePct'
  );
  const cheapestPerItemSubtotalVnd = readOwnDataProp(
    raw,
    'cheapestPerItemSubtotalVnd'
  );
  const uncoveredSlugs = readOwnDataProp(raw, 'uncoveredSlugs');
  const merchantBadges = readOwnDataProp(raw, 'merchantBadges');
  const diagnostics = readOwnDataProp(raw, 'diagnostics');

  if (
    !query.present ||
    !query.valid ||
    !isPlainRecord(query.value) ||
    hasUnsafeOwnKey(query.value) ||
    !items.present ||
    !items.valid ||
    !missingSlugs.present ||
    !missingSlugs.valid ||
    !singleStoreBest.present ||
    !singleStoreBest.valid ||
    !multiStoreOptimal.present ||
    !multiStoreOptimal.valid ||
    !savingsVsSingleStoreVnd.present ||
    !savingsVsSingleStoreVnd.valid ||
    !isFiniteNumber(savingsVsSingleStoreVnd.value) ||
    !savingsVsSingleStorePct.present ||
    !savingsVsSingleStorePct.valid ||
    !isFiniteNumber(savingsVsSingleStorePct.value) ||
    !cheapestPerItemSubtotalVnd.present ||
    !cheapestPerItemSubtotalVnd.valid ||
    !isNullableFiniteNumber(cheapestPerItemSubtotalVnd.value) ||
    !uncoveredSlugs.present ||
    !uncoveredSlugs.valid ||
    !merchantBadges.present ||
    !merchantBadges.valid ||
    !diagnostics.present ||
    !diagnostics.valid
  ) {
    return null;
  }

  const queryItems = readOwnDataProp(query.value, 'items');
  const queryOfficialOnly = readOwnDataProp(query.value, 'officialOnly');
  const queryMinTrust = readOwnDataProp(query.value, 'minTrust');
  const queryMaxStores = readOwnDataProp(query.value, 'maxStores');
  const queryShippingVnd = readOwnDataProp(query.value, 'shippingVnd');

  if (
    !queryItems.present ||
    !queryItems.valid ||
    !isStringArray(queryItems.value, MAX_COMBO_PAYLOAD_ITEMS) ||
    !queryOfficialOnly.present ||
    !queryOfficialOnly.valid ||
    typeof queryOfficialOnly.value !== 'boolean' ||
    !queryMinTrust.present ||
    !queryMinTrust.valid ||
    !isFiniteNumber(queryMinTrust.value) ||
    !queryMaxStores.present ||
    !queryMaxStores.valid ||
    !isFiniteNumber(queryMaxStores.value) ||
    !queryShippingVnd.present ||
    !queryShippingVnd.valid ||
    !isFiniteNumber(queryShippingVnd.value)
  ) {
    return null;
  }

  const itemList = readDenseArray(items.value, MAX_COMBO_PAYLOAD_ITEMS);
  if (!itemList) return null;
  for (let i = 0; i < itemList.length; i += 1) {
    if (!isValidComboItemSummary(itemList[i])) return null;
  }

  if (
    !isStringArray(missingSlugs.value, MAX_COMBO_PAYLOAD_ITEMS) ||
    !isStringArray(uncoveredSlugs.value, MAX_COMBO_PAYLOAD_ITEMS)
  ) {
    return null;
  }

  const badgeList = readDenseArray(
    merchantBadges.value,
    MAX_COMBO_PAYLOAD_BADGES
  );
  if (!badgeList) return null;
  for (let i = 0; i < badgeList.length; i += 1) {
    const badge = badgeList[i];
    if (!isPlainRecord(badge) || hasUnsafeOwnKey(badge)) return null;
  }

  if (
    !isValidComboPlan(singleStoreBest.value, 'single_store') ||
    !isValidComboPlan(multiStoreOptimal.value, 'multi_store') ||
    !isValidComboDiagnostics(diagnostics.value)
  ) {
    return null;
  }

  return raw as unknown as ComboCartApiPayload;
}

export function parseComboCartApiEnvelope(
  raw: unknown
): ComboCartApiPayload | null {
  if (!isPlainRecord(raw) || hasUnsafeOwnKey(raw)) {
    return null;
  }
  const okProp = readOwnDataProp(raw, 'ok');
  const dataProp = readOwnDataProp(raw, 'data');
  if (
    !okProp.present ||
    !okProp.valid ||
    okProp.value !== true ||
    !dataProp.present ||
    !dataProp.valid
  ) {
    return null;
  }
  return parseComboCartApiPayload(dataProp.value);
}

export function resolveComboHttpErrorKey(status: number): ComboFetchErrorKey {
  if (typeof status !== 'number' || !Number.isInteger(status)) {
    return 'comboFetchError';
  }
  if (status === 429) return 'comboRateLimitError';
  if (status === 400) return 'comboInvalidRequestError';
  return 'comboFetchError';
}

export { cancelUnreadResponseBody };

export async function fetchComboCartPlan(
  requestUrl: string,
  signal: AbortSignal
): Promise<
  | { kind: 'aborted' }
  | { kind: 'http_error'; errorKey: ComboFetchErrorKey }
  | { kind: 'ok'; data: ComboCartApiPayload }
> {
  if (isSignalAborted(signal)) {
    return { kind: 'aborted' };
  }

  const fetchPromise = Promise.resolve(
    fetch(requestUrl, {
      signal,
      redirect: 'error',
    })
  );
  const racedFetch = await raceComboPromiseWithSignal(fetchPromise, signal);
  if (racedFetch.aborted) {
    fetchPromise.then((lateRes) => {
      cancelUnreadResponseBody(lateRes);
    }, noopCombo);
    return { kind: 'aborted' };
  }

  const res = racedFetch.value as Response | null | undefined;
  if (res === null || res === undefined || typeof res !== 'object') {
    return { kind: 'http_error', errorKey: 'comboFetchError' };
  }

  if (isSignalAborted(signal)) {
    cancelUnreadResponseBody(res);
    return { kind: 'aborted' };
  }

  let resType: unknown;
  let resOk: unknown;
  let resStatus: unknown;
  try {
    resType = (res as { type?: unknown }).type;
    resOk = (res as { ok?: unknown }).ok;
    resStatus = (res as { status?: unknown }).status;
  } catch {
    cancelUnreadResponseBody(res);
    return { kind: 'http_error', errorKey: 'comboFetchError' };
  }

  if (resType !== undefined) {
    if (typeof resType !== 'string') {
      cancelUnreadResponseBody(res);
      return { kind: 'http_error', errorKey: 'comboFetchError' };
    }
    const normalizedType = resType.trim().toLowerCase();
    if (
      normalizedType !== 'basic' &&
      normalizedType !== 'cors' &&
      normalizedType !== 'default'
    ) {
      cancelUnreadResponseBody(res);
      return { kind: 'http_error', errorKey: 'comboFetchError' };
    }
  }

  if (
    typeof resOk !== 'boolean' ||
    typeof resStatus !== 'number' ||
    !Number.isInteger(resStatus) ||
    resStatus < 100 ||
    resStatus > 599
  ) {
    cancelUnreadResponseBody(res);
    return { kind: 'http_error', errorKey: 'comboFetchError' };
  }

  if (!resOk || resStatus < 200 || resStatus >= 300) {
    cancelUnreadResponseBody(res);
    return {
      kind: 'http_error',
      errorKey: resolveComboHttpErrorKey(resStatus),
    };
  }

  if (resStatus === 204 || resStatus === 205) {
    cancelUnreadResponseBody(res);
    return { kind: 'http_error', errorKey: 'comboFetchError' };
  }

  if (
    !isComboJsonContentType(res) ||
    !isComboBoundedContentLength(res, MAX_COMBO_CART_RESPONSE_BYTES)
  ) {
    cancelUnreadResponseBody(res);
    return { kind: 'http_error', errorKey: 'comboFetchError' };
  }

  if (isSignalAborted(signal)) {
    cancelUnreadResponseBody(res);
    return { kind: 'aborted' };
  }

  let hasReadableBody = false;
  try {
    const body = (res as { body?: { getReader?: unknown } | null }).body;
    hasReadableBody = typeof body?.getReader === 'function';
  } catch {
    cancelUnreadResponseBody(res);
    return { kind: 'http_error', errorKey: 'comboFetchError' };
  }

  let rawJson: unknown = null;
  if (hasReadableBody) {
    const bounded = await readBoundedJsonResponse(
      res,
      MAX_COMBO_CART_RESPONSE_BYTES,
      signal
    );
    if (!bounded.ok) {
      cancelUnreadResponseBody(res);
      if (bounded.aborted || isSignalAborted(signal)) {
        return { kind: 'aborted' };
      }
      return { kind: 'http_error', errorKey: 'comboFetchError' };
    }
    rawJson = bounded.value;
  } else {
    let textFn: (() => Promise<string>) | null = null;
    let jsonFn: (() => Promise<unknown>) | null = null;
    try {
      const candidateText = (res as { text?: unknown }).text;
      const candidateJson = (res as { json?: unknown }).json;
      textFn =
        typeof candidateText === 'function'
          ? (candidateText as () => Promise<string>)
          : null;
      jsonFn =
        typeof candidateJson === 'function'
          ? (candidateJson as () => Promise<unknown>)
          : null;
    } catch {
      cancelUnreadResponseBody(res);
      return { kind: 'http_error', errorKey: 'comboFetchError' };
    }

    if (textFn) {
      try {
        const textPromise = Promise.resolve().then(() => textFn.call(res));
        const racedText = await raceComboPromiseWithSignal(textPromise, signal);
        if (racedText.aborted || isSignalAborted(signal)) {
          cancelUnreadResponseBody(res);
          return { kind: 'aborted' };
        }
        const rawText = racedText.value;
        if (
          typeof rawText !== 'string' ||
          rawText.length > MAX_COMBO_CART_RESPONSE_BYTES ||
          utf8ByteLength(rawText) > MAX_COMBO_CART_RESPONSE_BYTES ||
          rawText.trim().length === 0
        ) {
          cancelUnreadResponseBody(res);
          return { kind: 'http_error', errorKey: 'comboFetchError' };
        }
        rawJson = JSON.parse(rawText) as unknown;
      } catch (err) {
        cancelUnreadResponseBody(res);
        if (isSignalAborted(signal) || isComboAbortError(err)) {
          return { kind: 'aborted' };
        }
        return { kind: 'http_error', errorKey: 'comboFetchError' };
      }
    } else if (jsonFn) {
      try {
        const jsonPromise = Promise.resolve().then(() => jsonFn.call(res));
        const racedJson = await raceComboPromiseWithSignal(jsonPromise, signal);
        if (racedJson.aborted || isSignalAborted(signal)) {
          cancelUnreadResponseBody(res);
          return { kind: 'aborted' };
        }
        rawJson = racedJson.value;
      } catch (err) {
        cancelUnreadResponseBody(res);
        if (isSignalAborted(signal) || isComboAbortError(err)) {
          return { kind: 'aborted' };
        }
        return { kind: 'http_error', errorKey: 'comboFetchError' };
      }
    } else {
      cancelUnreadResponseBody(res);
      return { kind: 'http_error', errorKey: 'comboFetchError' };
    }
  }

  if (isSignalAborted(signal)) {
    return { kind: 'aborted' };
  }

  const parsedPayload = parseComboCartApiEnvelope(rawJson);
  if (!parsedPayload) {
    return { kind: 'http_error', errorKey: 'comboFetchError' };
  }

  return { kind: 'ok', data: parsedPayload };
}

export function resolveComboCatchErrorKey(
  err: unknown,
  aborted = false
): 'comboFetchError' | null {
  if (aborted || isComboAbortError(err)) {
    return null;
  }
  return 'comboFetchError';
}

export interface StartComboCartPlanFetchParams {
  readonly requestUrl: string;
  readonly generation: number;
  readonly requestGenerationRef: { current: number };
  readonly mountedRef: { current: boolean };
  readonly signal: AbortSignal;
  readonly setLoading: (loading: boolean) => void;
  readonly setFetchError: (error: string | null) => void;
  readonly setResult: (data: ComboCartApiPayload) => void;
  readonly translate: (key: ComboFetchErrorKey) => string;
  readonly fetchPlan?: typeof fetchComboCartPlan;
}

export function startComboCartPlanFetch({
  requestUrl,
  generation,
  requestGenerationRef,
  mountedRef,
  signal,
  setLoading,
  setFetchError,
  setResult,
  translate,
  fetchPlan = fetchComboCartPlan,
}: StartComboCartPlanFetchParams): Promise<void> {
  const isStale = (): boolean =>
    !mountedRef.current ||
    requestGenerationRef.current !== generation ||
    isSignalAborted(signal);

  if (isStale()) {
    return Promise.resolve();
  }

  setLoading(true);
  setFetchError(null);

  return Promise.resolve()
    .then(() => fetchPlan(requestUrl, signal))
    .then((outcome) => {
      if (isStale() || outcome.kind === 'aborted') return;
      if (outcome.kind === 'http_error') {
        setFetchError(translate(outcome.errorKey));
        return;
      }
      setResult(outcome.data);
      setFetchError(null);
    })
    .catch((err: unknown) => {
      if (isStale()) return;
      const errKey = resolveComboCatchErrorKey(err, isSignalAborted(signal));
      if (errKey) {
        setFetchError(translate(errKey));
      }
    })
    .finally(() => {
      if (!isStale()) {
        setLoading(false);
      }
    });
}

export type ComboUrlSyncDecision = 'skip_initial' | 'apply';

export function resolveComboUrlSyncDecision(params: {
  readonly initialSkippedUrl: string | null;
  readonly nextUrlKey: string;
  readonly allowReset: boolean;
}): ComboUrlSyncDecision {
  if (
    params.initialSkippedUrl !== null &&
    !params.allowReset &&
    params.nextUrlKey === params.initialSkippedUrl
  ) {
    return 'skip_initial';
  }
  return 'apply';
}

export function shouldShowComboBoundedSearchNote(
  result: Pick<
    ComboCartApiPayload,
    'singleStoreBest' | 'multiStoreOptimal' | 'diagnostics'
  >
): boolean {
  return (
    !result.diagnostics.searchComplete &&
    Boolean(result.singleStoreBest || result.multiStoreOptimal)
  );
}

export function doesComboResultMatchQueryState(
  result: Pick<ComboCartApiPayload, 'query'> | null | undefined,
  state: ComboCartQueryState
): boolean {
  if (!result?.query) return false;
  if (
    Boolean(result.query.officialOnly) !== Boolean(state.officialOnly) ||
    result.query.minTrust !== state.minTrust ||
    result.query.maxStores !== state.maxStores ||
    result.query.shippingVnd !== state.shippingVnd
  ) {
    return false;
  }
  if (
    !Array.isArray(result.query.items) ||
    result.query.items.length !== state.items.length
  ) {
    return false;
  }
  for (let i = 0; i < state.items.length; i++) {
    if (
      (result.query.items[i] ?? '').toLowerCase() !==
      (state.items[i] ?? '').toLowerCase()
    ) {
      return false;
    }
  }
  return true;
}

export interface ComboOgExportEligibility {
  readonly canExport: boolean;
  readonly minTrustValid: boolean;
  readonly shippingPresetValid: boolean;
  readonly maxStoresValid: boolean;
  readonly resultMatchesUi: boolean;
  readonly downloadUrl: string | null;
}

export function evaluateComboOgExportEligibility(params: {
  readonly state: ComboCartQueryState;
  readonly loading: boolean;
  readonly fetchError: string | null;
  readonly result: ComboCartApiPayload | null;
  readonly locale: string;
}): ComboOgExportEligibility {
  const { state, loading, fetchError, result, locale } = params;
  const hasEnoughItems =
    state.items.length >= COMBO_CART_MIN_ITEMS &&
    state.items.length <= COMBO_CART_MAX_ITEMS;
  const minTrustValid = isOgComboMinTrust(state.minTrust);
  const shippingPresetValid = isOgComboShippingPreset(state.shippingVnd);
  const maxStoresValid = isOgComboMaxStores(state.maxStores);
  const resultMatchesUi =
    !loading &&
    !fetchError &&
    result !== null &&
    result.missingSlugs.length === 0 &&
    result.items.filter((item) => item.found).length >= COMBO_CART_MIN_ITEMS &&
    doesComboResultMatchQueryState(result, state);

  const eligible =
    hasEnoughItems &&
    minTrustValid &&
    shippingPresetValid &&
    maxStoresValid &&
    resultMatchesUi;

  if (!eligible) {
    return {
      canExport: false,
      minTrustValid,
      shippingPresetValid,
      maxStoresValid,
      resultMatchesUi,
      downloadUrl: null,
    };
  }

  const url = buildOgTruthCardPath({
    type: 'combo',
    items: state.items,
    officialOnly: state.officialOnly,
    minTrust: state.minTrust,
    maxStores: state.maxStores,
    shippingVnd: state.shippingVnd,
    format: 'social',
    download: true,
    locale,
  });

  if (!url || url === SHARE_IMAGE.url) {
    return {
      canExport: false,
      minTrustValid,
      shippingPresetValid,
      maxStoresValid,
      resultMatchesUi,
      downloadUrl: null,
    };
  }

  return {
    canExport: true,
    minTrustValid,
    shippingPresetValid,
    maxStoresValid,
    resultMatchesUi,
    downloadUrl: url,
  };
}

function hasAnyComboParam(searchParams: Pick<URLSearchParams, 'has'>): boolean {
  return (
    searchParams.has('items') ||
    searchParams.has('officialOnly') ||
    searchParams.has('minTrust') ||
    searchParams.has('maxStores') ||
    searchParams.has('shippingVnd')
  );
}

/**
 * Listens to App Router query changes inside a Suspense boundary so soft
 * <Link href="/watchlist?items=..."> navigations hydrate combo state without
 * interfering with cached static rendering.
 */
function ComboParamsFromUrl({
  lastSyncedApiUrlRef,
  onUrlState,
}: {
  readonly lastSyncedApiUrlRef: React.RefObject<string | null>;
  readonly onUrlState: (next: ComboCartQueryState) => void;
}) {
  const searchParams = useSearchParams();
  const hasCombo = hasAnyComboParam(searchParams);
  const parsed = parseComboCartQueryState(searchParams);
  const parsedKey = buildComboCartApiUrl(parsed);
  const hadComboRef = useRef(hasCombo);

  useEffect(() => {
    if (!hasCombo && !hadComboRef.current) return;
    hadComboRef.current = hasCombo;
    if (lastSyncedApiUrlRef.current === parsedKey) return;
    lastSyncedApiUrlRef.current = parsedKey;
    onUrlState(hasCombo ? parsed : DEFAULT_QUERY_STATE);
  }, [hasCombo, lastSyncedApiUrlRef, onUrlState, parsed, parsedKey]);

  return null;
}

export interface QuickPickCandidate {
  slug: string;
  name: string;
  fromWatchlist: boolean;
  minPrice: number;
}

/**
 * Builds quick-pick suggestions with watched items first, followed by
 * category-diverse catalog products (round-robin across distinct categories
 * before repeating a category).
 */
export function buildQuickPickCandidates(
  watchedItems: readonly Pick<
    WatchlistItem,
    'slug' | 'name' | 'priceWhenAdded'
  >[],
  catalogProducts: readonly MasterProduct[],
  limit = 12
): QuickPickCandidate[] {
  const out: QuickPickCandidate[] = [];
  const seen = new Set<string>();
  const addCandidate = (
    slug: string,
    name: string,
    fromWatchlist: boolean,
    minPrice: number
  ) => {
    if (!isSafeComboSlugToken(slug)) return;
    const lower = slug.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    out.push({ slug, name: name || slug, fromWatchlist, minPrice });
  };

  for (const w of watchedItems) {
    addCandidate(w.slug, w.name, true, w.priceWhenAdded || 0);
  }

  if (out.length >= limit) {
    return out;
  }

  const buckets = new Map<string, MasterProduct[]>();
  for (const p of catalogProducts) {
    if (!isSafeComboSlugToken(p.slug)) continue;
    const lower = p.slug.toLowerCase();
    if (seen.has(lower)) continue;
    const cat =
      getMasterProductCategorySlug(p) ||
      (typeof p.category_id === 'string' && p.category_id.trim()) ||
      'uncategorized';
    let bucket = buckets.get(cat);
    if (!bucket) {
      bucket = [];
      buckets.set(cat, bucket);
    }
    bucket.push(p);
  }

  const categoryLists = Array.from(buckets.values());
  const cursors = categoryLists.map(() => 0);
  while (out.length < limit) {
    let addedInRound = false;
    for (let i = 0; i < categoryLists.length && out.length < limit; i += 1) {
      const list = categoryLists[i]!;
      while (cursors[i]! < list.length) {
        const product = list[cursors[i]!]!;
        cursors[i]! += 1;
        const prevLen = out.length;
        addCandidate(
          product.slug,
          product.name,
          false,
          Number(product.min_price || 0)
        );
        if (out.length > prevLen) {
          addedInRound = true;
          break;
        }
      }
    }
    if (!addedInRound) break;
  }

  return out;
}

export interface WatchlistComboOptimizerProps {
  watchedItems: readonly WatchlistItem[];
  catalogProducts: readonly MasterProduct[];
  locale: string;
  /** SSR / unit-test overrides */
  initialSelectedSlugs?: readonly string[];
  initialOptions?: Partial<Omit<ComboCartQueryState, 'items'>>;
  initialResult?: ComboCartApiPayload | null;
}

export default function WatchlistComboOptimizer({
  watchedItems,
  catalogProducts,
  locale,
  initialSelectedSlugs,
  initialOptions,
  initialResult,
}: WatchlistComboOptimizerProps) {
  const t = useTranslations('watchlist');
  const sectionId = useId();

  const initialCleanSlugs = useMemo(
    () =>
      initialSelectedSlugs
        ? parseComboCartItemsQueryParam(initialSelectedSlugs.join(','))
        : [],
    [initialSelectedSlugs]
  );

  const initialStateSnapshot = useMemo<ComboCartQueryState>(
    () => ({
      items: initialCleanSlugs,
      officialOnly: Boolean(initialOptions?.officialOnly),
      minTrust:
        initialOptions?.minTrust !== undefined
          ? clampComboMinTrust(initialOptions.minTrust)
          : DEFAULT_QUERY_STATE.minTrust,
      maxStores:
        initialOptions?.maxStores !== undefined
          ? clampComboMaxStores(initialOptions.maxStores)
          : DEFAULT_QUERY_STATE.maxStores,
      shippingVnd:
        initialOptions?.shippingVnd !== undefined
          ? clampComboShippingVnd(initialOptions.shippingVnd)
          : DEFAULT_QUERY_STATE.shippingVnd,
    }),
    [initialCleanSlugs, initialOptions]
  );

  const [selectedSlugs, setSelectedSlugs] = useState<string[]>(
    initialStateSnapshot.items
  );
  const [officialOnly, setOfficialOnly] = useState<boolean>(
    initialStateSnapshot.officialOnly
  );
  const [minTrust, setMinTrust] = useState<number>(
    initialStateSnapshot.minTrust
  );
  const [maxStores, setMaxStores] = useState<number>(
    initialStateSnapshot.maxStores
  );
  const [shippingVnd, setShippingVnd] = useState<number>(
    initialStateSnapshot.shippingVnd
  );
  const [shippingDraft, setShippingDraft] = useState<string>(
    String(initialStateSnapshot.shippingVnd)
  );

  const [customInput, setCustomInput] = useState('');
  const [inputError, setInputError] = useState<string | null>(null);
  const [copiedShareLink, setCopiedShareLink] = useState(false);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [result, setResult] = useState<ComboCartApiPayload | null>(
    initialResult ?? null
  );

  // Store the exact initial query URL key so StrictMode double-mounts skip the
  // initial SSR-hydrated fetch deterministically without mutating a one-shot boolean.
  const initialSkippedUrlRef = useRef<string | null>(
    initialResult && initialStateSnapshot.items.length >= COMBO_CART_MIN_ITEMS
      ? buildComboCartApiUrl(initialStateSnapshot, locale)
      : null
  );
  const lastSyncedApiUrlRef = useRef<string | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const requestGenerationRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestGenerationRef.current += 1;
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  const applyUrlState = useCallback(
    (
      parsed: ComboCartQueryState,
      options?: { readonly allowReset?: boolean }
    ) => {
      const nextKey = buildComboCartApiUrl(parsed, locale);
      if (
        resolveComboUrlSyncDecision({
          initialSkippedUrl: initialSkippedUrlRef.current,
          nextUrlKey: nextKey,
          allowReset: Boolean(options?.allowReset),
        }) === 'skip_initial'
      ) {
        return;
      }
      initialSkippedUrlRef.current = null;
      setSelectedSlugs(parsed.items);
      setOfficialOnly(parsed.officialOnly);
      setMinTrust(parsed.minTrust);
      setMaxStores(parsed.maxStores);
      setShippingVnd(parsed.shippingVnd);
      setShippingDraft(String(parsed.shippingVnd));
    },
    [locale]
  );

  // Hydrate `?items=...` on client mount and stay synced on browser Back/Forward
  // without clobbering `?add=`, `?target=`, `?unsubscribe=`, or `history.state`.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncFromWindowLocation = (allowReset: boolean) => {
      const sp = new URLSearchParams(window.location.search);
      const hasCombo = hasAnyComboParam(sp);
      if (!hasCombo && !allowReset) return;
      const parsed = hasCombo
        ? parseComboCartQueryState(sp)
        : DEFAULT_QUERY_STATE;
      const nextKey = buildComboCartApiUrl(parsed);
      lastSyncedApiUrlRef.current = nextKey;
      applyUrlState(parsed, { allowReset });
    };

    syncFromWindowLocation(false);
    const onPopState = () => syncFromWindowLocation(true);
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [applyUrlState]);

  const syncComboUrlState = useCallback((nextState: ComboCartQueryState) => {
    if (typeof window === 'undefined') return;
    const now = new URL(window.location.href);
    const nextParams = mergeComboCartSearchParams(now.search, nextState, {
      stripTransient: false,
    });
    lastSyncedApiUrlRef.current = buildComboCartApiUrl(nextState);
    const qs = nextParams.toString();
    const nextHref = `${now.pathname}${qs ? `?${qs}` : ''}${now.hash}`;
    window.history.replaceState(window.history.state, '', nextHref);
  }, []);

  const applyComboUpdate = useCallback(
    (patch: Partial<ComboCartQueryState>) => {
      const nextState: ComboCartQueryState = {
        items: patch.items ?? selectedSlugs,
        officialOnly: patch.officialOnly ?? officialOnly,
        minTrust: patch.minTrust ?? minTrust,
        maxStores: patch.maxStores ?? maxStores,
        shippingVnd: patch.shippingVnd ?? shippingVnd,
      };
      initialSkippedUrlRef.current = null;
      if (patch.items !== undefined) setSelectedSlugs(nextState.items);
      if (patch.officialOnly !== undefined) {
        setOfficialOnly(nextState.officialOnly);
      }
      if (patch.minTrust !== undefined) setMinTrust(nextState.minTrust);
      if (patch.maxStores !== undefined) setMaxStores(nextState.maxStores);
      if (patch.shippingVnd !== undefined) {
        setShippingVnd(nextState.shippingVnd);
      }
      syncComboUrlState(nextState);
    },
    [
      maxStores,
      minTrust,
      officialOnly,
      selectedSlugs,
      shippingVnd,
      syncComboUrlState,
    ]
  );

  // Fetch optimized plans from GET /api/v1/rate/combo-cart with AbortController
  useEffect(() => {
    const generation = requestGenerationRef.current + 1;
    requestGenerationRef.current = generation;

    if (selectedSlugs.length < COMBO_CART_MIN_ITEMS) {
      setLoading(false);
      setFetchError(null);
      if (initialSkippedUrlRef.current === null) {
        setResult(null);
      }
      return;
    }

    const requestUrl = buildComboCartApiUrl(
      {
        items: selectedSlugs,
        officialOnly,
        minTrust,
        maxStores,
        shippingVnd,
      },
      locale
    );

    if (
      initialSkippedUrlRef.current !== null &&
      requestUrl === initialSkippedUrlRef.current &&
      retryNonce === 0
    ) {
      return;
    }

    const controller = new AbortController();

    const timer = setTimeout(() => {
      void startComboCartPlanFetch({
        requestUrl,
        generation,
        requestGenerationRef,
        mountedRef,
        signal: controller.signal,
        setLoading,
        setFetchError,
        setResult,
        translate: (key) => t(key),
      });
    }, 120);

    return () => {
      clearTimeout(timer);
      if (requestGenerationRef.current === generation) {
        requestGenerationRef.current += 1;
      }
      try {
        controller.abort();
      } catch {
        // Ignore abort errors from custom or already-finalized controllers.
      }
    };
  }, [
    locale,
    maxStores,
    minTrust,
    officialOnly,
    retryNonce,
    selectedSlugs,
    shippingVnd,
    t,
  ]);

  const productNameBySlug = useMemo(() => {
    const loc = toFormatLocale(locale);
    const map = new Map<string, string>();
    for (const p of catalogProducts) {
      if (p.slug) {
        map.set(
          p.slug.toLowerCase(),
          formatProductDisplayTitle(p, loc, {
            categorySlug: getMasterProductCategorySlug(p),
          })
        );
      }
    }
    for (const w of watchedItems) {
      if (w.slug) map.set(w.slug.toLowerCase(), w.name);
    }
    if (result?.items) {
      for (const item of result.items) {
        if (item.found && item.requestedSlug) {
          const slugKey = item.requestedSlug.toLowerCase();
          map.set(
            slugKey,
            resolveComboApiItemDisplayName(item, locale, map.get(slugKey))
          );
        }
      }
    }
    return map;
  }, [catalogProducts, locale, result, watchedItems]);

  const quickPickCandidates = useMemo(
    () => buildQuickPickCandidates(watchedItems, catalogProducts, 12),
    [catalogProducts, watchedItems]
  );

  const selectedLowerSet = useMemo(
    () => new Set(selectedSlugs.map((s) => s.toLowerCase())),
    [selectedSlugs]
  );

  const handleToggleSlug = (slug: string) => {
    setInputError(null);
    const lower = slug.toLowerCase();
    if (selectedLowerSet.has(lower)) {
      applyComboUpdate({
        items: selectedSlugs.filter((s) => s.toLowerCase() !== lower),
      });
      return;
    }
    if (!isSafeComboSlugToken(slug)) {
      setInputError(t('comboInvalidSlugError'));
      return;
    }
    if (selectedSlugs.length >= COMBO_CART_MAX_ITEMS) {
      setInputError(t('comboMaxItemsError', { max: COMBO_CART_MAX_ITEMS }));
      return;
    }
    applyComboUpdate({ items: [...selectedSlugs, slug] });
  };

  const handleAddCustomSlug = (e: React.FormEvent) => {
    e.preventDefault();
    setInputError(null);
    const raw = customInput.trim();
    if (!raw) return;

    // Allow picking by exact product name or slug from catalog/watchlist.
    const matchedCatalog =
      catalogProducts.find(
        (p) =>
          p.slug.toLowerCase() === raw.toLowerCase() ||
          p.name.toLowerCase() === raw.toLowerCase()
      ) ??
      watchedItems.find(
        (w) =>
          w.slug.toLowerCase() === raw.toLowerCase() ||
          w.name.toLowerCase() === raw.toLowerCase()
      );
    const candidateSlug = matchedCatalog?.slug ?? raw;

    if (!isSafeComboSlugToken(candidateSlug)) {
      setInputError(t('comboInvalidSlugError'));
      return;
    }
    if (selectedLowerSet.has(candidateSlug.toLowerCase())) {
      setInputError(t('comboDuplicateSlugError'));
      return;
    }
    if (selectedSlugs.length >= COMBO_CART_MAX_ITEMS) {
      setInputError(t('comboMaxItemsError', { max: COMBO_CART_MAX_ITEMS }));
      return;
    }
    applyComboUpdate({ items: [...selectedSlugs, candidateSlug] });
    setCustomInput('');
  };

  const handleClearSelection = () => {
    setInputError(null);
    setResult(null);
    setFetchError(null);
    applyComboUpdate({ items: [] });
  };

  const handleCopyShareLink = async () => {
    if (
      typeof window === 'undefined' ||
      typeof navigator === 'undefined' ||
      !navigator.clipboard?.writeText ||
      selectedSlugs.length === 0
    ) {
      return;
    }
    const now = new URL(window.location.href);
    const params = mergeComboCartSearchParams(
      now.search,
      {
        items: selectedSlugs,
        officialOnly,
        minTrust,
        maxStores,
        shippingVnd,
      },
      { stripTransient: true }
    );
    const qs = params.toString();
    const shareUrl = `${now.origin}${now.pathname}${qs ? `?${qs}` : ''}`;
    try {
      await navigator.clipboard.writeText(shareUrl);
      if (!mountedRef.current) return;
      setCopiedShareLink(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => {
        if (mountedRef.current) {
          setCopiedShareLink(false);
        }
      }, 2200);
    } catch {
      // Clipboard write unavailable
    }
  };

  const handleRetry = () => {
    if (selectedSlugs.length < COMBO_CART_MIN_ITEMS) return;
    initialSkippedUrlRef.current = null;
    setRetryNonce((n) => n + 1);
  };

  const ogExport = useMemo(
    () =>
      evaluateComboOgExportEligibility({
        state: {
          items: selectedSlugs,
          officialOnly,
          minTrust,
          maxStores,
          shippingVnd,
        },
        loading,
        fetchError,
        result,
        locale,
      }),
    [
      fetchError,
      loading,
      locale,
      maxStores,
      minTrust,
      officialOnly,
      result,
      selectedSlugs,
      shippingVnd,
    ]
  );

  const showOgGatingHint =
    selectedSlugs.length >= COMBO_CART_MIN_ITEMS &&
    (!ogExport.minTrustValid || !ogExport.shippingPresetValid);

  const snappedMinTrust = Math.max(
    0,
    Math.min(100, Math.round(minTrust / 5) * 5)
  );

  const handleDownloadComboPng = () => {
    if (
      typeof window === 'undefined' ||
      !ogExport.canExport ||
      !ogExport.downloadUrl
    ) {
      return;
    }
    const a = document.createElement('a');
    a.href = ogExport.downloadUrl;
    a.download = buildComboTruthCardFilename(selectedSlugs, 'social');
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const retiredItems = useMemo(
    () => (result?.items ?? []).filter((item) => item.retiredVariant),
    [result]
  );

  const uncoveredDetails = useMemo(() => {
    if (!result) return [];
    const bySlug = new Map(
      result.items.map((item) => [item.requestedSlug.toLowerCase(), item])
    );
    const seen = new Set<string>();
    const out: Array<{
      slug: string;
      name: string;
      retiredVariant: boolean;
      missing: boolean;
      productHref: string | null;
    }> = [];
    const pushDiag = (rawSlug: string) => {
      const lower = rawSlug.toLowerCase();
      if (seen.has(lower)) return;
      seen.add(lower);
      const summary = bySlug.get(lower);
      out.push({
        slug: rawSlug,
        name: summary
          ? resolveComboApiItemDisplayName(
              summary,
              locale,
              productNameBySlug.get(lower) ?? rawSlug
            )
          : (productNameBySlug.get(lower) ?? rawSlug),
        retiredVariant: Boolean(summary?.retiredVariant),
        missing: summary
          ? !summary.found
          : result.missingSlugs.includes(rawSlug),
        productHref: sanitizeComboProductHref(summary?.productHref),
      });
    };
    for (const slug of result.uncoveredSlugs) pushDiag(slug);
    for (const item of result.items) {
      if (item.retiredVariant) pushDiag(item.requestedSlug);
    }
    return out;
  }, [locale, productNameBySlug, result]);

  const renderPlanCard = (
    plan: ComboCartApiPlan | null,
    variant: 'single' | 'multi'
  ) => {
    const isSingle = variant === 'single';
    const title = isSingle ? t('comboPlanATitle') : t('comboPlanBTitle');
    const subtitle = isSingle
      ? t('comboPlanASubtitle')
      : t('comboPlanBSubtitle');
    const emptyText = isSingle
      ? t('comboPlanAEmpty')
      : result && !result.diagnostics.searchComplete
        ? t('comboPlanBIncomplete')
        : t('comboPlanBEmpty');
    const isMultiWinner =
      !isSingle &&
      Boolean(plan) &&
      Boolean(
        result?.savingsVsSingleStoreVnd && result.savingsVsSingleStoreVnd > 0
      );

    return (
      <Card
        data-testid={
          isSingle ? 'combo-plan-single-store' : 'combo-plan-multi-store'
        }
        className={cn(
          'flex h-full flex-col p-[16px]',
          isMultiWinner
            ? 'border-ink-success'
            : 'border-[var(--rate-glass-border)]'
        )}
      >
        <div className="mb-[16px] flex flex-wrap items-start justify-between gap-[8px]">
          <div>
            <Badge
              variant={isSingle ? 'outline' : 'success'}
              className="mb-[8px]"
            >
              {isSingle ? t('comboPlanABadge') : t('comboPlanBBadge')}
            </Badge>
            <h3 className="mt-[0px]! mb-[4px]! text-[18px]! leading-[1.35]! font-bold! text-fg-primary!">
              {title}
            </h3>
            <p className="mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
              {subtitle}
            </p>
          </div>
          {plan && (
            <div className="text-right">
              <div
                className={cn(
                  'rate-tabular text-[22px] leading-tight font-bold',
                  isMultiWinner ? 'text-ink-success' : 'text-fg-primary'
                )}
              >
                {formatPriceVnd(plan.totalVnd, locale)}
              </div>
              <div className="rate-tabular text-[13px] text-fg-secondary">
                {t('comboStoresCount', { count: plan.distinctStoreCount })}
              </div>
            </div>
          )}
        </div>

        {!plan ? (
          <div className="mt-auto rounded-[10px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[16px] text-[13px] text-fg-secondary">
            {emptyText}
          </div>
        ) : (
          <>
            <div className="rate-tabular mb-[16px] flex flex-wrap items-center justify-between gap-[8px] rounded-[10px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] px-[16px] py-[8px] text-[13px] text-fg-secondary">
              <span>
                {t('comboSubtotalLabel')}{' '}
                <strong className="text-fg-primary">
                  {formatPriceVnd(plan.itemsSubtotalVnd, locale)}
                </strong>
              </span>
              <span>
                {t('comboShippingLabel')}{' '}
                <strong className="text-fg-primary">
                  {formatPriceVnd(plan.shippingVnd, locale)}
                </strong>
              </span>
              {plan.avgTrustScore !== null && (
                <span>
                  {t('comboAvgTrustLabel')}{' '}
                  <strong className="text-fg-primary">
                    {formatComboTrustScore(plan.avgTrustScore, locale)}/100
                  </strong>
                </span>
              )}
            </div>

            <div className="flex flex-col gap-[16px]">
              {plan.storeGroups.map((group) => {
                const groupTrust = formatComboTrustScore(
                  group.trustScore,
                  locale
                );
                const isVerifiedSafe = Boolean(group.trustBadge?.verifiedSafe);
                return (
                  <div
                    key={`${variant}-${group.storeKey}`}
                    className="rounded-[10px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-elevated p-[16px]"
                  >
                    <div className="mb-[8px] flex flex-wrap items-start justify-between gap-[8px]">
                      <div>
                        <div className="flex flex-wrap items-center gap-[8px]">
                          <Badge variant="brand" className="uppercase">
                            {locale !== 'vi' &&
                            VIETNAMESE_PLATFORMS.has(
                              group.platform.trim().toLowerCase()
                            ) ? (
                              <span lang="vi">
                                {displayPlatformLabel(group.platform)}
                              </span>
                            ) : (
                              displayPlatformLabel(group.platform)
                            )}
                          </Badge>
                          <span className="font-semibold text-fg-primary">
                            <ContentText
                              text={group.merchantName}
                              locale={locale}
                            />
                          </span>
                          {group.isOfficial && (
                            <Badge variant="info">
                              {t('officialMallBadge')}
                            </Badge>
                          )}
                          {isVerifiedSafe && (
                            <Badge
                              variant="success"
                              data-testid="combo-verified-safe-badge"
                            >
                              <CatalogUiIcon
                                name="shieldCheck"
                                aria-hidden="true"
                              />
                              {t('comboVerifiedSafeBadge')}
                            </Badge>
                          )}
                        </div>
                        <div className="mt-[4px] flex items-center gap-[4px] text-[13px] text-fg-secondary">
                          <CatalogUiIcon
                            name="shop"
                            aria-hidden="true"
                            className="shrink-0"
                          />
                          {groupTrust !== null
                            ? t('comboStoreTrust', { score: groupTrust })
                            : t('comboStoreTrustUnknown')}
                        </div>
                      </div>
                      <div className="rate-tabular text-right">
                        <div className="font-bold text-fg-primary">
                          {formatPriceVnd(group.storeTotalVnd, locale)}
                        </div>
                        {group.shippingVnd > 0 && (
                          <div className="text-[13px] text-fg-secondary">
                            {t('comboStoreShippingNote', {
                              price: formatPriceVnd(group.shippingVnd, locale),
                            })}
                          </div>
                        )}
                      </div>
                    </div>

                    <ul className="m-[0px]! flex list-none flex-col gap-[8px] border-t-[1px] border-solid border-border-strong/50 p-[0px] pt-[8px]">
                      {group.items.map((alloc) => {
                        const safeHref = sanitizeComboOfferHref(alloc.offerUrl);
                        const allocDisplayName =
                          alloc.display_name?.trim() ||
                          productNameBySlug.get(alloc.itemSlug.toLowerCase()) ||
                          alloc.itemName;
                        return (
                          <li
                            key={`${group.storeKey}-${alloc.itemSlug}-${alloc.offerId}`}
                            className="flex flex-wrap items-center justify-between gap-[8px] text-[13px]"
                          >
                            <div className="max-w-full min-w-0">
                              <div className="font-medium text-fg-primary">
                                <ContentText
                                  text={allocDisplayName}
                                  locale={locale}
                                />
                              </div>
                              <div className="max-w-[min(340px,100%)] truncate text-fg-secondary">
                                <ContentText
                                  text={alloc.offerTitle}
                                  locale={locale}
                                />
                              </div>
                            </div>
                            <div className="rate-tabular flex shrink-0 items-center gap-[8px]">
                              <span className="font-semibold text-fg-primary">
                                {formatPriceVnd(alloc.priceVnd, locale)}
                              </span>
                              {safeHref && (
                                <Button
                                  variant="outline"
                                  size="sm"
                                  wrap
                                  asChild
                                  className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                                >
                                  {(() => {
                                    const outbound = buildAffiliateOutboundLink(
                                      safeHref,
                                      {
                                        placement: 'combo_cart',
                                        baseRel: 'noopener noreferrer nofollow',
                                      }
                                    );
                                    return (
                                      <a
                                        href={outbound.href}
                                        target="_blank"
                                        rel={
                                          outbound.isAffiliate
                                            ? 'noopener noreferrer nofollow sponsored'
                                            : 'noopener noreferrer nofollow'
                                        }
                                      >
                                        {t('comboBuyAtStoreLink')}
                                      </a>
                                    );
                                  })()}
                                </Button>
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </Card>
    );
  };

  return (
    <section
      aria-labelledby={`${sectionId}-title`}
      aria-busy={loading}
      data-testid="watchlist-combo-optimizer"
      className="rate-scoreboard-dark rate-surface-dark mb-[24px] p-[16px] md:p-[24px]"
    >
      <Suspense fallback={null}>
        <ComboParamsFromUrl
          lastSyncedApiUrlRef={lastSyncedApiUrlRef}
          onUrlState={applyUrlState}
        />
      </Suspense>
      <div className="mb-[16px] flex flex-col items-start justify-between gap-[16px] lg:flex-row lg:items-center">
        <div>
          <span className="rate-eyebrow mb-[8px]">{t('comboEyebrow')}</span>
          <h2
            id={`${sectionId}-title`}
            className="mt-[0px]! mb-[4px]! text-[22px]! leading-[1.3]! font-bold! text-fg-primary!"
          >
            {t('comboTitle')}
          </h2>
          <p className="mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
            {t('comboSubtitle')}
          </p>
        </div>

        <div className="flex flex-wrap gap-[8px]">
          {selectedSlugs.length > 0 && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              wrap
              onClick={handleClearSelection}
              data-testid="combo-clear-btn"
              className="min-h-11 motion-reduce:transition-none sm:min-h-9"
            >
              {t('comboClearBtn')}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            wrap
            disabled={!ogExport.canExport}
            onClick={handleDownloadComboPng}
            title={t('comboExportOgPngTitle')}
            aria-describedby={
              showOgGatingHint ? `${sectionId}-og-gating-hint` : undefined
            }
            data-testid="combo-export-og-png-btn"
            className="min-h-11 motion-reduce:transition-none sm:min-h-9"
          >
            <CatalogUiIcon name="download" aria-hidden="true" />
            {t('comboExportOgPngBtn')}
          </Button>
          <Button
            type="button"
            variant={
              selectedSlugs.length < COMBO_CART_MIN_ITEMS
                ? 'outline'
                : 'primary'
            }
            size="sm"
            wrap
            disabled={selectedSlugs.length < COMBO_CART_MIN_ITEMS}
            onClick={() => void handleCopyShareLink()}
            data-testid="combo-copy-share-btn"
            className="min-h-11 motion-reduce:transition-none sm:min-h-9"
          >
            <CatalogUiIcon name="link45Deg" aria-hidden="true" />
            {copiedShareLink
              ? t('comboCopiedShareBtn')
              : t('comboCopyShareBtn')}
          </Button>
        </div>
      </div>

      {/* Product Selector Chips & Custom Slug Input */}
      <div className="mb-[16px] rounded-[10px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[16px]">
        <div className="mb-[8px] flex flex-wrap items-center justify-between gap-[8px]">
          <span className="text-[13px] font-semibold text-fg-primary">
            {t('comboSelectedCountLabel', {
              count: selectedSlugs.length,
              min: COMBO_CART_MIN_ITEMS,
              max: COMBO_CART_MAX_ITEMS,
            })}
          </span>
          {selectedSlugs.length < COMBO_CART_MIN_ITEMS && (
            <span className="text-[13px] text-ink-warning">
              {t('comboPickAtLeastTwo')}
            </span>
          )}
        </div>

        {selectedSlugs.length > 0 && (
          <div
            className="mb-[16px] flex max-w-full min-w-0 flex-nowrap gap-[8px] overflow-x-auto pb-[4px] snap-x snap-proximity [scrollbar-width:thin] sm:flex-wrap sm:overflow-visible sm:pb-[0px]"
            data-testid="combo-selected-chips"
          >
            {selectedSlugs.map((slug) => {
              const displayName =
                productNameBySlug.get(slug.toLowerCase()) ?? slug;
              return (
                <Badge
                  key={slug}
                  variant="brand"
                  className="max-w-full shrink-0 snap-start text-left whitespace-normal"
                >
                  <span>{displayName}</span>
                  <button
                    type="button"
                    onClick={() => handleToggleSlug(slug)}
                    aria-label={`${t('comboRemoveChipAria')}: ${displayName}`}
                    className="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center rounded-[var(--rate-radius-btn)] border-none bg-[transparent] p-[0px] text-current transition-colors hover:bg-fg-primary/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none sm:h-7 sm:min-h-0 sm:w-7 sm:min-w-0"
                  >
                    <CatalogUiIcon name="x" aria-hidden="true" />
                  </button>
                </Badge>
              );
            })}
          </div>
        )}

        <form
          onSubmit={handleAddCustomSlug}
          className="mb-[16px] flex flex-col gap-[8px] sm:flex-row sm:items-end"
        >
          <div className="min-w-0 flex-1">
            <label
              htmlFor={`${sectionId}-slug-input`}
              className="mb-[4px] block text-[13px] font-medium text-fg-secondary"
            >
              {t('comboInputLabel')}
            </label>
            <Input
              id={`${sectionId}-slug-input`}
              list={`${sectionId}-catalog-datalist`}
              type="text"
              value={customInput}
              onChange={(e) => {
                setCustomInput(e.target.value);
                setInputError(null);
              }}
              placeholder={t('comboInputPlaceholder')}
              className="min-h-11 bg-elevated px-[10px] text-[13px] sm:h-9 sm:min-h-9"
            />
            <datalist id={`${sectionId}-catalog-datalist`}>
              {catalogProducts.slice(0, 40).map((p) => (
                <option key={p.id} value={p.slug}>
                  {p.name}
                </option>
              ))}
            </datalist>
          </div>
          <Button
            type="submit"
            variant="outline"
            size="sm"
            wrap
            disabled={selectedSlugs.length >= COMBO_CART_MAX_ITEMS}
            className={cn(
              'w-full shrink-0 sm:w-auto',
              'min-h-11 motion-reduce:transition-none sm:min-h-9'
            )}
          >
            <CatalogUiIcon name="plus" aria-hidden="true" />
            {t('comboAddBtn')}
          </Button>
        </form>

        {inputError && (
          <div
            role="alert"
            className="mb-[8px] flex items-center gap-[6px] text-[13px] text-ink-danger"
          >
            <CatalogUiIcon
              name="exclamationTriangle"
              aria-hidden="true"
              className="shrink-0"
            />
            {inputError}
          </div>
        )}

        {quickPickCandidates.length > 0 && (
          <div>
            <div className="mb-[8px] text-[13px] text-fg-secondary">
              {t('comboQuickPickLabel')}
            </div>
            <div
              className={cn(
                scrollStyles.scrollFadeX,
                scrollStyles.scrollFadeRail,
                'max-w-full min-w-0 snap-x snap-proximity [scrollbar-width:thin]',
                'flex flex-nowrap gap-[8px] overflow-x-auto pb-[4px]'
              )}
              role="group"
              aria-label={t('comboQuickPickLabel')}
            >
              {quickPickCandidates.map((cand) => {
                const isSelected = selectedLowerSet.has(
                  cand.slug.toLowerCase()
                );
                const disabled =
                  !isSelected && selectedSlugs.length >= COMBO_CART_MAX_ITEMS;
                return (
                  <Button
                    key={cand.slug}
                    type="button"
                    variant={isSelected ? 'primary' : 'outline'}
                    size="sm"
                    aria-pressed={isSelected}
                    disabled={disabled}
                    onClick={() => handleToggleSlug(cand.slug)}
                    className={cn(
                      'shrink-0 whitespace-nowrap',
                      'min-h-11 snap-start motion-reduce:transition-none sm:min-h-9'
                    )}
                  >
                    {cand.name}
                    {cand.minPrice > 0 &&
                      ` (${formatPriceVnd(cand.minPrice, locale)})`}
                  </Button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Optimizer Controls */}
      <div className="mb-[16px] grid grid-cols-1 items-end gap-[16px] sm:grid-cols-2 lg:grid-cols-4">
        <div className="flex min-h-11 min-w-0 items-center gap-[8px] sm:min-h-9">
          <input
            id={`${sectionId}-official-only`}
            type="checkbox"
            checked={officialOnly}
            onChange={(e) =>
              applyComboUpdate({ officialOnly: e.target.checked })
            }
            className="h-4 w-4 shrink-0 cursor-pointer accent-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
          />
          <label
            htmlFor={`${sectionId}-official-only`}
            className="cursor-pointer text-[13px] font-medium text-fg-primary"
          >
            {t('comboOfficialOnlyLabel')}
          </label>
        </div>

        <div className="min-w-0">
          <label
            htmlFor={`${sectionId}-min-trust`}
            className="mb-[4px] flex justify-between text-[13px] text-fg-secondary"
          >
            <span>{t('comboMinTrustLabel')}</span>
            <strong className="rate-tabular text-fg-primary">
              {formatNumber(minTrust, locale)}/100
            </strong>
          </label>
          <input
            id={`${sectionId}-min-trust`}
            type="range"
            min={0}
            max={100}
            step={5}
            value={minTrust}
            onChange={(e) =>
              applyComboUpdate({ minTrust: clampComboMinTrust(e.target.value) })
            }
            className="block h-11 w-full cursor-pointer accent-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:h-9"
          />
        </div>

        <div className="min-w-0">
          <label
            htmlFor={`${sectionId}-max-stores`}
            className="mb-[4px] block text-[13px] text-fg-secondary"
          >
            {t('comboMaxStoresLabel')}
          </label>
          <Select
            size="sm"
            id={`${sectionId}-max-stores`}
            value={maxStores}
            onChange={(e) =>
              applyComboUpdate({
                maxStores: clampComboMaxStores(e.target.value),
              })
            }
            className="min-h-11 bg-elevated sm:min-h-9"
          >
            {[1, 2, 3, 4, 5].map((n) => (
              <option key={n} value={n}>
                {t('comboStoresCount', { count: n })}
              </option>
            ))}
          </Select>
        </div>

        <div className="min-w-0">
          <label
            htmlFor={`${sectionId}-shipping-vnd`}
            className="mb-[4px] block text-[13px] text-fg-secondary"
          >
            {t('comboShippingPerStoreLabel')}
          </label>
          <Input
            id={`${sectionId}-shipping-vnd`}
            list={`${sectionId}-shipping-presets`}
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            maxLength={7}
            value={shippingDraft}
            onChange={(e) => {
              const digits = e.target.value.replace(/\D/g, '');
              setShippingDraft(digits);
              applyComboUpdate({
                shippingVnd: clampComboShippingVnd(digits || '0'),
              });
            }}
            onBlur={() => setShippingDraft(String(shippingVnd))}
            className="rate-tabular min-h-11 bg-elevated px-[10px] text-[13px] sm:h-9 sm:min-h-9"
          />
          <datalist id={`${sectionId}-shipping-presets`}>
            {OG_COMBO_SHIPPING_PRESETS.map((preset) => (
              <option key={preset} value={String(preset)}>
                {formatPriceVnd(preset, locale)}
              </option>
            ))}
          </datalist>
        </div>
      </div>

      {showOgGatingHint && (
        <div
          id={`${sectionId}-og-gating-hint`}
          role="status"
          data-testid="combo-og-gating-hint"
          className="mb-[16px] flex flex-col gap-[8px] rounded-[10px] border-[1px] border-solid border-ink-warning bg-[var(--rate-glass-bg)] px-[16px] py-[8px] text-[13px] text-ink-warning"
        >
          {!ogExport.minTrustValid && (
            <div className="flex flex-wrap items-center justify-between gap-[8px]">
              <span>{t('comboOgInvalidMinTrustHint', { minTrust })}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                wrap
                data-testid="combo-og-snap-mintrust-btn"
                onClick={() => applyComboUpdate({ minTrust: snappedMinTrust })}
                className="min-h-11 motion-reduce:transition-none sm:min-h-9"
              >
                {t('comboOgSnapMinTrustBtn', { target: snappedMinTrust })}
              </Button>
            </div>
          )}
          {!ogExport.shippingPresetValid && (
            <div className="flex flex-col gap-[4px]">
              <span>{t('comboOgInvalidShippingHint')}</span>
              <div className="flex flex-wrap gap-[4px]">
                {OG_COMBO_SHIPPING_PRESETS.map((preset) => (
                  <Button
                    key={preset}
                    type="button"
                    variant="outline"
                    size="sm"
                    wrap
                    data-testid={`combo-og-shipping-preset-${preset}`}
                    aria-label={formatPriceVnd(preset, locale)}
                    onClick={() => {
                      setShippingDraft(String(preset));
                      applyComboUpdate({ shippingVnd: preset });
                    }}
                    className="rate-tabular min-h-11 motion-reduce:transition-none sm:min-h-9"
                  >
                    {preset === 0
                      ? formatPriceVnd(0, locale)
                      : `${preset / 1000}k`}
                  </Button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Results / Loading / Error / Empty States */}
      {selectedSlugs.length < COMBO_CART_MIN_ITEMS ? (
        <div
          className="rounded-[10px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[16px] text-center text-[13px] text-fg-secondary"
          data-testid="combo-empty-state"
        >
          {t('comboEmptyPrompt', {
            min: COMBO_CART_MIN_ITEMS,
            max: COMBO_CART_MAX_ITEMS,
          })}
        </div>
      ) : loading && !result ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="combo-loading-state"
          className="rounded-[10px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[24px] text-center text-[13px] text-fg-primary"
        >
          {t('comboLoading')}
        </div>
      ) : fetchError ? (
        <div
          role="alert"
          data-testid="combo-error-state"
          className="flex flex-wrap items-center justify-between gap-[8px] rounded-[10px] border-[1px] border-solid border-ink-danger bg-status-bad-bg p-[16px] text-status-bad-fg"
        >
          <span className="flex items-center gap-[6px] text-[13px]">
            <CatalogUiIcon
              name="exclamationTriangle"
              aria-hidden="true"
              className="shrink-0"
            />
            {fetchError}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            wrap
            onClick={handleRetry}
            className="min-h-11 motion-reduce:transition-none sm:min-h-9"
          >
            {t('comboRetryBtn')}
          </Button>
        </div>
      ) : (
        result && (
          <div data-testid="combo-results">
            {loading && (
              <div
                role="status"
                aria-live="polite"
                data-testid="combo-loading-state"
                className="mb-[8px] rounded-[10px] border-[1px] border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] px-[16px] py-[8px] text-[13px] text-fg-secondary"
              >
                {t('comboLoading')}
              </div>
            )}
            {/* Retired Variant / Missing / Uncovered Diagnostics */}
            {(retiredItems.length > 0 || uncoveredDetails.length > 0) && (
              <div
                role="status"
                data-testid="combo-diagnostics-alert"
                className="mb-[16px] rounded-[10px] border-[1px] border-solid border-ink-warning bg-status-warn-bg p-[16px] text-status-warn-fg"
              >
                <div className="mb-[8px] flex items-center gap-[6px] text-[13px] font-semibold text-status-warn-fg">
                  <CatalogUiIcon
                    name="exclamationTriangle"
                    aria-hidden="true"
                    className="shrink-0"
                  />
                  {t('comboDiagnosticsTitle')}
                </div>
                <ul className="m-[0px]! flex list-none flex-col gap-[4px] p-[0px] text-[13px]">
                  {uncoveredDetails.map((diag) => (
                    <li
                      key={diag.slug}
                      className="flex flex-wrap items-center gap-[8px]"
                    >
                      <span>
                        {diag.retiredVariant
                          ? t('comboRetiredVariantDiag', { slug: diag.slug })
                          : diag.missing
                            ? t('comboMissingSlugDiag', { slug: diag.slug })
                            : t('comboUncoveredSlugDiag', { name: diag.name })}
                      </span>
                      {diag.productHref && (
                        <IntentLink
                          href={diag.productHref}
                          data-slot="link"
                          className="text-[13px] font-semibold text-status-warn-fg underline transition-colors hover:text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none"
                        >
                          {diag.retiredVariant
                            ? t('comboChooseLiveVariantLink')
                            : t('comboViewProductLink')}
                        </IntentLink>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Savings Summary Strip / Search Limits Notice */}
            {(result.singleStoreBest ||
              result.multiStoreOptimal ||
              !result.diagnostics.searchComplete) && (
              <div
                className={cn(
                  'mb-[16px] flex flex-wrap items-center justify-between gap-[8px] rounded-[10px] border-[1px] border-solid px-[16px] py-[8px]',
                  result.savingsVsSingleStoreVnd > 0
                    ? 'border-ink-success bg-[var(--rate-score-user-bg)]'
                    : 'border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)]'
                )}
                data-testid="combo-savings-summary"
              >
                <div className="flex items-center gap-[6px] text-[13px] font-semibold text-fg-primary">
                  {result.savingsVsSingleStoreVnd > 0 ? (
                    <>
                      <CatalogUiIcon
                        name="checkCircle"
                        aria-hidden="true"
                        className="shrink-0 text-ink-success"
                      />
                      {t('comboSavingsDelta', {
                        amount: formatPriceVnd(
                          result.savingsVsSingleStoreVnd,
                          locale
                        ),
                        pct: formatPercent(
                          result.savingsVsSingleStorePct,
                          locale,
                          { digits: 1 }
                        ),
                      })}
                    </>
                  ) : result.singleStoreBest ? (
                    t('comboSingleStoreAlreadyBest')
                  ) : result.multiStoreOptimal ? (
                    t('comboMultiStoreOnlyAvailable')
                  ) : (
                    t('comboPlanBIncomplete')
                  )}
                </div>
                {shouldShowComboBoundedSearchNote(result) && (
                  <span className="text-[13px] text-fg-secondary">
                    {t('comboBoundedSearchNote')}
                  </span>
                )}
              </div>
            )}

            {/* Plan A vs Plan B Side by Side */}
            <div className="grid grid-cols-1 gap-[16px] lg:grid-cols-2">
              {renderPlanCard(result.singleStoreBest, 'single')}
              {renderPlanCard(result.multiStoreOptimal, 'multi')}
            </div>
          </div>
        )
      )}
    </section>
  );
}
