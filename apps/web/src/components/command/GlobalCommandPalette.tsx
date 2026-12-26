'use client';

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useLocale, useTranslations } from 'next-intl';
import {
  SpriteIcon,
  type SpriteIconName,
} from '@/components/elementary/IconSprite';
import {
  isAssistantShortcutEvent,
  isRateAssistantEnabled,
  openAssistant,
} from '@/components/assistant/LazyAssistantHost';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  forEachOwnArrayEntry,
  isPlainRecord,
  parseSafeDecimalNumber,
  readSafeOwnProp,
  safeExternalHttpUrl,
  safeIsArray,
  sanitizeInlineText,
} from '@/lib/client-guards';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '@/lib/fetch-response';
import {
  formatListingPrice,
  sanitizeCurrencyPriceValue,
} from '@/lib/locale-format';
import { useRouter } from '@/lib/navigation';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  MAX_VALID_VND_PRICE,
  catalogRowSlug,
  getCategoryRouteHref,
  getMasterProductCategorySlug,
  getMasterProductHref,
  isCanonicalCategorySlug,
  isOrganizationCategorySlug,
  resolveCompareExpertRating5Shown,
  resolveListingPriceCurrency,
  type CanonicalCategorySlug,
} from '@/lib/rate-domain-shell';
import {
  displayedScore5,
  expertScore10ToStars5,
  formatStarsText,
} from '@/lib/rating-display';
import {
  COMMAND_PALETTE_DIALOG_ID,
  consumeCommandPaletteReturnFocus,
} from './CommandPaletteHost';
import styles from './GlobalCommandPalette.module.css';

const SEARCH_DEBOUNCE_MS = 180;
const MIN_CATALOG_QUERY_LEN = 2;
const MAX_CATALOG_RESULTS = 5;
const DEFAULT_EMPTY_CATEGORY_LIMIT = 6;
const FILTERED_CATEGORY_LIMIT = 4;
export const MAX_COMMAND_PALETTE_RESPONSE_BYTES = 524_288;
const MAX_COMMAND_PALETTE_CONTENT_TYPE_LEN = 512;
const JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const STRICT_CONTENT_LENGTH_RE = /^\d+$/;
const ABORTED_COMMAND_PALETTE_RACE = Symbol('aborted_command_palette_race');

const POPULAR_PALETTE_CATEGORIES: readonly CanonicalCategorySlug[] = [
  'smartphones',
  'laptops',
  'tablets',
  'smartwatches',
  'earbuds',
  'tvs',
  'air-conditioners',
  'restaurants',
  'cafes',
  'hotels',
  'banks',
  'cosmetics',
];

const EMBEDDED_HTTP_URL_RE = /https?:\/\/[^\s<>"'`]+/i;
const BARE_URL_CANDIDATE_RE =
  /^(?:www\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?:\/\S*)?$/i;
const TRAILING_URL_PUNCTUATION_RE = /[.,;:!?)'"\]]+$/;
const DIACRITIC_MARKS_RE = /[\u0300-\u036f]/g;

const RETAIL_DOMAIN_LABELS: ReadonlyArray<readonly [string, string]> = [
  ['shopee.vn', 'Shopee'],
  ['shp.ee', 'Shopee'],
  ['lazada.vn', 'Lazada'],
  ['tiki.vn', 'Tiki'],
  ['tikinow.vn', 'Tiki'],
  ['tiktok.com', 'TikTok Shop'],
  ['thegioididong.com', 'TheGioiDiDong'],
  ['tgdd.vn', 'TheGioiDiDong'],
  ['dienmayxanh.com', 'DienMayXanh'],
  ['cellphones.com.vn', 'CellphoneS'],
  ['fptshop.com.vn', 'FPT Shop'],
  ['hoanghamobile.com', 'HoangHa Mobile'],
  ['phongvu.vn', 'PhongVu'],
  ['gearvn.com', 'GearVN'],
  ['hasaki.vn', 'Hasaki'],
  ['concung.com', 'ConCung'],
  ['nhathuoclongchau.com.vn', 'LongChau'],
  ['pharmacity.vn', 'Pharmacity'],
  ['amazon.com', 'Amazon'],
];

export interface DetectedRetailUrl {
  readonly url: string;
  readonly inspectHref: string;
  readonly platform: string;
  readonly host: string;
  readonly isPureUrl: boolean;
}

export interface CommandPaletteCategoryEntry {
  readonly slug: CanonicalCategorySlug;
  readonly label: string;
  readonly href: string;
}

export type CommandPaletteRatingSource = 'buyer' | 'expert';

export interface CommandPaletteProductEntry {
  readonly slug: string;
  readonly name: string;
  readonly brand: string;
  readonly categorySlug: CanonicalCategorySlug;
  readonly href: string;
  readonly priceLabel: string | null;
  readonly starsText: string | null;
  readonly stars5: number | null;
  readonly ratingSource: CommandPaletteRatingSource | null;
}

export type CommandPaletteGroupKind =
  'url' | 'catalog' | 'categories' | 'shortcuts';

export interface CommandPaletteOption {
  readonly id: string;
  readonly group: CommandPaletteGroupKind;
  readonly kind: 'navigate' | 'ask-ai';
  readonly title: string;
  readonly subtitle?: string;
  readonly href?: string;
  readonly starsText?: string | null;
  readonly trailText?: string | null;
  readonly kbd?: string;
  readonly icon: SpriteIconName;
  readonly accent?: boolean;
  readonly isUrlHighlight?: boolean;
}

export interface CommandPaletteCopy {
  readonly inspectUrlTitle: (platform: string) => string;
  readonly dealsLabel: string;
  readonly compareLabel: string;
  readonly intentWatchLabel: string;
  readonly leaderboardLabel: string;
  readonly inspectLabel: string;
  readonly askAiLabel: string;
  readonly searchInspectQuery: (query: string) => string;
}

function foldSearchText(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(DIACRITIC_MARKS_RE, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[-_/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchRetailDomainLabel(hostname: string): string | null {
  const lower = hostname.toLowerCase().replace(/^www\./, '');
  for (const [domain, label] of RETAIL_DOMAIN_LABELS) {
    if (lower === domain || lower.endsWith(`.${domain}`)) {
      return label;
    }
  }
  return null;
}

/**
 * Detects an external product URL pasted into the command palette (full `http(s)://`,
 * mobile share text containing an embedded `http(s)://` link, or bare retail domain path
 * such as `shopee.vn/item-i.1.2`) and builds its 1-Enter `/inspect?url=...` jump target.
 * Rejects `javascript:`, `data:`, credentials, loopback/private hosts, and malformed inputs.
 */
export function detectCommandPaletteRetailUrl(
  rawInput: unknown
): DetectedRetailUrl | null {
  if (typeof rawInput !== 'string') return null;
  const cleaned = sanitizeInlineText(rawInput, 1_024, true);
  if (!cleaned) return null;

  let candidate = '';
  let isPureUrl = false;

  const embeddedMatch = EMBEDDED_HTTP_URL_RE.exec(cleaned);
  if (embeddedMatch && embeddedMatch[0]) {
    const rawMatched = embeddedMatch[0].replace(
      TRAILING_URL_PUNCTUATION_RE,
      ''
    );
    candidate = rawMatched;
    isPureUrl =
      rawMatched.length ===
      cleaned.replace(TRAILING_URL_PUNCTUATION_RE, '').length;
  } else if (
    !cleaned.includes(' ') &&
    cleaned.includes('/') &&
    BARE_URL_CANDIDATE_RE.test(cleaned)
  ) {
    const stripped = cleaned.replace(TRAILING_URL_PUNCTUATION_RE, '');
    const slashIdx = stripped.indexOf('/');
    const hostPart = slashIdx === -1 ? stripped : stripped.slice(0, slashIdx);
    const pathPart = slashIdx === -1 ? '' : stripped.slice(slashIdx);
    if (pathPart.length > 1 && matchRetailDomainLabel(hostPart) !== null) {
      candidate = `https://${stripped}`;
      isPureUrl = true;
    }
  }

  if (!candidate) return null;
  const safeUrl = safeExternalHttpUrl(candidate);
  if (!safeUrl) return null;

  let host = '';
  try {
    host = new URL(safeUrl).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
  if (!host || host === 'rate.vn' || host.endsWith('.rate.vn')) {
    return null;
  }

  const platform = matchRetailDomainLabel(host) ?? host;
  return {
    url: safeUrl,
    inspectHref: `/inspect?url=${encodeURIComponent(safeUrl)}`,
    platform,
    host,
    isPureUrl,
  };
}

/**
 * Filters canonical category entries instantaneously (0ms network cost) using
 * accent-insensitive matching across localized labels and slug tokens.
 */
export function filterCommandPaletteCategories(
  rawQuery: unknown,
  categories: readonly CommandPaletteCategoryEntry[],
  limit?: number
): CommandPaletteCategoryEntry[] {
  const safeCategories: CommandPaletteCategoryEntry[] = [];
  forEachOwnArrayEntry(categories, 64, (entry) => {
    if (!isPlainRecord(entry)) return;
    const rawSlug = readSafeOwnProp(entry, 'slug');
    const rawLabel = readSafeOwnProp(entry, 'label');
    const rawHref = readSafeOwnProp(entry, 'href');
    if (
      !isCanonicalCategorySlug(rawSlug) ||
      typeof rawLabel !== 'string' ||
      !rawLabel.trim()
    ) {
      return;
    }
    safeCategories.push({
      slug: rawSlug,
      label: sanitizeInlineText(rawLabel, 120, true),
      href:
        typeof rawHref === 'string' &&
        /^\/(?![/\\])[^\s]*$/.test(rawHref) &&
        !/\p{Cc}/u.test(rawHref)
          ? rawHref
          : getCategoryRouteHref(rawSlug),
    });
  });

  const query = foldSearchText(sanitizeInlineText(rawQuery, 160, true));
  const maxItems =
    typeof limit === 'number' && Number.isFinite(limit) && limit >= 1
      ? Math.min(Math.floor(limit), 38)
      : query
        ? FILTERED_CATEGORY_LIMIT
        : DEFAULT_EMPTY_CATEGORY_LIMIT;

  if (!query) {
    const bySlug = new Map<
      CanonicalCategorySlug,
      CommandPaletteCategoryEntry
    >();
    for (const item of safeCategories) {
      bySlug.set(item.slug, item);
    }
    const popular: CommandPaletteCategoryEntry[] = [];
    for (const slug of POPULAR_PALETTE_CATEGORIES) {
      if (popular.length >= maxItems) break;
      const found = bySlug.get(slug);
      if (found) popular.push(found);
    }
    for (const item of safeCategories) {
      if (popular.length >= maxItems) break;
      if (!popular.some((p) => p.slug === item.slug)) {
        popular.push(item);
      }
    }
    return popular;
  }

  const tokens = query.split(' ').filter(Boolean);
  const prefixMatches: CommandPaletteCategoryEntry[] = [];
  const substringMatches: CommandPaletteCategoryEntry[] = [];

  for (const item of safeCategories) {
    const foldedLabel = foldSearchText(item.label);
    const foldedSlug = foldSearchText(item.slug);
    const haystack = `${foldedLabel} ${foldedSlug}`;
    const allMatch = tokens.every((tok) => haystack.includes(tok));
    if (!allMatch) continue;
    if (foldedLabel.startsWith(query) || foldedSlug.startsWith(query)) {
      prefixMatches.push(item);
    } else {
      substringMatches.push(item);
    }
  }

  return [...prefixMatches, ...substringMatches].slice(0, maxItems);
}

function noopCommandPalette(): void {}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function hasUnsafeOwnKey(record: Record<string, unknown>): boolean {
  try {
    return (
      Object.hasOwn(record, '__proto__') ||
      Object.hasOwn(record, 'constructor') ||
      Object.hasOwn(record, 'prototype')
    );
  } catch {
    return true;
  }
}

function isCommandPaletteSignalAborted(
  signal: AbortSignal | null | undefined
): boolean {
  if (!signal) return false;
  try {
    return Boolean(signal.aborted);
  } catch {
    return true;
  }
}

async function raceCommandPaletteWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | null | undefined
): Promise<
  { readonly aborted: true } | { readonly aborted: false; readonly value: T }
> {
  if (!signal) {
    return { aborted: false, value: await promise };
  }
  promise.then(noopCommandPalette, noopCommandPalette);
  if (isCommandPaletteSignalAborted(signal)) {
    const raced = await Promise.race([
      promise,
      Promise.resolve(ABORTED_COMMAND_PALETTE_RACE),
    ]);
    if (raced === ABORTED_COMMAND_PALETTE_RACE) {
      return { aborted: true };
    }
    return { aborted: false, value: raced };
  }
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<typeof ABORTED_COMMAND_PALETTE_RACE>(
    (resolve) => {
      onAbort = () => resolve(ABORTED_COMMAND_PALETTE_RACE);
      try {
        signal.addEventListener('abort', onAbort, { once: true });
      } catch {
        resolve(ABORTED_COMMAND_PALETTE_RACE);
      }
    }
  );
  try {
    const raced = await Promise.race([promise, abortPromise]);
    if (raced === ABORTED_COMMAND_PALETTE_RACE) {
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

function readSafeResponseHeader(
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
    const val = (headers as { get: (headerName: string) => unknown }).get(name);
    if (val === null || val === undefined) {
      return { ok: true, value: null };
    }
    return typeof val === 'string' ? { ok: true, value: val } : { ok: false };
  } catch {
    return { ok: false };
  }
}

function hasInvalidJsonContentType(res: unknown): boolean {
  const header = readSafeResponseHeader(res, 'content-type');
  if (!header.ok) return true;
  if (header.value === null) return false;
  const raw = header.value;
  if (
    raw.length > MAX_COMMAND_PALETTE_CONTENT_TYPE_LEN ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return true;
  }
  const trimmed = raw.trim();
  if (trimmed === '') return false;
  const mediaType = trimmed.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return !JSON_MEDIA_TYPE_RE.test(mediaType);
}

function hasInvalidOrOversizedContentLength(
  res: unknown,
  maxBytes: number
): boolean {
  const header = readSafeResponseHeader(res, 'content-length');
  if (!header.ok) return true;
  if (header.value === null) return false;
  if (
    HAS_CONTROL_CHAR_RE.test(header.value) ||
    HAS_LONE_SURROGATE_RE.test(header.value)
  ) {
    return true;
  }
  const trimmed = header.value.trim();
  if (trimmed === '') return false;
  if (!STRICT_CONTENT_LENGTH_RE.test(trimmed)) return true;
  const declared = Number(trimmed);
  return !Number.isSafeInteger(declared) || declared > maxBytes;
}

export interface CommandPaletteSearchRefs {
  readonly mountedRef: { current: boolean };
  readonly requestSeqRef: { current: number };
  readonly abortRef: { current: AbortController | null };
  readonly timerRef: { current: ReturnType<typeof setTimeout> | null };
}

export interface CommandPaletteSearchCallbacks {
  readonly setCatalogResults: (next: {
    readonly query: string;
    readonly items: readonly CommandPaletteProductEntry[];
  }) => void;
  readonly setIsSearching: (searching: boolean) => void;
}

export interface CommandPaletteSearchTimerApi {
  readonly setTimeout: (
    callback: () => void,
    delayMs: number
  ) => ReturnType<typeof setTimeout>;
  readonly clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
}

export type CommandPaletteSearchOutcome = 'committed' | 'aborted' | 'error';

export type CommandPaletteFetchProductsResult =
  | {
      readonly ok: true;
      readonly items: readonly CommandPaletteProductEntry[];
    }
  | {
      readonly ok: false;
      readonly aborted: boolean;
    };

function getDefaultTimerApi(): CommandPaletteSearchTimerApi {
  return {
    setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
  };
}

function safeClearTimer(
  timerRef: { current: ReturnType<typeof setTimeout> | null },
  timerApi: CommandPaletteSearchTimerApi,
  expectedId?: ReturnType<typeof setTimeout> | null
): void {
  const current = timerRef.current;
  if (current === null) return;
  if (expectedId !== undefined && current !== expectedId) return;
  timerRef.current = null;
  try {
    timerApi.clearTimeout(current);
  } catch {
    // Ignore clearTimeout errors during teardown.
  }
}

function safeAbortController(
  abortRef: { current: AbortController | null },
  expectedController?: AbortController | null
): void {
  const current = abortRef.current;
  if (!current) return;
  if (expectedController !== undefined && current !== expectedController) {
    return;
  }
  abortRef.current = null;
  try {
    current.abort();
  } catch {
    // Ignore abort errors from custom or already-aborted controllers.
  }
}

export function buildCommandPaletteSearchUrl(
  query: string,
  locale: string
): string | null {
  const cleanQuery = sanitizeInlineText(query, 160, true);
  if (cleanQuery.length < MIN_CATALOG_QUERY_LEN) return null;
  const cleanLocale = sanitizeInlineText(locale, 32, false) || 'vi';
  const params = new URLSearchParams({
    category: 'all',
    q: cleanQuery,
    limit: '8',
    locale: cleanLocale,
  });
  return `/api/v1/rate/products?${params.toString()}`;
}

export async function readBoundedCommandPaletteJson(
  res: Response,
  maxBytes = MAX_COMMAND_PALETTE_RESPONSE_BYTES,
  signal?: AbortSignal
): Promise<
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly aborted: boolean }
> {
  if (isCommandPaletteSignalAborted(signal)) {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: true };
  }
  if (
    typeof maxBytes !== 'number' ||
    !Number.isFinite(maxBytes) ||
    maxBytes < 0
  ) {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: false };
  }
  if (hasInvalidJsonContentType(res)) {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: false };
  }
  if (hasInvalidOrOversizedContentLength(res, maxBytes)) {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: false };
  }

  let hasNonNullBody = false;
  let hasReadableBody = false;
  try {
    const streamBody = (res as { body?: { getReader?: unknown } | null }).body;
    hasNonNullBody = streamBody !== null && streamBody !== undefined;
    hasReadableBody = typeof streamBody?.getReader === 'function';
  } catch {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: isCommandPaletteSignalAborted(signal) };
  }

  if (hasNonNullBody && !hasReadableBody) {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: false };
  }

  if (hasReadableBody) {
    const bounded = await readBoundedJsonResponse(res, maxBytes, signal);
    if (!bounded.ok) {
      if (bounded.reason !== 'invalid_json') {
        cancelUnreadResponseBody(res);
      }
      return {
        ok: false,
        aborted: bounded.aborted || isCommandPaletteSignalAborted(signal),
      };
    }
    if (isCommandPaletteSignalAborted(signal)) {
      return { ok: false, aborted: true };
    }
    return { ok: true, value: bounded.value };
  }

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
    return { ok: false, aborted: isCommandPaletteSignalAborted(signal) };
  }

  if (textFn) {
    try {
      const textPromise = Promise.resolve().then(() => textFn.call(res));
      const racedText = await raceCommandPaletteWithSignal(textPromise, signal);
      if (racedText.aborted || isCommandPaletteSignalAborted(signal)) {
        cancelUnreadResponseBody(res);
        return { ok: false, aborted: true };
      }
      const rawText = racedText.value;
      if (
        typeof rawText !== 'string' ||
        rawText.length === 0 ||
        rawText.length > maxBytes ||
        utf8ByteLength(rawText) > maxBytes
      ) {
        cancelUnreadResponseBody(res);
        return { ok: false, aborted: false };
      }
      return { ok: true, value: JSON.parse(rawText) as unknown };
    } catch {
      cancelUnreadResponseBody(res);
      return { ok: false, aborted: isCommandPaletteSignalAborted(signal) };
    }
  }

  if (jsonFn) {
    try {
      const jsonPromise = Promise.resolve().then(() => jsonFn.call(res));
      const racedJson = await raceCommandPaletteWithSignal(jsonPromise, signal);
      if (racedJson.aborted || isCommandPaletteSignalAborted(signal)) {
        cancelUnreadResponseBody(res);
        return { ok: false, aborted: true };
      }
      const parsed = racedJson.value;
      const serialized = JSON.stringify(parsed);
      if (
        typeof serialized !== 'string' ||
        serialized.length === 0 ||
        serialized.length > maxBytes ||
        utf8ByteLength(serialized) > maxBytes
      ) {
        cancelUnreadResponseBody(res);
        return { ok: false, aborted: false };
      }
      return { ok: true, value: parsed };
    } catch {
      cancelUnreadResponseBody(res);
      return { ok: false, aborted: isCommandPaletteSignalAborted(signal) };
    }
  }

  cancelUnreadResponseBody(res);
  return { ok: false, aborted: false };
}

export async function fetchCommandPaletteProducts(options: {
  readonly query: string;
  readonly locale: string;
  readonly limit?: number;
  readonly expertLabel?: string;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}): Promise<CommandPaletteFetchProductsResult> {
  const {
    query,
    locale,
    limit = MAX_CATALOG_RESULTS,
    expertLabel,
    maxBytes = MAX_COMMAND_PALETTE_RESPONSE_BYTES,
    signal,
    fetchImpl,
  } = options;

  const url = buildCommandPaletteSearchUrl(query, locale);
  if (!url) {
    return { ok: false, aborted: false };
  }
  if (isCommandPaletteSignalAborted(signal)) {
    return { ok: false, aborted: true };
  }

  const resolvedFetch = fetchImpl ?? globalThis.fetch;
  if (typeof resolvedFetch !== 'function') {
    return { ok: false, aborted: false };
  }

  const fetchPromise = Promise.resolve().then(() =>
    resolvedFetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal,
    })
  );

  let racedFetch:
    | { readonly aborted: true }
    | { readonly aborted: false; readonly value: Response };
  try {
    racedFetch = await raceCommandPaletteWithSignal(fetchPromise, signal);
  } catch {
    return { ok: false, aborted: isCommandPaletteSignalAborted(signal) };
  }

  if (racedFetch.aborted) {
    fetchPromise.then((lateRes) => {
      cancelUnreadResponseBody(lateRes);
    }, noopCommandPalette);
    return { ok: false, aborted: true };
  }

  const res = racedFetch.value as Response | null | undefined;
  if (res === null || res === undefined || typeof res !== 'object') {
    return { ok: false, aborted: isCommandPaletteSignalAborted(signal) };
  }
  if (isCommandPaletteSignalAborted(signal)) {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: true };
  }

  let resOk: unknown;
  let resStatus: unknown;
  let resType: unknown;
  let resRedirected: unknown;
  try {
    resOk = (res as { ok?: unknown }).ok;
    resStatus = (res as { status?: unknown }).status;
    resType = (res as { type?: unknown }).type;
    resRedirected = (res as { redirected?: unknown }).redirected;
  } catch {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: false };
  }

  if (
    resType !== undefined &&
    (typeof resType !== 'string' ||
      (resType !== 'basic' && resType !== 'cors' && resType !== 'default'))
  ) {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: false };
  }
  if (resRedirected !== undefined && resRedirected !== false) {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: false };
  }

  const validStatus =
    typeof resStatus === 'number' &&
    Number.isInteger(resStatus) &&
    resStatus >= 200 &&
    resStatus < 300 &&
    resStatus !== 204 &&
    resStatus !== 205;
  if (resOk !== true || !validStatus) {
    cancelUnreadResponseBody(res);
    return { ok: false, aborted: false };
  }

  const bounded = await readBoundedCommandPaletteJson(res, maxBytes, signal);
  if (!bounded.ok) {
    return {
      ok: false,
      aborted: bounded.aborted || isCommandPaletteSignalAborted(signal),
    };
  }
  if (isCommandPaletteSignalAborted(signal)) {
    return { ok: false, aborted: true };
  }

  const json = bounded.value;
  if (
    !isPlainRecord(json) ||
    hasUnsafeOwnKey(json) ||
    readSafeOwnProp(json, 'ok') !== true
  ) {
    return { ok: false, aborted: false };
  }
  const rawData = readSafeOwnProp(json, 'data');
  if (!safeIsArray(rawData)) {
    return { ok: false, aborted: false };
  }

  return {
    ok: true,
    items: parseCommandPaletteProductsPayload(json, locale, limit, expertLabel),
  };
}

export function cancelCommandPaletteCatalogSearch(
  refs: Pick<
    CommandPaletteSearchRefs,
    'requestSeqRef' | 'abortRef' | 'timerRef'
  >,
  timerApi: CommandPaletteSearchTimerApi = getDefaultTimerApi()
): void {
  refs.requestSeqRef.current += 1;
  safeClearTimer(refs.timerRef, timerApi);
  safeAbortController(refs.abortRef);
}

async function executeCommandPaletteSearchWithToken(options: {
  readonly refs: CommandPaletteSearchRefs;
  readonly seq: number;
  readonly controller: AbortController;
  readonly cleanQuery: string;
  readonly locale: string;
  readonly limit: number;
  readonly expertLabel?: string;
  readonly maxBytes: number;
  readonly callbacks: CommandPaletteSearchCallbacks;
  readonly fetchImpl?: typeof fetch;
}): Promise<CommandPaletteSearchOutcome> {
  const {
    refs,
    seq,
    controller,
    cleanQuery,
    locale,
    limit,
    expertLabel,
    maxBytes,
    callbacks,
    fetchImpl,
  } = options;

  const isOwner = (): boolean =>
    refs.mountedRef.current &&
    refs.requestSeqRef.current === seq &&
    refs.abortRef.current === controller &&
    !isCommandPaletteSignalAborted(controller.signal);

  if (!isOwner()) {
    return 'aborted';
  }

  const result = await fetchCommandPaletteProducts({
    query: cleanQuery,
    locale,
    limit,
    expertLabel,
    maxBytes,
    signal: controller.signal,
    fetchImpl,
  });

  if (!isOwner()) {
    return 'aborted';
  }

  if (refs.abortRef.current === controller) {
    refs.abortRef.current = null;
  }

  if (result.ok) {
    callbacks.setCatalogResults({
      query: cleanQuery,
      items: result.items,
    });
    callbacks.setIsSearching(false);
    return 'committed';
  }

  if (result.aborted) {
    return 'aborted';
  }

  callbacks.setCatalogResults({
    query: cleanQuery,
    items: [],
  });
  callbacks.setIsSearching(false);
  return 'error';
}

export async function runCommandPaletteCatalogSearch(options: {
  readonly refs: CommandPaletteSearchRefs;
  readonly query: string;
  readonly skipSearch?: boolean;
  readonly locale: string;
  readonly limit?: number;
  readonly expertLabel?: string;
  readonly maxBytes?: number;
  readonly callbacks: CommandPaletteSearchCallbacks;
  readonly fetchImpl?: typeof fetch;
  readonly timerApi?: CommandPaletteSearchTimerApi;
}): Promise<CommandPaletteSearchOutcome> {
  const {
    refs,
    query,
    skipSearch = false,
    locale,
    limit = MAX_CATALOG_RESULTS,
    expertLabel,
    maxBytes = MAX_COMMAND_PALETTE_RESPONSE_BYTES,
    callbacks,
    fetchImpl,
    timerApi = getDefaultTimerApi(),
  } = options;

  cancelCommandPaletteCatalogSearch(refs, timerApi);
  if (!refs.mountedRef.current) {
    return 'aborted';
  }

  const cleanQuery = sanitizeInlineText(query, 160, true);
  if (cleanQuery.length < MIN_CATALOG_QUERY_LEN || skipSearch) {
    callbacks.setCatalogResults({ query: '', items: [] });
    callbacks.setIsSearching(false);
    return 'committed';
  }

  const seq = refs.requestSeqRef.current + 1;
  refs.requestSeqRef.current = seq;
  const controller = new AbortController();
  refs.abortRef.current = controller;
  callbacks.setIsSearching(true);

  return executeCommandPaletteSearchWithToken({
    refs,
    seq,
    controller,
    cleanQuery,
    locale,
    limit,
    expertLabel,
    maxBytes,
    callbacks,
    fetchImpl,
  });
}

export function scheduleCommandPaletteCatalogSearch(options: {
  readonly refs: CommandPaletteSearchRefs;
  readonly query: string;
  readonly skipSearch?: boolean;
  readonly locale: string;
  readonly limit?: number;
  readonly expertLabel?: string;
  readonly debounceMs?: number;
  readonly maxBytes?: number;
  readonly callbacks: CommandPaletteSearchCallbacks;
  readonly fetchImpl?: typeof fetch;
  readonly timerApi?: CommandPaletteSearchTimerApi;
}): () => void {
  const {
    refs,
    query,
    skipSearch = false,
    locale,
    limit = MAX_CATALOG_RESULTS,
    expertLabel,
    debounceMs = SEARCH_DEBOUNCE_MS,
    maxBytes = MAX_COMMAND_PALETTE_RESPONSE_BYTES,
    callbacks,
    fetchImpl,
    timerApi = getDefaultTimerApi(),
  } = options;

  cancelCommandPaletteCatalogSearch(refs, timerApi);
  if (!refs.mountedRef.current) {
    return noopCommandPalette;
  }

  const cleanQuery = sanitizeInlineText(query, 160, true);
  if (cleanQuery.length < MIN_CATALOG_QUERY_LEN || skipSearch) {
    callbacks.setCatalogResults({ query: '', items: [] });
    callbacks.setIsSearching(false);
    return noopCommandPalette;
  }

  const seq = refs.requestSeqRef.current + 1;
  refs.requestSeqRef.current = seq;
  const controller = new AbortController();
  refs.abortRef.current = controller;
  callbacks.setIsSearching(true);

  const safeDelay =
    typeof debounceMs === 'number' &&
    Number.isFinite(debounceMs) &&
    debounceMs >= 0
      ? debounceMs
      : SEARCH_DEBOUNCE_MS;

  let fired = false;
  let timerId: ReturnType<typeof setTimeout> | null = null;

  try {
    timerId = timerApi.setTimeout(() => {
      fired = true;
      if (timerId !== null && refs.timerRef.current === timerId) {
        refs.timerRef.current = null;
      }
      executeCommandPaletteSearchWithToken({
        refs,
        seq,
        controller,
        cleanQuery,
        locale,
        limit,
        expertLabel,
        maxBytes,
        callbacks,
        fetchImpl,
      }).then(noopCommandPalette, noopCommandPalette);
    }, safeDelay);
    if (!fired) {
      refs.timerRef.current = timerId;
    }
  } catch {
    safeAbortController(refs.abortRef, controller);
    if (refs.mountedRef.current && refs.requestSeqRef.current === seq) {
      refs.requestSeqRef.current += 1;
      callbacks.setCatalogResults({ query: cleanQuery, items: [] });
      callbacks.setIsSearching(false);
    }
    return noopCommandPalette;
  }

  return () => {
    if (timerId !== null) {
      safeClearTimer(refs.timerRef, timerApi, timerId);
    }
    safeAbortController(refs.abortRef, controller);
    if (!isCommandPaletteSignalAborted(controller.signal)) {
      try {
        controller.abort();
      } catch {
        // Ignore abort errors during cleanup.
      }
    }
    if (refs.requestSeqRef.current === seq) {
      refs.requestSeqRef.current += 1;
    }
  };
}

/**
 * Parses `/api/v1/rate/products` JSON payload into prototype-safe command palette
 * product entries, deduplicating canonical Item URLs and converting all scores
 * strictly onto Rate's 5-star scale (`★ 4.8`, never `/10`).
 */
export function parseCommandPaletteProductsPayload(
  payload: unknown,
  locale: string,
  limit = MAX_CATALOG_RESULTS,
  expertLabel?: string
): CommandPaletteProductEntry[] {
  if (!isPlainRecord(payload) || hasUnsafeOwnKey(payload)) return [];
  let hasOwnOk = false;
  try {
    hasOwnOk = Object.hasOwn(payload, 'ok');
  } catch {
    return [];
  }
  if (hasOwnOk && readSafeOwnProp(payload, 'ok') !== true) {
    return [];
  }
  const rawData = readSafeOwnProp(payload, 'data');
  if (!safeIsArray(rawData)) return [];
  const maxItems =
    typeof limit === 'number' && Number.isFinite(limit) && limit >= 1
      ? Math.min(Math.floor(limit), 20)
      : MAX_CATALOG_RESULTS;

  const seenHrefs = new Set<string>();
  const out: CommandPaletteProductEntry[] = [];

  forEachOwnArrayEntry(rawData, 32, (entry) => {
    if (out.length >= maxItems) return false;
    if (!isPlainRecord(entry)) return;

    const rawSlug = sanitizeInlineText(
      catalogRowSlug(entry as { slug: string; item_slug?: string }),
      200,
      false
    );
    if (
      !rawSlug ||
      UNSAFE_OBJECT_KEYS.has(rawSlug.toLowerCase()) ||
      HAS_LONE_SURROGATE_RE.test(rawSlug) ||
      HAS_CONTROL_CHAR_RE.test(rawSlug)
    ) {
      return;
    }

    const displayName = sanitizeInlineText(
      readSafeOwnProp(entry, 'display_name') ?? readSafeOwnProp(entry, 'name'),
      180,
      true
    );
    if (!displayName) return;

    const brand = sanitizeInlineText(readSafeOwnProp(entry, 'brand'), 80, true);
    const rawCategoryProp = sanitizeInlineText(
      readSafeOwnProp(entry, 'category_slug'),
      64,
      false
    ).toLowerCase();
    const categorySlug: CanonicalCategorySlug = isCanonicalCategorySlug(
      rawCategoryProp
    )
      ? rawCategoryProp
      : getMasterProductCategorySlug({
          slug: rawSlug,
          name: displayName,
          model:
            sanitizeInlineText(readSafeOwnProp(entry, 'model'), 120, true) ||
            null,
          category_id:
            sanitizeInlineText(
              readSafeOwnProp(entry, 'category_id'),
              64,
              false
            ) || null,
          metadata: isPlainRecord(readSafeOwnProp(entry, 'metadata'))
            ? (readSafeOwnProp(entry, 'metadata') as Record<string, unknown>)
            : null,
          specifications: isPlainRecord(
            readSafeOwnProp(entry, 'specifications')
          )
            ? (readSafeOwnProp(entry, 'specifications') as Record<
                string,
                unknown
              >)
            : null,
        });

    const href = getMasterProductHref({
      slug: rawSlug,
      name: displayName,
      metadata: { category_slug: categorySlug },
    });
    if (!href || href === `/${categorySlug}` || seenHrefs.has(href)) {
      return;
    }
    seenHrefs.add(href);

    let priceLabel: string | null = null;
    if (!isOrganizationCategorySlug(categorySlug)) {
      const currency = resolveListingPriceCurrency({
        currency:
          sanitizeInlineText(readSafeOwnProp(entry, 'currency'), 16, false) ||
          null,
        categorySlug,
        metadata: readSafeOwnProp(entry, 'metadata'),
      });
      const parsedMinPrice = parseSafeDecimalNumber(
        readSafeOwnProp(entry, 'min_price')
      );
      const safePrice =
        parsedMinPrice !== null
          ? sanitizeCurrencyPriceValue(parsedMinPrice, currency)
          : 0;
      if (
        safePrice > 0 &&
        (currency === 'PCT' || safePrice <= MAX_VALID_VND_PRICE)
      ) {
        const priceUnit =
          sanitizeInlineText(readSafeOwnProp(entry, 'price_unit'), 32, false) ||
          null;
        priceLabel = formatListingPrice(safePrice, currency, locale, {
          categorySlug,
          priceUnit,
        });
      }
    }

    const rawBuyer5 = parseSafeDecimalNumber(
      readSafeOwnProp(entry, 'rating_score_5')
    );
    const buyerStars5 =
      rawBuyer5 !== null && rawBuyer5 > 0 && rawBuyer5 <= 5
        ? displayedScore5(rawBuyer5)
        : 0;
    const rawExpertScore10 = readSafeOwnProp(entry, 'expert_score_10');
    const rawExpertRating = parseSafeDecimalNumber(
      readSafeOwnProp(entry, 'expert_rating')
    );
    const rawExpertScore = readSafeOwnProp(entry, 'expert_score');
    const expertStars5 =
      expertScore10ToStars5(rawExpertScore10) ??
      resolveCompareExpertRating5Shown({
        expert_rating: rawExpertRating,
      }) ??
      expertScore10ToStars5(rawExpertScore);
    const hasBuyerStars = buyerStars5 > 0;
    const hasExpertStars = expertStars5 !== null && expertStars5 > 0;
    const stars5 = hasBuyerStars
      ? buyerStars5
      : hasExpertStars
        ? expertStars5
        : null;
    const ratingSource: CommandPaletteRatingSource | null = hasBuyerStars
      ? 'buyer'
      : hasExpertStars
        ? 'expert'
        : null;
    const cleanExpertPrefix = sanitizeInlineText(expertLabel, 48, true);
    const rawStarsText =
      stars5 !== null ? formatStarsText(stars5, locale, 1) : null;
    const starsText =
      rawStarsText !== null && ratingSource === 'expert' && cleanExpertPrefix
        ? `${cleanExpertPrefix} ${rawStarsText}`
        : rawStarsText;

    out.push({
      slug: rawSlug,
      name: displayName,
      brand,
      categorySlug,
      href,
      priceLabel,
      starsText,
      stars5,
      ratingSource,
    });
  });

  return out;
}

/**
 * Pure cyclic keyboard navigation stepper for WCAG listbox option movement.
 */
export function stepCommandPaletteActiveIndex(
  currentIndex: number,
  totalCount: number,
  key: 'ArrowDown' | 'ArrowUp' | 'Home' | 'End'
): number {
  if (!Number.isSafeInteger(totalCount) || totalCount <= 0) return -1;
  if (key === 'Home') return 0;
  if (key === 'End') return totalCount - 1;
  const safeCurrent =
    Number.isSafeInteger(currentIndex) &&
    currentIndex >= 0 &&
    currentIndex < totalCount
      ? currentIndex
      : -1;
  if (key === 'ArrowDown') {
    return safeCurrent < 0 ? 0 : (safeCurrent + 1) % totalCount;
  }
  return safeCurrent <= 0 ? totalCount - 1 : safeCurrent - 1;
}

export interface BuildCommandPaletteOptionsInput {
  readonly query: string;
  readonly detectedUrl: DetectedRetailUrl | null;
  readonly products: readonly CommandPaletteProductEntry[];
  readonly categories: readonly CommandPaletteCategoryEntry[];
  readonly categoryLabelsBySlug: ReadonlyMap<CanonicalCategorySlug, string>;
  readonly assistantEnabled: boolean;
  readonly copy: CommandPaletteCopy;
}

/**
 * Composes all 4 high-intent command palette flows in priority order:
 * 1. Smart retail URL detection -> 1-Enter `/inspect?url=...`
 * 2. Live catalog products (with 5-star ratings and localized prices)
 * 3. Instant localized category jumps
 * 4. Quick shortcuts (`/deals`, `/compare`, `/watchlist`, `/leaderboard`, `/inspect`)
 *    plus 1-keystroke handoff to Ask Rate AI and Shopping Intent Watch.
 */
export function buildCommandPaletteOptions({
  query,
  detectedUrl,
  products,
  categories,
  categoryLabelsBySlug,
  assistantEnabled,
  copy,
}: BuildCommandPaletteOptionsInput): CommandPaletteOption[] {
  const trimmedQuery = sanitizeInlineText(query, 200, true);
  const foldedQuery = foldSearchText(trimmedQuery);
  const options: CommandPaletteOption[] = [];

  // Flow 2: Smart retail URL 1-Enter jump to /inspect?url=...
  if (detectedUrl) {
    options.push({
      id: 'url-inspect-jump',
      group: 'url',
      kind: 'navigate',
      title: copy.inspectUrlTitle(detectedUrl.platform),
      subtitle: detectedUrl.url,
      href: detectedUrl.inspectHref,
      kbd: '↵',
      icon: 'shieldCheck',
      accent: true,
      isUrlHighlight: true,
    });
  }

  // Flow 1a: Live catalog product matches
  if (!detectedUrl?.isPureUrl) {
    for (const product of products) {
      const catLabel =
        categoryLabelsBySlug.get(product.categorySlug) ?? product.categorySlug;
      const metaParts: string[] = [];
      if (product.brand) metaParts.push(product.brand);
      if (catLabel) metaParts.push(catLabel);
      options.push({
        id: `prod-${product.categorySlug}-${product.slug}`,
        group: 'catalog',
        kind: 'navigate',
        title: product.name,
        subtitle: metaParts.join(' · '),
        href: product.href,
        starsText: product.starsText,
        trailText: product.priceLabel,
        icon: 'patchCheckFill',
      });
    }

    // Flow 1b: Instant localized category jumps
    for (const category of categories) {
      options.push({
        id: `cat-${category.slug}`,
        group: 'categories',
        kind: 'navigate',
        title: category.label,
        subtitle: category.href,
        href: category.href,
        icon: 'grid',
      });
    }
  }

  // Flow 3 & Flow 4: Quick route shortcuts + Ask Rate AI & Shopping Intent Watch handoff
  const staticShortcuts: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly href: string;
    readonly icon: SpriteIconName;
    readonly keywords: string;
    readonly accent?: boolean;
  }> = [
    {
      id: 'shortcut-deals',
      title: copy.dealsLabel,
      href: '/deals',
      icon: 'graphUpArrow',
      keywords: 'deals sale discount khuyen mai slevy',
    },
    {
      id: 'shortcut-compare',
      title: copy.compareLabel,
      href: '/compare',
      icon: 'arrowLeftRight',
      keywords: 'compare versus vs so sanh porovnat',
    },
    {
      id: 'shortcut-watchlist',
      title: copy.intentWatchLabel,
      href: '/watchlist',
      icon: 'bellFill',
      keywords: 'watchlist alert price watch intent canh bao gia hlidani',
      accent: true,
    },
    {
      id: 'shortcut-leaderboard',
      title: copy.leaderboardLabel,
      href: '/leaderboard',
      icon: 'star',
      keywords: 'leaderboard top ranking bang xep hang zebricek',
    },
    {
      id: 'shortcut-inspect',
      title: copy.inspectLabel,
      href: '/inspect',
      icon: 'shieldCheck',
      keywords: 'inspect link url check kiem tra link kontrola',
    },
  ];

  if (trimmedQuery.length >= MIN_CATALOG_QUERY_LEN && !detectedUrl?.isPureUrl) {
    options.push({
      id: 'shortcut-deep-inspect-query',
      group: 'shortcuts',
      kind: 'navigate',
      title: copy.searchInspectQuery(trimmedQuery),
      subtitle: '/inspect',
      href: `/inspect?q=${encodeURIComponent(trimmedQuery)}`,
      icon: 'shieldCheck',
    });
  }

  if (assistantEnabled) {
    options.push({
      id: 'shortcut-ask-ai',
      group: 'shortcuts',
      kind: 'ask-ai',
      title: copy.askAiLabel,
      kbd: '⌘J',
      icon: 'star',
      accent: true,
    });
  }

  for (const shortcut of staticShortcuts) {
    if (!foldedQuery || detectedUrl?.isPureUrl) {
      if (detectedUrl?.isPureUrl && shortcut.id !== 'shortcut-watchlist') {
        continue;
      }
      options.push({
        id: shortcut.id,
        group: 'shortcuts',
        kind: 'navigate',
        title: shortcut.title,
        subtitle: shortcut.href,
        href: shortcut.href,
        icon: shortcut.icon,
        accent: shortcut.accent,
      });
      continue;
    }

    const haystack = `${foldSearchText(shortcut.title)} ${shortcut.keywords}`;
    const queryTokens = foldedQuery.split(' ').filter(Boolean);
    const matchesKeyword = queryTokens.every((tok) => haystack.includes(tok));
    if (matchesKeyword || shortcut.id === 'shortcut-watchlist') {
      options.push({
        id: shortcut.id,
        group: 'shortcuts',
        kind: 'navigate',
        title: shortcut.title,
        subtitle: shortcut.href,
        href: shortcut.href,
        icon: shortcut.icon,
        accent: shortcut.accent,
      });
    }
  }

  return options;
}

export interface GlobalCommandPaletteProps {
  readonly initialQuery?: string;
  readonly onClose: () => void;
}

export default function GlobalCommandPalette({
  initialQuery = '',
  onClose,
}: GlobalCommandPaletteProps) {
  const tNav = useTranslations('rate.nav');
  const tStar = useTranslations('starRating');
  const locale = useLocale();
  const router = useRouter();
  const baseId = useId();
  const listboxId = `${baseId}-listbox`;

  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const skipFocusRestoreRef = useRef(false);
  const pressedOutsideRef = useRef(false);
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const searchAbortRef = useRef<AbortController | null>(null);
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [query, setQuery] = useState(() =>
    sanitizeInlineText(initialQuery, 500, true)
  );
  const [activeIndex, setActiveIndex] = useState(0);
  const [catalogResults, setCatalogResults] = useState<{
    readonly query: string;
    readonly items: readonly CommandPaletteProductEntry[];
  }>({ query: '', items: [] });
  const [isSearching, setIsSearching] = useState(false);

  const isFirstInitialQuerySyncRef = useRef(true);
  useEffect(() => {
    if (isFirstInitialQuerySyncRef.current) {
      isFirstInitialQuerySyncRef.current = false;
      return;
    }
    setQuery(sanitizeInlineText(initialQuery, 500, true));
    setActiveIndex(0);
  }, [initialQuery]);

  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // Open native Top-Layer <dialog> on mount via showModal() and restore focus on unmount.
  // Only overwrite returnFocusRef when consumeCommandPaletteReturnFocus() returns a non-null
  // element so React Strict Mode double-mount never clobbers the saved trigger element.
  useEffect(() => {
    const consumed = consumeCommandPaletteReturnFocus();
    if (consumed) {
      returnFocusRef.current = consumed;
    }
    const dialog = dialogRef.current;
    if (dialog && !dialog.open && typeof dialog.showModal === 'function') {
      if (dialog.isConnected) {
        try {
          dialog.showModal();
        } catch {
          onCloseRef.current();
          return;
        }
      }
    }
    inputRef.current?.focus({ preventScroll: true });

    const handleNativeClose = () => {
      if (dialog && !dialog.open) {
        onCloseRef.current();
      }
    };
    dialog?.addEventListener('close', handleNativeClose);

    return () => {
      dialog?.removeEventListener('close', handleNativeClose);
      if (dialog?.open && typeof dialog.close === 'function') {
        try {
          dialog.close();
        } catch {
          // Ignore close errors during teardown.
        }
      }
      if (!skipFocusRestoreRef.current) {
        const target = returnFocusRef.current;
        if (target && target.isConnected) {
          try {
            target.focus({ preventScroll: true });
          } catch {
            // Ignore focus restoration errors.
          }
        }
      }
    };
  }, []);

  const detectedUrl = useMemo(
    () => detectCommandPaletteRetailUrl(query),
    [query]
  );

  const allCategories = useMemo<readonly CommandPaletteCategoryEntry[]>(() => {
    return ALL_CANONICAL_CATEGORY_SLUGS.map((slug) => ({
      slug,
      label: tNav(slug),
      href: getCategoryRouteHref(slug),
    }));
  }, [tNav]);

  const categoryLabelsBySlug = useMemo(() => {
    const map = new Map<CanonicalCategorySlug, string>();
    for (const entry of allCategories) {
      map.set(entry.slug, entry.label);
    }
    return map;
  }, [allCategories]);

  const filteredCategories = useMemo(
    () => filterCommandPaletteCategories(query, allCategories),
    [query, allCategories]
  );

  const trimmedQuery = useMemo(
    () => sanitizeInlineText(query, 160, true),
    [query]
  );

  const expertBadgeLabel = tStar('expertLabel');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelCommandPaletteCatalogSearch({
        requestSeqRef,
        abortRef: searchAbortRef,
        timerRef: searchTimerRef,
      });
    };
  }, []);

  // Abortable debounced live catalog query against /api/v1/rate/products
  useEffect(() => {
    return scheduleCommandPaletteCatalogSearch({
      refs: {
        mountedRef,
        requestSeqRef,
        abortRef: searchAbortRef,
        timerRef: searchTimerRef,
      },
      query: trimmedQuery,
      skipSearch: Boolean(detectedUrl?.isPureUrl),
      locale,
      expertLabel: expertBadgeLabel,
      callbacks: {
        setCatalogResults,
        setIsSearching,
      },
    });
  }, [trimmedQuery, detectedUrl?.isPureUrl, locale, expertBadgeLabel]);

  const assistantEnabled = isRateAssistantEnabled();
  const activeProducts = useMemo<readonly CommandPaletteProductEntry[]>(
    () => (catalogResults.query === trimmedQuery ? catalogResults.items : []),
    [catalogResults, trimmedQuery]
  );

  const options = useMemo(
    () =>
      buildCommandPaletteOptions({
        query,
        detectedUrl,
        products: activeProducts,
        categories: filteredCategories,
        categoryLabelsBySlug,
        assistantEnabled,
        copy: {
          inspectUrlTitle: (platform) =>
            tNav('cmdInspectUrlTitle', { platform }),
          dealsLabel: tNav('cmdDealsLabel'),
          compareLabel: tNav('compare'),
          intentWatchLabel: tNav('cmdIntentWatch'),
          leaderboardLabel: tNav('leaderboard'),
          inspectLabel: tNav('inspect'),
          askAiLabel: tNav('cmdAskAi'),
          searchInspectQuery: (q) =>
            tNav('cmdSearchInspectQuery', { query: q }),
        },
      }),
    [
      query,
      detectedUrl,
      activeProducts,
      filteredCategories,
      categoryLabelsBySlug,
      assistantEnabled,
      tNav,
    ]
  );

  const clampedActiveIndex =
    options.length === 0
      ? -1
      : activeIndex >= 0 && activeIndex < options.length
        ? activeIndex
        : 0;

  const activeOption =
    clampedActiveIndex >= 0 ? options[clampedActiveIndex] : undefined;
  const activeDomId = activeOption
    ? `${baseId}-opt-${activeOption.id}`
    : undefined;

  useEffect(() => {
    if (!activeDomId || typeof document === 'undefined') return;
    try {
      const el = document.getElementById(activeDomId);
      el?.scrollIntoView({ block: 'nearest' });
    } catch {
      // Ignore scrollIntoView errors in non-visual test environments.
    }
  }, [activeDomId]);

  const executeOption = useCallback(
    (option: CommandPaletteOption | undefined) => {
      if (!option) return;
      if (option.kind === 'ask-ai') {
        skipFocusRestoreRef.current = true;
        onClose();
        openAssistant();
        return;
      }
      if (option.href) {
        skipFocusRestoreRef.current = true;
        onClose();
        router.push(option.href);
      }
    },
    [onClose, router]
  );

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (assistantEnabled && isAssistantShortcutEvent(event)) {
      event.preventDefault();
      event.stopPropagation();
      skipFocusRestoreRef.current = true;
      onClose();
      openAssistant();
      return;
    }
    if (
      event.key === 'ArrowDown' ||
      event.key === 'ArrowUp' ||
      event.key === 'Home' ||
      event.key === 'End'
    ) {
      if (options.length === 0) return;
      event.preventDefault();
      setActiveIndex((prev) =>
        stepCommandPaletteActiveIndex(
          prev >= 0 && prev < options.length ? prev : 0,
          options.length,
          event.key as 'ArrowDown' | 'ArrowUp' | 'Home' | 'End'
        )
      );
      return;
    }
    if (event.key === 'Enter') {
      if (!activeOption) return;
      event.preventDefault();
      executeOption(activeOption);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    }
  };

  const isBackdropPointerEvent = (
    event: ReactPointerEvent<HTMLDialogElement>
  ): boolean => {
    const dialog = dialogRef.current;
    if (!dialog || event.target !== dialog) return false;
    const rect = dialog.getBoundingClientRect();
    return (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    );
  };

  const groupLabels: Readonly<Record<CommandPaletteGroupKind, string>> = {
    url: tNav('cmdGroupUrl'),
    catalog: tNav('cmdGroupCatalog'),
    categories: tNav('cmdGroupCategories'),
    shortcuts: tNav('cmdGroupShortcuts'),
  };

  return (
    <dialog
      ref={dialogRef}
      id={COMMAND_PALETTE_DIALOG_ID}
      data-testid="global-command-palette"
      aria-label={tNav('cmdDialogAria')}
      {...({ closedby: 'any' } as Record<string, string>)}
      className={styles.dialog}
      onPointerDown={(e) => {
        pressedOutsideRef.current = isBackdropPointerEvent(e);
      }}
      onPointerUp={(e) => {
        const shouldDismiss =
          pressedOutsideRef.current && isBackdropPointerEvent(e);
        pressedOutsideRef.current = false;
        if (shouldDismiss) {
          onClose();
        }
      }}
    >
      <div className={styles.panel}>
        <div className={styles.searchRow}>
          <span className={styles.searchIcon} aria-hidden="true">
            <svg
              viewBox="0 0 16 16"
              width="17"
              height="17"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="7" cy="7" r="4.75" />
              <path d="M10.5 10.5L14 14" />
            </svg>
          </span>
          <input
            ref={inputRef}
            type="search"
            role="combobox"
            aria-expanded={options.length > 0}
            aria-autocomplete="list"
            aria-controls={listboxId}
            aria-activedescendant={activeDomId}
            aria-label={tNav('cmdPlaceholder')}
            placeholder={tNav('cmdPlaceholder')}
            value={query}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            data-testid="cmd-palette-input"
            className={styles.input}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleInputKeyDown}
          />
          {query.length > 0 ? (
            <button
              type="button"
              data-testid="cmd-palette-clear"
              aria-label={tNav('cmdClearAria')}
              className={styles.iconBtn}
              onClick={() => {
                setQuery('');
                setActiveIndex(0);
                inputRef.current?.focus({ preventScroll: true });
              }}
            >
              <span aria-hidden="true">✕</span>
            </button>
          ) : null}
          <button
            type="button"
            data-testid="cmd-palette-close"
            aria-label={tNav('cmdCloseAria')}
            className={styles.iconBtn}
            onClick={onClose}
          >
            <span aria-hidden="true">Esc</span>
          </button>
        </div>

        <ul
          id={listboxId}
          role="listbox"
          aria-label={tNav('cmdDialogAria')}
          data-testid="cmd-palette-listbox"
          className={styles.list}
        >
          {isSearching && activeProducts.length === 0 ? (
            <li role="presentation" className={styles.statusMsg}>
              {tNav('cmdSearching')}
            </li>
          ) : null}

          {!isSearching &&
          trimmedQuery.length >= MIN_CATALOG_QUERY_LEN &&
          !detectedUrl &&
          activeProducts.length === 0 &&
          filteredCategories.length === 0 ? (
            <li role="presentation" className={styles.statusMsg}>
              {tNav('cmdEmpty')}
            </li>
          ) : null}

          {options.map((option, idx) => {
            const prevGroup = idx > 0 ? options[idx - 1]?.group : null;
            const showGroupHeader = option.group !== prevGroup;
            const isSelected = idx === clampedActiveIndex;
            const optionDomId = `${baseId}-opt-${option.id}`;
            const optionClasses = [
              styles.option,
              isSelected ? styles.optionActive : '',
              option.isUrlHighlight ? styles.optionUrl : '',
            ]
              .filter(Boolean)
              .join(' ');
            const iconClasses = [
              styles.optionIcon,
              option.accent ? styles.optionIconAccent : '',
            ]
              .filter(Boolean)
              .join(' ');

            return (
              <li key={option.id} role="presentation">
                {showGroupHeader ? (
                  <div className={styles.groupHeader} aria-hidden="true">
                    {groupLabels[option.group]}
                  </div>
                ) : null}
                <div
                  id={optionDomId}
                  role="option"
                  tabIndex={-1}
                  aria-selected={isSelected}
                  data-testid={`cmd-option-${option.id}`}
                  className={optionClasses}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onMouseDown={(e) => {
                    // Keep combobox focus inside the search input on pointer press.
                    e.preventDefault();
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      executeOption(option);
                    }
                  }}
                  onClick={() => executeOption(option)}
                >
                  <span className={styles.optionMain}>
                    <span className={iconClasses} aria-hidden="true">
                      <SpriteIcon name={option.icon} aria-hidden="true" />
                    </span>
                    <span className={styles.optionBody}>
                      <span className={styles.optionTitle}>{option.title}</span>
                      {option.subtitle ? (
                        <span className={styles.optionMeta}>
                          {option.subtitle}
                        </span>
                      ) : null}
                    </span>
                  </span>
                  {option.starsText || option.trailText || option.kbd ? (
                    <span className={styles.optionTrail}>
                      {option.starsText ? (
                        <span className={styles.starPill}>
                          {option.starsText}
                        </span>
                      ) : null}
                      {option.trailText ? (
                        <span>{option.trailText}</span>
                      ) : null}
                      {option.kbd ? (
                        <kbd className={styles.kbdHint} aria-hidden="true">
                          {option.kbd}
                        </kbd>
                      ) : null}
                    </span>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>

        <div className={styles.footer}>
          <span>{tNav('cmdFooterHint')}</span>
          <kbd className={styles.kbdHint} aria-hidden="true">
            ⌘K
          </kbd>
        </div>
      </div>
    </dialog>
  );
}
