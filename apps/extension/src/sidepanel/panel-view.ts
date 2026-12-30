/**
 * Pure HTML builders for the side panel: no DOM and no chrome APIs, so the
 * test suite can render them. Every interpolated value goes through
 * escapeHtml or a formatSafe* helper.
 */
import {
  classifySellerChannel,
  detectProductOrigin,
  isNonNewListingTitle,
} from '@repo/shared-data/rules';
import {
  CANONICAL_CATEGORY_SLUGS,
  SERVICE_CATEGORY_SLUGS,
  STORAGE_VARIANT_CATEGORY_SLUGS,
  type ExtensionLookupData,
  type ExtensionOfferItem,
  type ExtensionPriceHistoryPoint,
  type ExtensionVariantCandidate,
  type ExtractedPageProductSignal,
  type PinnedPriceAlert,
} from '../types.js';
import {
  filterValidSparklinePrices,
  formatSafeExtensionPrice,
  formatSafeExtensionVnd,
  formatSafeNumber,
  isPinExcludedEntity,
  MAX_VALID_EXTENSION_VND_PRICE,
  normalizeExtensionPriceCurrency,
  normalizeFiveStarRating,
  resolveExtensionExpertStars5,
  resolveExtensionMasterRating,
  resolveLookupPriceCurrency,
  resolveSafeApiRelativeUrl,
  roundHalfUpDecimal,
  sanitizeMerchantLogoUrl,
} from '../security-guards.js';
import {
  contentTextHtml,
  escapeHtml,
  isForeignVietnamese,
  t,
  type MessageKey,
} from '../i18n.js';
import {
  encodeSurrogateSafeUriComponent,
  sliceCodePoints,
  stripLoneSurrogates,
} from '../surrogate-safe.js';

export { escapeHtml };

const MAX_SPARKLINE_POINTS = 500;
const MAX_VARIANT_CANDIDATES = 50;
const MAX_OFFERS_FOR_PANEL = 200;
const MAX_ACTION_LINKS = 20;
const MAX_FEED_ITEMS = 100;
const MAX_WATCHLIST_ITEMS = 200;
const MAX_PANEL_TEXT_LENGTH = 500;
const MAX_PANEL_SHORT_TEXT_LENGTH = 200;
const MAX_ACTION_HREF_LENGTH = 2048;

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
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

function safeGetOwn(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_OBJECT_KEYS.has(key)) {
    return undefined;
  }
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

function safeFiniteNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  return Object.is(value, -0) || value === 0 ? 0 : value;
}

function safePositivePrice(value: unknown): number | null {
  const n = safeFiniteNumber(value);
  if (n === null || n <= 0 || n > Number.MAX_SAFE_INTEGER) {
    return null;
  }
  return n;
}

function safeNonNegativeCount(raw: unknown): number | null {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) return null;
    return Object.is(raw, -0) || raw === 0 ? 0 : raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d{1,15}$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

function safeString(
  value: unknown,
  maxCodePoints = MAX_PANEL_TEXT_LENGTH
): string {
  if (typeof value !== 'string') return '';
  const cleaned = stripLoneSurrogates(value).replace(/\p{Cc}+/gu, '');
  return maxCodePoints > 0 ? sliceCodePoints(cleaned, maxCodePoints) : cleaned;
}

function forEachOwnArrayItem(
  raw: unknown,
  maxItems: number,
  visitor: (item: unknown, index: number) => boolean | void
): void {
  if (!safeIsArray(raw) || maxItems <= 0) return;
  let length = 0;
  try {
    const rawLen = raw.length;
    length = Number.isSafeInteger(rawLen) && rawLen >= 0 ? rawLen : 0;
  } catch {
    return;
  }
  if (length === 0) return;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return;
  }
  let visited = 0;
  for (let i = 0; i < keys.length && visited < maxItems; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index >= length) continue;
    let hasOwn = false;
    try {
      hasOwn = Object.hasOwn(raw, key);
    } catch {
      continue;
    }
    if (!hasOwn) continue;
    let item: unknown;
    try {
      item = raw[index];
    } catch {
      continue;
    }
    visited += 1;
    if (visitor(item, index) === false) break;
  }
}

function isValidHttpHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    Boolean(lower) &&
    !lower.startsWith('.') &&
    !lower.endsWith('.') &&
    !lower.includes('..')
  );
}

function sanitizeRawStrictHttpHref(raw: unknown): string {
  if (typeof raw !== 'string') return 'https://rate.vn';
  const cleaned = stripLoneSurrogates(raw).trim();
  if (
    !cleaned ||
    cleaned.length > MAX_ACTION_HREF_LENGTH ||
    /[\s\p{Cc}]/u.test(cleaned)
  ) {
    return 'https://rate.vn';
  }
  try {
    const parsed = new URL(cleaned);
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.username ||
      parsed.password ||
      !isValidHttpHostname(parsed.hostname)
    ) {
      return 'https://rate.vn';
    }
    return parsed.toString();
  } catch {
    return 'https://rate.vn';
  }
}

function sanitizeStrictHttpHref(raw: unknown): string {
  return escapeHtml(sanitizeRawStrictHttpHref(raw));
}

function sanitizeActionHref(raw: unknown): string {
  if (typeof raw !== 'string') return 'https://rate.vn';
  const cleaned = stripLoneSurrogates(raw).trim();
  if (
    !cleaned ||
    cleaned.length > MAX_ACTION_HREF_LENGTH ||
    /[\s\p{Cc}]/u.test(cleaned)
  ) {
    return 'https://rate.vn';
  }
  const unescaped = cleaned.replace(/&amp;/g, '&');
  return sanitizeStrictHttpHref(unescaped);
}

function readSafeMapPrice(
  livePriceBySlug: ReadonlyMap<string, number | null> | null | undefined,
  key: string
): { has: boolean; value: number | null | undefined } {
  if (!livePriceBySlug || typeof livePriceBySlug !== 'object') {
    return { has: false, value: undefined };
  }
  try {
    if (
      typeof livePriceBySlug.has !== 'function' ||
      typeof livePriceBySlug.get !== 'function'
    ) {
      return { has: false, value: undefined };
    }
    if (!livePriceBySlug.has(key)) {
      return { has: false, value: undefined };
    }
    return { has: true, value: livePriceBySlug.get(key) };
  } catch {
    return { has: false, value: undefined };
  }
}

export function buildSvgSparkline(
  points: ExtensionPriceHistoryPoint[]
): string {
  const safePoints: ExtensionPriceHistoryPoint[] = [];
  forEachOwnArrayItem(points, MAX_SPARKLINE_POINTS, (item) => {
    if (!isPlainRecord(item)) return;
    const price = safePositivePrice(safeGetOwn(item, 'price'));
    if (price === null || price > MAX_VALID_EXTENSION_VND_PRICE) return;
    const rawRecordedAt = safeGetOwn(item, 'recordedAt');
    const recordedAt =
      typeof rawRecordedAt === 'string' ? safeString(rawRecordedAt, 64) : '';
    const entry = Object.create(null) as Record<string, unknown>;
    setOwnProperty(entry, 'recordedAt', recordedAt);
    setOwnProperty(entry, 'price', price);
    safePoints.push(entry as unknown as ExtensionPriceHistoryPoint);
  });
  if (safePoints.length < 2) {
    return `<div style="font-size: 13px; color: var(--text-muted); padding: 8px 0;">${escapeHtml(t('historyAccumulating'))}</div>`;
  }
  const prices = filterValidSparklinePrices(safePoints);
  if (prices.length < 2) return '';

  let minP = prices[0]!;
  let maxP = prices[0]!;
  for (let i = 1; i < prices.length; i += 1) {
    const p = prices[i]!;
    if (p < minP) minP = p;
    if (p > maxP) maxP = p;
  }
  const range = Math.max(1, maxP - minP);
  const width = 300;
  const height = 76;

  const coords = prices.map((p, idx) => {
    const x = Math.round((idx / (prices.length - 1)) * (width - 16) + 8);
    const y = Math.round(height - 10 - ((p - minP) / range) * (height - 20));
    return `${x},${y}`;
  });

  return `
    <svg aria-hidden="true" focusable="false" viewBox="0 0 ${width} ${height}" width="100%" height="${height}" style="background: var(--bg-card-alt); border-radius: 8px; border: 1px solid var(--border); margin-top: 8px;">
      <polyline
        fill="none"
        stroke="var(--accent)"
        stroke-width="2.2"
        points="${coords.join(' ')}"
      />
    </svg>
  `;
}

function isVariantCandidateActive(
  lookup: Pick<ExtensionLookupData, 'detectedStorageGb' | 'selectedVariant'> & {
    matchStatus?: ExtensionLookupData['matchStatus'];
  },
  candidate: Pick<ExtensionVariantCandidate, 'storageGb' | 'label' | 'slug'>
): boolean {
  if (!isPlainRecord(lookup) || !isPlainRecord(candidate)) return false;
  if (safeGetOwn(lookup, 'matchStatus') === 'ambiguous_variant') return false;
  const detectedStorageGb = safeFiniteNumber(
    safeGetOwn(lookup, 'detectedStorageGb')
  );
  const candidateStorageGb = safeFiniteNumber(
    safeGetOwn(candidate, 'storageGb')
  );
  if (
    detectedStorageGb !== null &&
    detectedStorageGb > 0 &&
    candidateStorageGb !== null &&
    candidateStorageGb > 0
  ) {
    return detectedStorageGb === candidateStorageGb;
  }
  const selected = safeString(
    safeGetOwn(lookup, 'selectedVariant'),
    MAX_PANEL_SHORT_TEXT_LENGTH
  )
    .trim()
    .toLowerCase();
  if (!selected) return false;
  const label = safeString(
    safeGetOwn(candidate, 'label'),
    MAX_PANEL_SHORT_TEXT_LENGTH
  )
    .trim()
    .toLowerCase();
  const slug = safeString(
    safeGetOwn(candidate, 'slug'),
    MAX_PANEL_SHORT_TEXT_LENGTH
  )
    .trim()
    .toLowerCase();
  return selected === label || selected === slug;
}

const STORAGE_VARIANT_CATEGORY_SET = new Set<string>(
  STORAGE_VARIANT_CATEGORY_SLUGS
);
const SERVICE_CATEGORY_SET = new Set<string>(SERVICE_CATEGORY_SLUGS);

function resolveVariantPickerTitleKey(
  categorySlug: string | null | undefined
): MessageKey {
  const clean = safeString(categorySlug, MAX_PANEL_SHORT_TEXT_LENGTH)
    .trim()
    .toLowerCase();
  if (!clean || STORAGE_VARIANT_CATEGORY_SET.has(clean)) {
    return 'variantPickerTitle';
  }
  if (SERVICE_CATEGORY_SET.has(clean)) {
    return 'variantPickerTitlePlans';
  }
  return 'variantPickerTitleOptions';
}

export function renderVariantPickerHtml(
  lookup: Pick<
    ExtensionLookupData,
    'variantCandidates' | 'detectedStorageGb' | 'selectedVariant'
  > & {
    matchStatus?: ExtensionLookupData['matchStatus'];
    categorySlug?: ExtensionLookupData['categorySlug'];
    currency?: ExtensionLookupData['currency'];
    priceAssessment?: Pick<
      NonNullable<ExtensionLookupData['priceAssessment']>,
      'currency'
    > | null;
    matchedOffer?: Pick<ExtensionOfferItem, 'currency'> | null;
    allOffers?: ReadonlyArray<Pick<ExtensionOfferItem, 'currency'>> | null;
    topCheaperOffers?: ReadonlyArray<
      Pick<ExtensionOfferItem, 'currency'>
    > | null;
  },
  locale = t('langCode')
): string {
  if (!isPlainRecord(lookup)) return '';
  const candidates: ExtensionVariantCandidate[] = [];
  forEachOwnArrayItem(
    safeGetOwn(lookup, 'variantCandidates'),
    MAX_VARIANT_CANDIDATES,
    (item) => {
      if (isPlainRecord(item)) {
        candidates.push(item as unknown as ExtensionVariantCandidate);
      }
    }
  );
  if (candidates.length <= 1) return '';
  const rawCategorySlug = safeGetOwn(lookup, 'categorySlug');
  const titleKey = resolveVariantPickerTitleKey(
    typeof rawCategorySlug === 'string' ? rawCategorySlug : null
  );
  let currency: string = 'VND';
  try {
    currency = resolveLookupPriceCurrency(lookup);
  } catch {
    currency = 'VND';
  }
  const safeLocale =
    typeof locale === 'string' ? safeString(locale, 32) : t('langCode');
  return `
      <div class="card">
        <div class="card-title">${escapeHtml(t(titleKey))}</div>
        <div class="variant-row">
          ${candidates
            .map((v) => {
              const active = isVariantCandidateActive(lookup, v);
              const label = safeString(
                safeGetOwn(v, 'label'),
                MAX_PANEL_SHORT_TEXT_LENGTH
              );
              const minPrice = safePositivePrice(safeGetOwn(v, 'minPrice'));
              return `
              <button
                type="button"
                class="variant-btn${active ? ' active' : ''}"
                aria-pressed="${active ? 'true' : 'false'}"
                data-variant="${escapeHtml(label)}"
              >
                ${contentTextHtml(label)} (${formatSafeExtensionPrice(minPrice, { currency, fallbackText: t('notAvailable'), locale: safeLocale })})
              </button>
            `;
            })
            .join('')}
        </div>
      </div>
    `;
}

type PanelOffer = Pick<
  ExtensionOfferItem,
  'id' | 'price_current' | 'availability' | 'implausiblyLow' | 'isNonNew'
> & { title?: string | null };

function isOfferSoldOut(offer: PanelOffer): boolean {
  const availability = safeGetOwn(offer, 'availability');
  return availability === 'out_of_stock' || availability === 'discontinued';
}

function isOfferNonNewForPanel(offer: PanelOffer): boolean {
  return (
    safeGetOwn(offer, 'isNonNew') === true ||
    isNonNewListingTitle(safeGetOwn(offer, 'title'))
  );
}

/** Whether the row is a buyable new-unit price (DOS/Rate#1297, #4818). */
function isOfferBuyable(offer: PanelOffer): boolean {
  return (
    !isOfferSoldOut(offer) &&
    safeGetOwn(offer, 'implausiblyLow') !== true &&
    !isOfferNonNewForPanel(offer)
  );
}

function hasValidPrice(offer: PanelOffer): boolean {
  return safePositivePrice(safeGetOwn(offer, 'price_current')) !== null;
}

/**
 * In-stock, plausible new-unit offers first, then bait / non-new rows, then
 * sold-out and discontinued rows; each group by price, ties in server order
 * (DOS/Rate#1297, #4818).
 */
export function orderOffersForPanel<T extends PanelOffer>(offers: T[]): T[] {
  const group = (o: T) =>
    isOfferSoldOut(o)
      ? 2
      : safeGetOwn(o, 'implausiblyLow') === true || isOfferNonNewForPanel(o)
        ? 1
        : 0;
  const indexed: Array<{ offer: T; index: number }> = [];
  forEachOwnArrayItem(offers, MAX_OFFERS_FOR_PANEL, (item, index) => {
    if (isPlainRecord(item)) {
      indexed.push({ offer: item as unknown as T, index });
    }
  });
  return indexed
    .sort((a, b) => {
      const byGroup = group(a.offer) - group(b.offer);
      if (byGroup !== 0) return byGroup;
      const aPrice = safePositivePrice(safeGetOwn(a.offer, 'price_current'));
      const bPrice = safePositivePrice(safeGetOwn(b.offer, 'price_current'));
      const aValid = aPrice !== null;
      const bValid = bPrice !== null;
      if (aValid !== bValid) return aValid ? -1 : 1;
      const byPrice = aValid && bValid ? aPrice - bPrice : 0;
      return byPrice !== 0 ? byPrice : a.index - b.index;
    })
    .map(({ offer }) => offer);
}

/** The cheapest row a shopper can buy at; never sold out or bait (#1297). */
export function cheapestBuyableOfferId(offers: PanelOffer[]): string | null {
  const buyable = orderOffersForPanel(offers).find(
    (o) => isOfferBuyable(o) && hasValidPrice(o)
  );
  if (!buyable) return null;
  const id = safeGetOwn(buyable, 'id');
  return typeof id === 'string' ? id : null;
}

interface OfferMark {
  text: string;
  warn: boolean;
}

function offerMarkItems(offer: PanelOffer): OfferMark[] {
  const marks: OfferMark[] = [];
  const availability = safeGetOwn(offer, 'availability');
  if (availability === 'out_of_stock') {
    marks.push({ text: t('offerOutOfStock'), warn: false });
  }
  if (availability === 'discontinued') {
    marks.push({ text: t('offerDiscontinued'), warn: false });
  }
  if (safeGetOwn(offer, 'implausiblyLow') === true) {
    marks.push({ text: t('offerImplausiblyLow'), warn: true });
  }
  if (isOfferNonNewForPanel(offer)) {
    marks.push({ text: t('offerNonNew'), warn: true });
  }
  return marks;
}

/** The marks the product page shows on a row (DOS/Rate#1297). */
export function offerMarks(offer: PanelOffer): string[] {
  return offerMarkItems(offer).map((m) => m.text);
}

/** A star rating, or null when unknown or zero (DOS/Rate#1301). */
export function ratingStarText(
  raw: unknown,
  locale = t('langCode')
): string | null {
  let rating: number | null = null;
  try {
    rating = normalizeFiveStarRating(raw);
  } catch {
    rating = null;
  }
  const safeRating = safeFiniteNumber(rating);
  return safeRating == null
    ? null
    : `★ ${formatSafeNumber(safeRating, { min: 0, max: 5, decimals: 1 }, locale)}`;
}

export interface ExtensionStoreBrand {
  readonly key: string;
  readonly label: string;
  readonly monogram: string;
  readonly bg: string;
  readonly fg: string;
  readonly border: string;
}

const EXTENSION_STORE_BRAND_ENTRIES: ReadonlyArray<
  readonly [readonly string[], ExtensionStoreBrand]
> = [
  [
    ['shopee'],
    {
      key: 'shopee',
      label: 'Shopee',
      monogram: 'S',
      bg: '#c2410c',
      fg: '#fafafa',
      border: 'rgba(255,255,255,0.14)',
    },
  ],
  [
    ['lazada'],
    {
      key: 'lazada',
      label: 'Lazada',
      monogram: 'L',
      bg: '#4338ca',
      fg: '#fafafa',
      border: 'rgba(255,255,255,0.14)',
    },
  ],
  [
    ['tiki'],
    {
      key: 'tiki',
      label: 'Tiki',
      monogram: 'T',
      bg: '#0369a1',
      fg: '#fafafa',
      border: 'rgba(255,255,255,0.14)',
    },
  ],
  [
    ['tiktok', 'tiktokshop'],
    {
      key: 'tiktok',
      label: 'TikTok Shop',
      monogram: 'TT',
      bg: '#18181b',
      fg: '#fafafa',
      border: 'rgba(255,255,255,0.28)',
    },
  ],
  [
    ['cellphones'],
    {
      key: 'cellphones',
      label: 'CellphoneS',
      monogram: 'S',
      bg: '#b91c1c',
      fg: '#fafafa',
      border: 'rgba(255,255,255,0.14)',
    },
  ],
  [
    ['fptshop', 'fpt'],
    {
      key: 'fptshop',
      label: 'FPT Shop',
      monogram: 'F',
      bg: '#b91c1c',
      fg: '#fafafa',
      border: 'rgba(255,255,255,0.14)',
    },
  ],
  [
    ['tgdd', 'thegioididong'],
    {
      key: 'tgdd',
      label: 'The Gioi Di Dong',
      monogram: 'TG',
      bg: '#fbbf24',
      fg: '#09090b',
      border: 'rgba(251,191,36,0.55)',
    },
  ],
  [
    ['dienmayxanh', 'dmx'],
    {
      key: 'dienmayxanh',
      label: 'Dien May Xanh',
      monogram: 'DM',
      bg: '#1d4ed8',
      fg: '#fafafa',
      border: 'rgba(255,255,255,0.14)',
    },
  ],
  [
    ['topzone'],
    {
      key: 'topzone',
      label: 'TopZone',
      monogram: 'TZ',
      bg: '#27272a',
      fg: '#fafafa',
      border: 'rgba(255,255,255,0.25)',
    },
  ],
  [
    ['viettelstore', 'viettel'],
    {
      key: 'viettelstore',
      label: 'Viettel Store',
      monogram: 'VT',
      bg: '#be123c',
      fg: '#fafafa',
      border: 'rgba(255,255,255,0.14)',
    },
  ],
  [
    ['hoangha', 'hoanghamobile'],
    {
      key: 'hoangha',
      label: 'Hoang Ha',
      monogram: 'HH',
      bg: '#047857',
      fg: '#fafafa',
      border: 'rgba(255,255,255,0.14)',
    },
  ],
  [
    ['didongviet', 'ddv'],
    {
      key: 'didongviet',
      label: 'Di Dong Viet',
      monogram: 'DD',
      bg: '#b91c1c',
      fg: '#fafafa',
      border: 'rgba(255,255,255,0.14)',
    },
  ],
  [
    ['phongvu'],
    {
      key: 'phongvu',
      label: 'Phong Vu',
      monogram: 'PV',
      bg: '#1d4ed8',
      fg: '#fafafa',
      border: 'rgba(255,255,255,0.14)',
    },
  ],
  [
    ['gearvn'],
    {
      key: 'gearvn',
      label: 'GearVN',
      monogram: 'GV',
      bg: '#b91c1c',
      fg: '#fafafa',
      border: 'rgba(255,255,255,0.14)',
    },
  ],
  [
    ['nguyenkim'],
    {
      key: 'nguyenkim',
      label: 'Nguyen Kim',
      monogram: 'NK',
      bg: '#b91c1c',
      fg: '#fafafa',
      border: 'rgba(255,255,255,0.14)',
    },
  ],
  [
    ['shopdunk'],
    {
      key: 'shopdunk',
      label: 'ShopDunk',
      monogram: 'SD',
      bg: '#3f3f46',
      fg: '#fafafa',
      border: 'rgba(255,255,255,0.2)',
    },
  ],
  [
    ['hacom', 'hanoicomputer'],
    {
      key: 'hacom',
      label: 'HACOM',
      monogram: 'HC',
      bg: '#b91c1c',
      fg: '#fafafa',
      border: 'rgba(255,255,255,0.14)',
    },
  ],
  [
    ['clickbuy'],
    {
      key: 'clickbuy',
      label: 'Clickbuy',
      monogram: 'CB',
      bg: '#b91c1c',
      fg: '#fafafa',
      border: 'rgba(255,255,255,0.14)',
    },
  ],
  [
    ['pico'],
    {
      key: 'pico',
      label: 'Pico',
      monogram: 'PC',
      bg: '#1d4ed8',
      fg: '#fafafa',
      border: 'rgba(255,255,255,0.14)',
    },
  ],
  [
    ['mediamart'],
    {
      key: 'mediamart',
      label: 'MediaMart',
      monogram: 'MM',
      bg: '#be185d',
      fg: '#fafafa',
      border: 'rgba(255,255,255,0.14)',
    },
  ],
  [
    ['memoryzone'],
    {
      key: 'memoryzone',
      label: 'MemoryZone',
      monogram: 'MZ',
      bg: '#0369a1',
      fg: '#fafafa',
      border: 'rgba(255,255,255,0.14)',
    },
  ],
  [
    ['anphatpc', 'anphat'],
    {
      key: 'anphatpc',
      label: 'An Phat PC',
      monogram: 'AP',
      bg: '#0369a1',
      fg: '#fafafa',
      border: 'rgba(255,255,255,0.14)',
    },
  ],
];

const EXTENSION_STORE_BRAND_MAP = new Map<string, ExtensionStoreBrand>();
for (const [aliases, meta] of EXTENSION_STORE_BRAND_ENTRIES) {
  for (const alias of aliases) {
    EXTENSION_STORE_BRAND_MAP.set(alias, meta);
  }
}

function normalizeExtensionBrandKey(raw: unknown): string {
  const cleaned = safeString(raw, 80).trim().toLowerCase();
  if (!cleaned || UNSAFE_OBJECT_KEYS.has(cleaned)) return '';
  const key = cleaned
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .split('/')[0]!
    .replace(/\.(?:com\.vn|vn|com|net|org)$/i, '')
    .replace(/[^a-z0-9]/g, '');
  if (!key || UNSAFE_OBJECT_KEYS.has(key)) return '';
  return key;
}

function buildFallbackStoreMonogram(label: string): string {
  const ascii = label
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[\u0110\u0111]/g, 'D');
  const words = ascii
    .split(/\s+/)
    .map((w) => w.replace(/[^A-Za-z0-9]/g, ''))
    .filter(Boolean);
  if (words.length >= 2) {
    return `${words[0]![0] ?? ''}${words[1]![0] ?? ''}`.toUpperCase();
  }
  const single = words[0] ?? 'ST';
  return single.slice(0, 2).toUpperCase();
}

/**
 * Resolves the compact fallback brand monogram and dark-theme palette for a
 * platform or merchant name (DOS/Rate#3819).
 */
export function resolveExtensionStoreBrand(
  platform: unknown,
  merchantName?: unknown
): ExtensionStoreBrand {
  const key = normalizeExtensionBrandKey(platform);
  if (key) {
    const known = EXTENSION_STORE_BRAND_MAP.get(key);
    if (known) return known;
  }
  const safeName = safeString(merchantName, 80).trim();
  const safePlat = safeString(platform, 64).trim();
  const fallbackSource =
    (safeName && !UNSAFE_OBJECT_KEYS.has(safeName.toLowerCase())
      ? safeName
      : '') ||
    (safePlat && !UNSAFE_OBJECT_KEYS.has(safePlat.toLowerCase())
      ? safePlat
      : '') ||
    'Store';
  return {
    key: key || 'store',
    label: fallbackSource,
    monogram: buildFallbackStoreMonogram(fallbackSource),
    bg: '#3f3f46',
    fg: '#fafafa',
    border: 'rgba(255,255,255,0.18)',
  };
}

function verifiedStoreLabel(): string {
  return 'Verified';
}

export function officialBadgeHtml(): string {
  return `<span class="offer-mark offer-mark-best" data-merchant-badge="official"><span aria-hidden="true">✓ </span>${escapeHtml(t('officialStore'))}</span>`;
}

export function verifiedStoreBadgeHtml(): string {
  return `<span class="offer-mark offer-mark-info" data-merchant-badge="verified" data-merchant-verified="true"><span aria-hidden="true">✓ </span>${escapeHtml(verifiedStoreLabel())}</span>`;
}

interface OfferBadgeSpec {
  readonly kind:
    | 'authorized_vat'
    | 'official_mall'
    | 'official'
    | 'verified'
    | 'origin_vna'
    | 'origin_imported'
    | 'cheapest'
    | 'mark_warn'
    | 'mark_muted';
  readonly className: string;
  readonly label: string;
  readonly checkmark: boolean;
  readonly merchantBadge:
    'authorized_vat' | 'official_mall' | 'official' | 'verified' | null;
  readonly verified: boolean;
}

function makeOfferBadgeSpec(spec: {
  kind: OfferBadgeSpec['kind'];
  className: string;
  label: string;
  checkmark?: boolean;
  merchantBadge?: OfferBadgeSpec['merchantBadge'];
  verified?: boolean;
}): OfferBadgeSpec {
  const out = Object.create(null) as Record<string, unknown>;
  const rawMerchantBadge = safeGetOwn(spec, 'merchantBadge');
  setOwnProperty(out, 'kind', safeGetOwn(spec, 'kind'));
  setOwnProperty(out, 'className', safeGetOwn(spec, 'className'));
  setOwnProperty(out, 'label', safeGetOwn(spec, 'label'));
  setOwnProperty(out, 'checkmark', safeGetOwn(spec, 'checkmark') === true);
  setOwnProperty(
    out,
    'merchantBadge',
    typeof rawMerchantBadge === 'string' ? rawMerchantBadge : null
  );
  setOwnProperty(out, 'verified', safeGetOwn(spec, 'verified') === true);
  return out as unknown as OfferBadgeSpec;
}

function resolveOfferChannelBadgeSpec(
  off: Pick<ExtensionOfferItem, 'platform' | 'title' | 'merchant'>
): OfferBadgeSpec | null {
  if (!isPlainRecord(off)) return null;
  const safeTitle = safeString(safeGetOwn(off, 'title'), MAX_PANEL_TEXT_LENGTH);
  const rawPlatform = safeGetOwn(off, 'platform');
  const safePlatform =
    typeof rawPlatform === 'string' ? safeString(rawPlatform, 64) : undefined;
  const rawMerchant = safeGetOwn(off, 'merchant');
  const isOfficial = safeGetOwn(rawMerchant, 'is_official') === true;
  const isVerified =
    safeGetOwn(rawMerchant, 'is_verified') === true ||
    safeGetOwn(rawMerchant, 'verified') === true;
  const merchantName = safeString(
    safeGetOwn(rawMerchant, 'name'),
    MAX_PANEL_SHORT_TEXT_LENGTH
  );
  const origin = detectProductOrigin(safeTitle);
  if (origin === 'imported') {
    return null;
  }
  const channel = classifySellerChannel({
    platform: safePlatform,
    isOfficial,
    merchantName,
    title: safeTitle,
  });
  if (channel === 'authorized_vat') {
    return makeOfferBadgeSpec({
      kind: 'authorized_vat',
      className: 'offer-mark offer-mark-best',
      label: t('offerChannelAuthorizedVat'),
      checkmark: true,
      merchantBadge: 'authorized_vat',
      verified: isVerified,
    });
  }
  if (channel === 'official_mall') {
    return makeOfferBadgeSpec({
      kind: 'official_mall',
      className: 'offer-mark offer-mark-best',
      label: t('offerChannelOfficialMall'),
      checkmark: true,
      merchantBadge: 'official_mall',
      verified: isVerified,
    });
  }
  if (isOfficial) {
    return makeOfferBadgeSpec({
      kind: 'official',
      className: 'offer-mark offer-mark-best',
      label: t('officialStore'),
      checkmark: true,
      merchantBadge: 'official',
      verified: isVerified,
    });
  }
  if (isVerified) {
    return makeOfferBadgeSpec({
      kind: 'verified',
      className: 'offer-mark offer-mark-info',
      label: verifiedStoreLabel(),
      checkmark: true,
      merchantBadge: 'verified',
      verified: true,
    });
  }
  return null;
}

function renderOfferBadgeSpecHtml(spec: OfferBadgeSpec): string {
  const merchantBadge = safeGetOwn(spec, 'merchantBadge');
  const badgeAttr =
    typeof merchantBadge === 'string' && merchantBadge.length > 0
      ? ` data-merchant-badge="${escapeHtml(merchantBadge)}"`
      : '';
  const verifiedAttr =
    safeGetOwn(spec, 'verified') === true
      ? ' data-merchant-verified="true"'
      : '';
  const checkHtml =
    safeGetOwn(spec, 'checkmark') === true
      ? '<span aria-hidden="true">✓ </span>'
      : '';
  return `<span class="${escapeHtml(spec.className)}"${badgeAttr}${verifiedAttr}>${checkHtml}${escapeHtml(spec.label)}</span>`;
}

/**
 * Seller channel & verified store pill from Open-Core rules, deduplicating
 * against `officialBadgeHtml()` so official/verified merchants never render
 * redundant pills (DOS/Rate#1897, #3819).
 */
export function renderOfferChannelBadgeHtml(
  off: Pick<ExtensionOfferItem, 'platform' | 'title' | 'merchant'>
): string {
  const spec = resolveOfferChannelBadgeSpec(off);
  if (!spec) return '';
  return renderOfferBadgeSpecHtml(spec);
}

function resolveOfferOriginBadgeSpec(
  off: Pick<ExtensionOfferItem, 'title'>
): OfferBadgeSpec | null {
  if (!isPlainRecord(off)) return null;
  const origin = detectProductOrigin(
    safeString(safeGetOwn(off, 'title'), MAX_PANEL_TEXT_LENGTH)
  );
  if (origin === 'official_vna') {
    return makeOfferBadgeSpec({
      kind: 'origin_vna',
      className: 'offer-mark offer-mark-info',
      label: t('offerOriginOfficialVna'),
    });
  }
  if (origin === 'imported') {
    return makeOfferBadgeSpec({
      kind: 'origin_imported',
      className: 'offer-mark offer-mark-warn',
      label: t('offerOriginImported'),
    });
  }
  return null;
}

/**
 * Distribution origin pill (`VN/A` vs parallel import), returning empty string
 * when origin is unknown so unverified labels are never fabricated.
 */
export function renderOfferOriginBadgeHtml(
  off: Pick<ExtensionOfferItem, 'title'>
): string {
  const spec = resolveOfferOriginBadgeSpec(off);
  return spec ? renderOfferBadgeSpecHtml(spec) : '';
}

const BOUND_LOGO_FALLBACK_TARGETS = new WeakSet<object>();

/**
 * Switches a broken `<img data-merchant-logo-img="true">` into its companion
 * monogram fallback without relying on inline `onerror` handlers (MV3 CSP
 * compliant, DOS/Rate#3819).
 */
export function applyMerchantLogoFallbackToImage(imgEl: unknown): boolean {
  if (!imgEl || typeof imgEl !== 'object') return false;
  try {
    const el = imgEl as {
      getAttribute?: (name: string) => string | null;
      setAttribute?: (name: string, value: string) => void;
      style?: { display?: string; background?: string; borderColor?: string };
      parentElement?: {
        getAttribute?: (name: string) => string | null;
        setAttribute?: (name: string, value: string) => void;
        style?: { background?: string; borderColor?: string };
        querySelector?: (selector: string) => {
          style?: { display?: string };
          removeAttribute?: (name: string) => void;
        } | null;
      } | null;
    };
    if (
      typeof el.getAttribute !== 'function' ||
      el.getAttribute('data-merchant-logo-img') !== 'true'
    ) {
      return false;
    }
    if (el.style) {
      el.style.display = 'none';
    }
    if (typeof el.setAttribute === 'function') {
      el.setAttribute('aria-hidden', 'true');
      el.setAttribute('data-merchant-logo-failed', 'true');
    }
    const container = el.parentElement;
    if (container && typeof container === 'object') {
      if (typeof container.setAttribute === 'function') {
        container.setAttribute('data-merchant-avatar', 'fallback');
      }
      if (container.style) {
        container.style.background = 'transparent';
        container.style.borderColor = 'transparent';
      }
      const fallback =
        typeof container.querySelector === 'function'
          ? container.querySelector('[data-merchant-avatar-fallback="true"]')
          : null;
      if (fallback && typeof fallback === 'object' && fallback.style) {
        fallback.style.display = 'inline-flex';
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Registers an idempotent capture-phase `error` listener on a Document or
 * container element so broken merchant logos gracefully reveal their platform
 * monogram fallback under strict MV3 CSP (DOS/Rate#3819).
 */
export function bindMerchantLogoErrorFallback(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  try {
    const node = target as {
      addEventListener?: (
        type: string,
        listener: (event: unknown) => void,
        options?: boolean | AddEventListenerOptions
      ) => void;
      querySelectorAll?: (selector: string) => ArrayLike<unknown>;
    };
    if (typeof node.querySelectorAll === 'function') {
      const imgs = node.querySelectorAll('img[data-merchant-logo-img="true"]');
      const len =
        imgs &&
        typeof imgs.length === 'number' &&
        Number.isSafeInteger(imgs.length)
          ? Math.min(imgs.length, MAX_OFFERS_FOR_PANEL)
          : 0;
      for (let i = 0; i < len; i += 1) {
        try {
          const img = imgs[i] as {
            complete?: unknown;
            naturalWidth?: unknown;
          } | null;
          if (img && img.complete === true && img.naturalWidth === 0) {
            applyMerchantLogoFallbackToImage(img);
          }
        } catch {
          // Ignore throwing element getters in mocked DOM lists.
        }
      }
    }
    if (BOUND_LOGO_FALLBACK_TARGETS.has(target)) {
      return true;
    }
    if (typeof node.addEventListener !== 'function') {
      return false;
    }
    node.addEventListener(
      'error',
      (event: unknown) => {
        try {
          const evTarget =
            event && typeof event === 'object'
              ? (event as { target?: unknown }).target
              : null;
          applyMerchantLogoFallbackToImage(evTarget);
        } catch {
          // Ignore malformed error events.
        }
      },
      true
    );
    BOUND_LOGO_FALLBACK_TARGETS.add(target);
    return true;
  } catch {
    return false;
  }
}

function ensureDocumentLogoErrorFallback(): void {
  try {
    if (typeof document !== 'undefined' && document) {
      bindMerchantLogoErrorFallback(document);
    }
  } catch {
    // Pure non-DOM runtime or throwing global document mock.
  }
}

/**
 * Renders the compact 24x24 merchant logo tile HTML with a CSP-safe hidden
 * monogram fallback (zero inline `onerror`), or direct monogram fallback when
 * `logo_url` is absent or rejected by `sanitizeMerchantLogoUrl` (DOS/Rate#3819).
 */
export function renderMerchantAvatarHtml(
  merchant: unknown,
  platform: unknown
): string {
  const merchantObj = isPlainRecord(merchant) ? merchant : null;
  const merchantName = safeString(
    safeGetOwn(merchantObj, 'name'),
    MAX_PANEL_SHORT_TEXT_LENGTH
  ).trim();
  const safeLogoUrl = sanitizeMerchantLogoUrl(
    safeGetOwn(merchantObj, 'logo_url')
  );
  const brand = resolveExtensionStoreBrand(platform, merchantName);

  if (!safeLogoUrl) {
    return `<span aria-hidden="true" data-merchant-avatar="fallback" data-store-brand="${escapeHtml(brand.key)}" style="display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:6px;flex-shrink:0;font-size:10px;font-weight:700;line-height:1;letter-spacing:-0.02em;user-select:none;border:1px solid ${brand.border};background:${brand.bg};color:${brand.fg};">${escapeHtml(brand.monogram)}</span>`;
  }

  const safeAlt = safeString(merchantName || brand.label, 120).trim();
  return `<span data-merchant-avatar="logo" data-store-brand="${escapeHtml(brand.key)}" style="position:relative;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:6px;overflow:hidden;flex-shrink:0;border:1px solid var(--border);background:#ffffff;"><span aria-hidden="true" data-merchant-avatar-fallback="true" style="display:none;align-items:center;justify-content:center;width:100%;height:100%;border-radius:5px;font-size:10px;font-weight:700;line-height:1;letter-spacing:-0.02em;user-select:none;border:1px solid ${brand.border};background:${brand.bg};color:${brand.fg};">${escapeHtml(brand.monogram)}</span><img src="${escapeHtml(safeLogoUrl)}" alt="${escapeHtml(safeAlt)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-merchant-logo-img="true" style="display:block;width:100%;height:100%;object-fit:contain;padding:2px;" /></span>`;
}

/**
 * Builds the compact 24x24 merchant logo tile using safe DOM APIs (zero
 * `innerHTML`) with `referrerPolicy = 'no-referrer'`, `loading = 'lazy'`,
 * `decoding = 'async'`, and a CSP-safe `error` listener fallback (DOS/Rate#3819).
 */
export function buildMerchantAvatarElement(
  merchant: unknown,
  platform: unknown,
  doc?: Document | null
): HTMLSpanElement | null {
  try {
    const targetDoc =
      doc ?? (typeof document !== 'undefined' ? document : null);
    if (!targetDoc || typeof targetDoc.createElement !== 'function') {
      return null;
    }
    const merchantObj = isPlainRecord(merchant) ? merchant : null;
    const merchantName = safeString(
      safeGetOwn(merchantObj, 'name'),
      MAX_PANEL_SHORT_TEXT_LENGTH
    ).trim();
    const safeLogoUrl = sanitizeMerchantLogoUrl(
      safeGetOwn(merchantObj, 'logo_url')
    );
    const brand = resolveExtensionStoreBrand(platform, merchantName);

    if (!safeLogoUrl) {
      const fallback = targetDoc.createElement('span');
      fallback.setAttribute('aria-hidden', 'true');
      fallback.setAttribute('data-merchant-avatar', 'fallback');
      fallback.setAttribute('data-store-brand', brand.key);
      fallback.style.display = 'inline-flex';
      fallback.style.alignItems = 'center';
      fallback.style.justifyContent = 'center';
      fallback.style.width = '24px';
      fallback.style.height = '24px';
      fallback.style.borderRadius = '6px';
      fallback.style.flexShrink = '0';
      fallback.style.fontSize = '10px';
      fallback.style.fontWeight = '700';
      fallback.style.lineHeight = '1';
      fallback.style.letterSpacing = '-0.02em';
      fallback.style.userSelect = 'none';
      fallback.style.border = `1px solid ${brand.border}`;
      fallback.style.background = brand.bg;
      fallback.style.color = brand.fg;
      fallback.textContent = brand.monogram;
      return fallback;
    }

    const wrapper = targetDoc.createElement('span');
    wrapper.setAttribute('data-merchant-avatar', 'logo');
    wrapper.setAttribute('data-store-brand', brand.key);
    wrapper.style.position = 'relative';
    wrapper.style.display = 'inline-flex';
    wrapper.style.alignItems = 'center';
    wrapper.style.justifyContent = 'center';
    wrapper.style.width = '24px';
    wrapper.style.height = '24px';
    wrapper.style.borderRadius = '6px';
    wrapper.style.overflow = 'hidden';
    wrapper.style.flexShrink = '0';
    wrapper.style.border = '1px solid var(--border)';
    wrapper.style.background = '#ffffff';

    const fallback = targetDoc.createElement('span');
    fallback.setAttribute('aria-hidden', 'true');
    fallback.setAttribute('data-merchant-avatar-fallback', 'true');
    fallback.style.display = 'none';
    fallback.style.alignItems = 'center';
    fallback.style.justifyContent = 'center';
    fallback.style.width = '100%';
    fallback.style.height = '100%';
    fallback.style.borderRadius = '5px';
    fallback.style.fontSize = '10px';
    fallback.style.fontWeight = '700';
    fallback.style.lineHeight = '1';
    fallback.style.letterSpacing = '-0.02em';
    fallback.style.userSelect = 'none';
    fallback.style.border = `1px solid ${brand.border}`;
    fallback.style.background = brand.bg;
    fallback.style.color = brand.fg;
    fallback.textContent = brand.monogram;

    const img = targetDoc.createElement('img');
    const safeAlt = safeString(merchantName || brand.label, 120).trim();
    // Apply privacy, lazy-loading, styling, and error fallback listener BEFORE
    // assigning `src` so the browser never initiates an eager/default-referrer
    // fetch or races an immediate load error.
    img.alt = safeAlt;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.referrerPolicy = 'no-referrer';
    img.setAttribute('alt', safeAlt);
    img.setAttribute('loading', 'lazy');
    img.setAttribute('decoding', 'async');
    img.setAttribute('referrerpolicy', 'no-referrer');
    img.setAttribute('data-merchant-logo-img', 'true');
    img.style.display = 'block';
    img.style.width = '100%';
    img.style.height = '100%';
    img.style.objectFit = 'contain';
    img.style.padding = '2px';

    const onImgError = () => {
      try {
        img.style.display = 'none';
        img.setAttribute('aria-hidden', 'true');
        img.setAttribute('data-merchant-logo-failed', 'true');
        wrapper.setAttribute('data-merchant-avatar', 'fallback');
        wrapper.style.background = 'transparent';
        wrapper.style.borderColor = 'transparent';
        fallback.style.display = 'inline-flex';
      } catch {
        // Ignore throwing DOM mocks during error fallback.
      }
    };
    if (typeof img.addEventListener === 'function') {
      img.addEventListener('error', onImgError);
    }
    img.src = safeLogoUrl;
    wrapper.appendChild(fallback);
    wrapper.appendChild(img);
    if (img.complete === true && img.naturalWidth === 0) {
      onImgError();
    }
    return wrapper;
  } catch {
    return null;
  }
}

interface ResolvedOfferViewModel {
  readonly muted: boolean;
  readonly soldOut: boolean;
  readonly platformRaw: unknown;
  readonly platformText: string;
  readonly merchantObj: Record<string, unknown> | null;
  readonly merchantName: string;
  readonly ratingStars5: number | null;
  readonly riskLabel: string;
  readonly isHighTrust: boolean;
  readonly badges: OfferBadgeSpec[];
  readonly offerUrlRaw: unknown;
  readonly formattedPrice: string;
  readonly offerLinkAriaLabel: string;
}

function resolveOfferRatingStars5(raw: unknown): number | null {
  let rating: number | null = null;
  try {
    rating = normalizeFiveStarRating(raw);
  } catch {
    rating = null;
  }
  const safeRating = safeFiniteNumber(rating);
  if (
    safeRating === null ||
    Object.is(safeRating, -0) ||
    safeRating <= 0 ||
    safeRating > 5
  ) {
    return null;
  }
  const rounded = roundHalfUpDecimal(safeRating, 1);
  if (
    !Number.isFinite(rounded) ||
    Object.is(rounded, -0) ||
    rounded <= 0 ||
    rounded > 5
  ) {
    return null;
  }
  return rounded;
}

function formatOfferRatingAriaLabel(formattedStars: string): string {
  return (
    safeString(
      t('offerRatingAria', [formattedStars]),
      MAX_PANEL_SHORT_TEXT_LENGTH
    ).trim() || formattedStars
  );
}

/**
 * Builds a WCAG 2.5.3 Label-in-Name compliant `aria-label` for an outbound
 * offer link. Always preserves the exact visible CTA text at the start so
 * speech-control users can activate the link by speaking its visible label,
 * while giving screen-reader users store/platform context (DOS/Rate#3884).
 */
export function buildOfferOutboundAriaLabel(
  visibleLabel: unknown,
  contextLabel?: unknown,
  platformLabel?: unknown,
  extraNote?: unknown
): string {
  const normalizeSegment = (raw: unknown, maxLen: number): string => {
    if (typeof raw !== 'string') return '';
    const cleaned = stripLoneSurrogates(raw)
      .replace(/[\t\r\n]+/g, ' ')
      .replace(/\p{Cc}+/gu, '')
      .replace(/ {2,}/g, ' ')
      .replace(/^ +| +$/g, '');
    return maxLen > 0 ? sliceCodePoints(cleaned, maxLen) : cleaned;
  };
  const cleanVisible = normalizeSegment(
    visibleLabel,
    MAX_PANEL_SHORT_TEXT_LENGTH
  );
  const cleanContext = normalizeSegment(
    contextLabel,
    MAX_PANEL_SHORT_TEXT_LENGTH
  );
  const cleanPlatform = normalizeSegment(platformLabel, 64);
  const cleanExtra = normalizeSegment(extraNote, MAX_PANEL_SHORT_TEXT_LENGTH);

  const parts: string[] = [];
  const seenLower = new Set<string>();
  for (const part of [cleanVisible, cleanContext, cleanPlatform, cleanExtra]) {
    if (!part) continue;
    const key = part.toLowerCase();
    if (seenLower.has(key)) continue;
    seenLower.add(key);
    parts.push(part);
  }
  return parts.join(' - ');
}

function resolveOfferViewModel(
  rawOff: ExtensionOfferItem,
  cheapest: boolean,
  locale: string,
  fallbackCurrency?: string | null
): ResolvedOfferViewModel | null {
  if (!isPlainRecord(rawOff)) return null;
  const marks = offerMarkItems(rawOff);
  const soldOut = isOfferSoldOut(rawOff);
  const muted = !isOfferBuyable(rawOff);
  const ratingStars5 = resolveOfferRatingStars5(
    safeGetOwn(rawOff, 'rating_star')
  );
  const rawMerchant = safeGetOwn(rawOff, 'merchant');
  const merchantObj = isPlainRecord(rawMerchant) ? rawMerchant : null;
  const cleanMerchant = Object.create(null) as {
    risk_score: number | null;
    trust_score: number | null;
    name: string;
  };
  setOwnProperty(
    cleanMerchant,
    'risk_score',
    safeFiniteNumber(safeGetOwn(merchantObj, 'risk_score'))
  );
  setOwnProperty(
    cleanMerchant,
    'trust_score',
    safeFiniteNumber(safeGetOwn(merchantObj, 'trust_score'))
  );
  setOwnProperty(
    cleanMerchant,
    'name',
    safeString(safeGetOwn(merchantObj, 'name'), MAX_PANEL_SHORT_TEXT_LENGTH)
  );
  const isHighTrust = merchantTrustColor(cleanMerchant) === 'var(--green-text)';
  const platformRaw = safeGetOwn(rawOff, 'platform');
  const platformText = safeString(platformRaw, 64).toUpperCase();
  const off = Object.create(null) as { merchant: typeof cleanMerchant };
  setOwnProperty(off, 'merchant', cleanMerchant);
  // The combined score, as the product page labels it (DOS/Rate#1280).
  // No score at all: "no data yet", never 0/100 (DOS/Rate#1484).
  const riskLabel =
    off.merchant.risk_score == null
      ? t('offerCombinedRiskNoData')
      : t('offerCombinedRisk', [
          formatSafeNumber(
            off.merchant.risk_score,
            { min: 0, max: 100 },
            locale
          ),
        ]);
  const badges: OfferBadgeSpec[] = [];
  const channelBadge = resolveOfferChannelBadgeSpec(rawOff);
  if (channelBadge) badges.push(channelBadge);
  const originBadge = resolveOfferOriginBadgeSpec(rawOff);
  if (originBadge) badges.push(originBadge);
  if (cheapest) {
    badges.push(
      makeOfferBadgeSpec({
        kind: 'cheapest',
        className: 'offer-mark offer-mark-best',
        label: t('offerCheapest'),
      })
    );
  }
  for (const m of marks) {
    badges.push(
      makeOfferBadgeSpec({
        kind: m.warn ? 'mark_warn' : 'mark_muted',
        className: `offer-mark ${m.warn ? 'offer-mark-warn' : 'offer-mark-muted'}`,
        label: m.text,
      })
    );
  }
  const offerPrice = safePositivePrice(safeGetOwn(rawOff, 'price_current'));
  const rawOfferCurrency = safeGetOwn(rawOff, 'currency');
  const offerCurrency =
    typeof rawOfferCurrency === 'string'
      ? safeString(rawOfferCurrency, 16)
      : fallbackCurrency;
  const formattedPrice = formatSafeExtensionPrice(offerPrice, {
    currency: offerCurrency,
    fallbackText: t('notAvailable'),
    locale,
  });
  const offerLinkAriaLabel = buildOfferOutboundAriaLabel(
    formattedPrice,
    cleanMerchant.name,
    platformText,
    soldOut ? t('offerLastSeenPrice') : undefined
  );
  return {
    muted,
    soldOut,
    platformRaw,
    platformText,
    merchantObj,
    merchantName: cleanMerchant.name,
    ratingStars5,
    riskLabel,
    isHighTrust,
    badges,
    offerUrlRaw: safeGetOwn(rawOff, 'url'),
    formattedPrice,
    offerLinkAriaLabel,
  };
}

export interface RenderOfferItemOptions {
  cheapest?: boolean;
  locale?: string;
  fallbackCurrency?: string | null;
  doc?: Document | null;
}

/**
 * Renders a single sidepanel offer row using strictly safe DOM APIs (zero
 * `innerHTML`), including sanitized HTTPS merchant logo with monogram fallback
 * and official/verified store badge pills (DOS/Rate#3819).
 */
export function renderOfferItem(
  rawOff: ExtensionOfferItem,
  options: RenderOfferItemOptions = {}
): HTMLDivElement | null {
  try {
    const safeOpts = isPlainRecord(options) ? options : null;
    const rawDoc = safeOpts ? safeGetOwn(safeOpts, 'doc') : undefined;
    const targetDoc =
      rawDoc && typeof rawDoc === 'object'
        ? (rawDoc as Document)
        : typeof document !== 'undefined'
          ? document
          : null;
    if (!targetDoc || typeof targetDoc.createElement !== 'function') {
      return null;
    }
    const rawLocale = safeOpts ? safeGetOwn(safeOpts, 'locale') : undefined;
    const locale =
      (typeof rawLocale === 'string' ? safeString(rawLocale, 32).trim() : '') ||
      t('langCode');
    const cheapest = safeOpts
      ? safeGetOwn(safeOpts, 'cheapest') === true
      : false;
    const rawFallbackCurrency = safeOpts
      ? safeGetOwn(safeOpts, 'fallbackCurrency')
      : undefined;
    const fallbackCurrency =
      typeof rawFallbackCurrency === 'string'
        ? safeString(rawFallbackCurrency, 16)
        : null;

    const vm = resolveOfferViewModel(
      rawOff,
      cheapest,
      locale,
      fallbackCurrency
    );
    if (!vm) return null;

    const row = targetDoc.createElement('div');
    row.className = `offer-item${vm.muted ? ' offer-item-muted' : ''}`;

    const avatar = buildMerchantAvatarElement(
      vm.merchantObj,
      vm.platformRaw,
      targetDoc
    );
    if (avatar) {
      row.appendChild(avatar);
    }

    const main = targetDoc.createElement('div');
    main.className = 'offer-main';

    const shop = targetDoc.createElement('div');
    shop.className = 'offer-shop';
    if (isForeignVietnamese(vm.merchantName)) {
      const nameSpan = targetDoc.createElement('span');
      nameSpan.setAttribute('lang', 'vi');
      nameSpan.textContent = vm.merchantName;
      shop.appendChild(nameSpan);
    } else {
      shop.appendChild(targetDoc.createTextNode(vm.merchantName));
    }

    for (const badge of vm.badges) {
      shop.appendChild(targetDoc.createTextNode(' '));
      const pill = targetDoc.createElement('span');
      pill.className = badge.className;
      const merchantBadge = safeGetOwn(badge, 'merchantBadge');
      if (typeof merchantBadge === 'string' && merchantBadge.length > 0) {
        pill.setAttribute('data-merchant-badge', merchantBadge);
      }
      if (safeGetOwn(badge, 'verified') === true) {
        pill.setAttribute('data-merchant-verified', 'true');
      }
      if (safeGetOwn(badge, 'checkmark') === true) {
        const checkSpan = targetDoc.createElement('span');
        checkSpan.setAttribute('aria-hidden', 'true');
        checkSpan.textContent = '✓ ';
        pill.appendChild(checkSpan);
      }
      pill.appendChild(targetDoc.createTextNode(badge.label));
      shop.appendChild(pill);
    }

    const metaEl = targetDoc.createElement('div');
    metaEl.className = 'offer-meta';
    const metaParts: Array<
      | { kind: 'text'; text: string }
      | { kind: 'rating'; stars5: number }
      | { kind: 'highTrust'; text: string }
    > = [];
    if (vm.platformText) {
      metaParts.push({ kind: 'text', text: vm.platformText });
    }
    if (vm.ratingStars5 !== null) {
      metaParts.push({ kind: 'rating', stars5: vm.ratingStars5 });
    }
    if (vm.riskLabel) {
      metaParts.push({ kind: 'text', text: vm.riskLabel });
    }
    if (vm.isHighTrust) {
      metaParts.push({ kind: 'highTrust', text: t('offerHighTrust') });
    }
    metaParts.forEach((part, idx) => {
      if (idx > 0) {
        metaEl.appendChild(targetDoc.createTextNode(' - '));
      }
      if (part.kind === 'rating') {
        metaEl.appendChild(
          buildOfferRatingChipElement(targetDoc, part.stars5, locale)
        );
      } else if (part.kind === 'highTrust') {
        const trustSpan = targetDoc.createElement('span');
        trustSpan.className = 'offer-trust-high';
        trustSpan.appendChild(targetDoc.createTextNode(part.text));
        metaEl.appendChild(trustSpan);
      } else {
        metaEl.appendChild(targetDoc.createTextNode(part.text));
      }
    });

    main.appendChild(shop);
    main.appendChild(metaEl);
    row.appendChild(main);

    const link = targetDoc.createElement('a');
    const safeHref = sanitizeRawStrictHttpHref(vm.offerUrlRaw);
    link.href = safeHref;
    link.setAttribute('href', safeHref);
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.className = `offer-price${vm.muted ? ' offer-price-muted' : ''}`;
    link.style.textDecoration = 'none';
    if (vm.soldOut) {
      link.title = t('offerLastSeenPrice');
    }
    if (vm.offerLinkAriaLabel) {
      link.setAttribute('aria-label', vm.offerLinkAriaLabel);
    }
    link.textContent = vm.formattedPrice;
    row.appendChild(link);

    return row;
  } catch {
    return null;
  }
}

function renderOfferRowHtml(
  rawOff: ExtensionOfferItem,
  cheapest: boolean,
  locale: string,
  fallbackCurrency?: string | null
): string {
  const vm = resolveOfferViewModel(rawOff, cheapest, locale, fallbackCurrency);
  if (!vm) return '';
  const avatarHtml = renderMerchantAvatarHtml(vm.merchantObj, vm.platformRaw);
  const ratingChipHtml =
    vm.ratingStars5 !== null
      ? renderOfferRatingChipHtml(vm.ratingStars5, locale)
      : '';
  const meta = [
    escapeHtml(vm.platformText),
    ratingChipHtml,
    escapeHtml(vm.riskLabel),
    ...(vm.isHighTrust
      ? [
          `<span class="offer-trust-high">${escapeHtml(t('offerHighTrust'))}</span>`,
        ]
      : []),
  ].filter(Boolean);
  const shopBadgesHtml = vm.badges
    .map((spec) => renderOfferBadgeSpecHtml(spec))
    .join(' ');
  const priceTitle = vm.soldOut
    ? ` title="${escapeHtml(t('offerLastSeenPrice'))}"`
    : '';
  const priceAriaLabel = vm.offerLinkAriaLabel
    ? ` aria-label="${escapeHtml(vm.offerLinkAriaLabel)}"`
    : '';
  return `
            <div class="offer-item${vm.muted ? ' offer-item-muted' : ''}">
              ${avatarHtml}
              <div class="offer-main">
                <div class="offer-shop">
                  ${contentTextHtml(vm.merchantName)}
                  ${shopBadgesHtml}
                </div>
                <div class="offer-meta">
                  ${meta.join(' - ')}
                </div>
              </div>
              <a href="${sanitizeStrictHttpHref(vm.offerUrlRaw)}" target="_blank" rel="noopener noreferrer" class="offer-price${vm.muted ? ' offer-price-muted' : ''}"${priceTitle}${priceAriaLabel} style="text-decoration:none;">
                ${escapeHtml(vm.formattedPrice)}
              </a>
            </div>
          `;
}

/** The store price list card, or '' with no offer (DOS/Rate#1297). */
export function renderOffersCardHtml(
  offers: ExtensionOfferItem[],
  locale = t('langCode'),
  fallbackCurrency?: string | null
): string {
  const ordered = orderOffersForPanel(offers);
  if (ordered.length === 0) return '';
  ensureDocumentLogoErrorFallback();
  const safeLocale =
    (typeof locale === 'string' ? safeString(locale, 32).trim() : '') ||
    t('langCode');
  const cheapestId = cheapestBuyableOfferId(ordered);
  return `
      <div class="card">
        <div class="card-title">${escapeHtml(t('offersCardTitle', [formatSafeNumber(ordered.length, { min: 0 }, safeLocale)]))}</div>
        ${ordered
          .slice(0, 5)
          .map((off) => {
            const offId = safeGetOwn(off, 'id');
            return renderOfferRowHtml(
              off,
              cheapestId !== null &&
                typeof offId === 'string' &&
                offId === cheapestId,
              safeLocale,
              fallbackCurrency
            );
          })
          .join('')}
      </div>
    `;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const EXPERT_STAR_TILE_X = [1, 19, 37, 55, 73] as const;
const EXPERT_STAR_PATH_D =
  'M8 2.4l1.55 3.35 3.68.49-2.7 2.57.68 3.64L8 10.7l-3.21 1.75.68-3.64-2.7-2.57 3.68-.49z';
const OFFER_STAR_SVG_WIDTH = 68;
const OFFER_STAR_SVG_HEIGHT = 12;

/**
 * Five boxed star tiles matching Rate Web's 5-star row geometry (DOS/Rate#3797, #3830, #3884).
 * Static inline SVG only (no scripts, no inline handlers, strict MV3 CSP).
 */
function buildFiveStarRowSvgHtml(
  tileFill: string,
  starFill: string,
  width = 79,
  height = 14
): string {
  const tiles = EXPERT_STAR_TILE_X.map(
    (x) =>
      `<g transform="translate(${x},0)"><rect width="16" height="16" rx="2.6" fill="${tileFill}"/><path fill="${starFill}" d="${EXPERT_STAR_PATH_D}"/></g>`
  ).join('');
  return `<svg xmlns="${SVG_NS}" viewBox="0 0 90 16" width="${width}" height="${height}" aria-hidden="true" focusable="false" style="display:block;flex-shrink:0;">${tiles}</svg>`;
}

function buildFiveStarRowSvgElement(
  targetDoc: Document,
  tileFill: string,
  starFill: string,
  width = OFFER_STAR_SVG_WIDTH,
  height = OFFER_STAR_SVG_HEIGHT
): Element {
  const createSvgNode = (tag: string): Element =>
    typeof targetDoc.createElementNS === 'function'
      ? targetDoc.createElementNS(SVG_NS, tag)
      : targetDoc.createElement(tag);
  const svg = createSvgNode('svg');
  svg.setAttribute('viewBox', '0 0 90 16');
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('style', 'display:block;flex-shrink:0;');
  for (const x of EXPERT_STAR_TILE_X) {
    const group = createSvgNode('g');
    group.setAttribute('transform', `translate(${x},0)`);
    const rect = createSvgNode('rect');
    rect.setAttribute('width', '16');
    rect.setAttribute('height', '16');
    rect.setAttribute('rx', '2.6');
    rect.setAttribute('fill', tileFill);
    const starPath = createSvgNode('path');
    starPath.setAttribute('fill', starFill);
    starPath.setAttribute('d', EXPERT_STAR_PATH_D);
    group.appendChild(rect);
    group.appendChild(starPath);
    svg.appendChild(group);
  }
  return svg;
}

const EXPERT_STARS_TRACK_SVG = buildFiveStarRowSvgHtml('#e2e8f0', '#64748b');
const EXPERT_STARS_FILL_SVG = buildFiveStarRowSvgHtml('#4f46e5', '#ffffff');
const EXPERT_STARS_EMPTY_SVG = buildFiveStarRowSvgHtml('#e2e8f0', '#64748b');

const BUYER_STARS_TRACK_SVG = buildFiveStarRowSvgHtml('#e2e8f0', '#64748b');
const BUYER_STARS_FILL_SVG = buildFiveStarRowSvgHtml('#f59e0b', '#09090b');
const BUYER_STARS_EMPTY_SVG = buildFiveStarRowSvgHtml('#e2e8f0', '#64748b');

const OFFER_STARS_TRACK_SVG = buildFiveStarRowSvgHtml(
  '#e2e8f0',
  '#64748b',
  OFFER_STAR_SVG_WIDTH,
  OFFER_STAR_SVG_HEIGHT
);
const OFFER_STARS_FILL_SVG = buildFiveStarRowSvgHtml(
  '#f59e0b',
  '#09090b',
  OFFER_STAR_SVG_WIDTH,
  OFFER_STAR_SVG_HEIGHT
);

/**
 * Compact boxed 5-star SVG rating chip for individual offer cards (DOS/Rate#3884).
 * Uses strictly 5-star scale and static inline SVG (MV3 CSP safe).
 */
function renderOfferRatingChipHtml(stars5: number, locale: string): string {
  const formattedStars = formatSafeNumber(
    stars5,
    { min: 0, max: 5, decimals: 1 },
    locale
  );
  const fillPercent = Math.max(
    0,
    Math.min(100, Math.round((stars5 / 5) * 100))
  );
  const ariaLabel = formatOfferRatingAriaLabel(formattedStars);
  return `<span class="offer-rating-chip" data-offer-rating="true" data-offer-stars="${stars5.toFixed(1)}" role="img" aria-label="${escapeHtml(ariaLabel)}" style="display:inline-flex;align-items:center;gap:4px;vertical-align:middle;color:var(--amber-text);"><span aria-hidden="true" style="position:relative;display:inline-block;width:${OFFER_STAR_SVG_WIDTH}px;height:${OFFER_STAR_SVG_HEIGHT}px;flex-shrink:0;line-height:0;">${OFFER_STARS_TRACK_SVG}<span data-offer-stars-fill="true" style="position:absolute;top:0;left:0;bottom:0;width:${fillPercent}%;overflow:hidden;">${OFFER_STARS_FILL_SVG}</span></span><span aria-hidden="true" data-offer-stars-value="true" style="font-size:12px;font-weight:700;font-variant-numeric:tabular-nums;line-height:1;">${escapeHtml(formattedStars)}</span></span>`;
}

function buildOfferRatingChipElement(
  targetDoc: Document,
  stars5: number,
  locale: string
): HTMLSpanElement {
  const formattedStars = formatSafeNumber(
    stars5,
    { min: 0, max: 5, decimals: 1 },
    locale
  );
  const fillPercent = Math.max(
    0,
    Math.min(100, Math.round((stars5 / 5) * 100))
  );
  const ariaLabel = formatOfferRatingAriaLabel(formattedStars);

  const chip = targetDoc.createElement('span');
  chip.className = 'offer-rating-chip';
  chip.setAttribute('data-offer-rating', 'true');
  chip.setAttribute('data-offer-stars', stars5.toFixed(1));
  chip.setAttribute('role', 'img');
  chip.setAttribute('aria-label', ariaLabel);
  chip.style.display = 'inline-flex';
  chip.style.alignItems = 'center';
  chip.style.gap = '4px';
  chip.style.verticalAlign = 'middle';
  chip.style.color = 'var(--amber-text)';

  const trackWrap = targetDoc.createElement('span');
  trackWrap.setAttribute('aria-hidden', 'true');
  trackWrap.style.position = 'relative';
  trackWrap.style.display = 'inline-block';
  trackWrap.style.width = `${OFFER_STAR_SVG_WIDTH}px`;
  trackWrap.style.height = `${OFFER_STAR_SVG_HEIGHT}px`;
  trackWrap.style.flexShrink = '0';
  trackWrap.style.lineHeight = '0';
  trackWrap.appendChild(
    buildFiveStarRowSvgElement(
      targetDoc,
      '#e2e8f0',
      '#64748b',
      OFFER_STAR_SVG_WIDTH,
      OFFER_STAR_SVG_HEIGHT
    )
  );

  const fillWrap = targetDoc.createElement('span');
  fillWrap.setAttribute('data-offer-stars-fill', 'true');
  fillWrap.style.position = 'absolute';
  fillWrap.style.top = '0';
  fillWrap.style.left = '0';
  fillWrap.style.bottom = '0';
  fillWrap.style.width = `${fillPercent}%`;
  fillWrap.style.overflow = 'hidden';
  fillWrap.appendChild(
    buildFiveStarRowSvgElement(
      targetDoc,
      '#f59e0b',
      '#09090b',
      OFFER_STAR_SVG_WIDTH,
      OFFER_STAR_SVG_HEIGHT
    )
  );
  trackWrap.appendChild(fillWrap);
  chip.appendChild(trackWrap);

  const valueSpan = targetDoc.createElement('span');
  valueSpan.setAttribute('aria-hidden', 'true');
  valueSpan.setAttribute('data-offer-stars-value', 'true');
  valueSpan.style.fontSize = '12px';
  valueSpan.style.fontWeight = '700';
  valueSpan.style.fontVariantNumeric = 'tabular-nums';
  valueSpan.style.lineHeight = '1';
  valueSpan.appendChild(targetDoc.createTextNode(formattedStars));
  chip.appendChild(valueSpan);

  return chip;
}

/**
 * The review card. With nothing analysed it says so instead of "100% genuine
 * of 0 reviews", and an unknown rating shows muted empty stars (DOS/Rate#1301).
 * Renders visual 5-star SVG tiles for both Buyer and Expert ratings, with
 * muted gray 5 empty stars + localized unrated text when missing
 * (DOS/Rate#3830, #3847).
 */
export function renderReviewCardHtml(
  reviews: ExtensionLookupData['reviewSummary'],
  master:
    | (Pick<
        NonNullable<ExtensionLookupData['masterProduct']>,
        | 'rating_score_5'
        | 'rating_score'
        | 'user_rating_weighted'
        | 'average_rating'
      > &
        Partial<
          Pick<
            NonNullable<ExtensionLookupData['masterProduct']>,
            'expert_rating' | 'expert_score_origin'
          >
        >)
    | null,
  locale = t('langCode')
): string {
  const hasReviewsRecord = isPlainRecord(reviews);
  let safeMaster: Pick<
    NonNullable<ExtensionLookupData['masterProduct']>,
    | 'rating_score_5'
    | 'rating_score'
    | 'user_rating_weighted'
    | 'average_rating'
  > | null = null;
  let rawExpertRating: unknown = undefined;
  let isAutomatedBenchmark = false;
  if (isPlainRecord(master)) {
    const cleanMaster = Object.create(null) as Record<string, unknown>;
    setOwnProperty(
      cleanMaster,
      'rating_score_5',
      safeGetOwn(master, 'rating_score_5')
    );
    setOwnProperty(
      cleanMaster,
      'rating_score',
      safeGetOwn(master, 'rating_score')
    );
    setOwnProperty(
      cleanMaster,
      'user_rating_weighted',
      safeGetOwn(master, 'user_rating_weighted')
    );
    setOwnProperty(
      cleanMaster,
      'average_rating',
      safeGetOwn(master, 'average_rating')
    );
    safeMaster = cleanMaster as unknown as NonNullable<typeof safeMaster>;
    rawExpertRating = safeGetOwn(master, 'expert_rating');
    isAutomatedBenchmark =
      safeGetOwn(master, 'expert_score_origin') === 'automated_benchmark';
  }
  let rawBuyerStars: number | null = null;
  try {
    rawBuyerStars = resolveExtensionMasterRating(safeMaster);
  } catch {
    rawBuyerStars = null;
  }
  const buyerStars5 =
    typeof rawBuyerStars === 'number' &&
    Number.isFinite(rawBuyerStars) &&
    !Object.is(rawBuyerStars, -0) &&
    rawBuyerStars > 0 &&
    rawBuyerStars <= 5
      ? rawBuyerStars
      : null;
  const expertStars5 = resolveExtensionExpertStars5(rawExpertRating);
  if (!hasReviewsRecord && buyerStars5 === null && expertStars5 === null) {
    return '';
  }

  const rawTotalAnalyzed = hasReviewsRecord
    ? safeGetOwn(reviews, 'total_analyzed')
    : undefined;
  const analysed = safeNonNegativeCount(rawTotalAnalyzed);
  const hasReviews = analysed !== null && analysed > 0;
  // The server writes the summary in Vietnamese only. An English
  // panel leaves it out rather than machine-translating it or guessing its
  // language: the genuine share and the count above say the same
  // (DOS/Rate#1374).
  const isViLocale =
    typeof locale === 'string' &&
    safeString(locale, 32).trim().toLowerCase().split(/[-_]/)[0] === 'vi';
  const rawAiSummary = hasReviewsRecord
    ? safeGetOwn(reviews, 'ai_summary')
    : undefined;
  const cleanSummary =
    typeof rawAiSummary === 'string'
      ? safeString(rawAiSummary, 1000).trim()
      : '';
  const summary =
    hasReviews && cleanSummary && isViLocale && t('langCode') === 'vi'
      ? cleanSummary
      : null;
  const authenticPct = hasReviewsRecord
    ? safeFiniteNumber(safeGetOwn(reviews, 'authentic_pct'))
    : null;
  let buyerBoxHtml: string;
  if (buyerStars5 !== null) {
    const formattedBuyerStars = formatSafeNumber(
      buyerStars5,
      { min: 0, max: 5, decimals: 1 },
      locale
    );
    const buyerFillPercent = Math.max(
      0,
      Math.min(100, Math.round((buyerStars5 / 5) * 100))
    );
    buyerBoxHtml = `
          <div class="stat-box" data-buyer-rating="true" data-buyer-rating-state="rated" data-buyer-stars="${buyerStars5.toFixed(1)}">
            <div class="stat-label" aria-hidden="true">${escapeHtml(t('reviewUserScore'))}</div>
            <div class="stat-val" role="img" aria-label="${escapeHtml(t('reviewBuyerAria', [formattedBuyerStars]))}" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;color:var(--amber-text);">
              <span aria-hidden="true" style="position:relative;display:inline-block;width:79px;height:14px;flex-shrink:0;line-height:0;">
                ${BUYER_STARS_TRACK_SVG}
                <span data-buyer-stars-fill="true" style="position:absolute;top:0;left:0;bottom:0;width:${buyerFillPercent}%;overflow:hidden;">${BUYER_STARS_FILL_SVG}</span>
              </span>
              <span aria-hidden="true" style="font-size:14px;font-weight:700;font-variant-numeric:tabular-nums;">${escapeHtml(formattedBuyerStars)}</span>
            </div>
          </div>`;
  } else {
    buyerBoxHtml = `
          <div class="stat-box" data-buyer-rating="true" data-buyer-rating-state="empty">
            <div class="stat-label" aria-hidden="true">${escapeHtml(t('reviewUserScore'))}</div>
            <div class="stat-val" role="img" aria-label="${escapeHtml(t('reviewBuyerUnratedAria'))}" style="display:flex;flex-direction:column;align-items:flex-start;gap:4px;">
              <span aria-hidden="true" data-buyer-stars-empty="true" style="display:inline-block;width:79px;height:14px;flex-shrink:0;line-height:0;">${BUYER_STARS_EMPTY_SVG}</span>
              <span aria-hidden="true" style="font-size:11px;font-weight:500;color:var(--text-muted);line-height:1.25;">${escapeHtml(t('reviewBuyerUnrated'))}</span>
            </div>
          </div>`;
  }
  let expertBoxHtml: string;
  if (expertStars5 !== null) {
    const formattedExpertStars = formatSafeNumber(
      expertStars5,
      { min: 0, max: 5, decimals: 1 },
      locale
    );
    const fillPercent = Math.max(
      0,
      Math.min(100, Math.round((expertStars5 / 5) * 100))
    );
    const ratedLabelKey = isAutomatedBenchmark
      ? 'reviewAutomatedBenchmarkLabel'
      : 'reviewExpertLabel';
    const ratedAriaKey = isAutomatedBenchmark
      ? 'reviewAutomatedBenchmarkAria'
      : 'reviewExpertAria';
    expertBoxHtml = `
          <div class="stat-box" data-expert-rating="true" data-expert-rating-state="rated" data-expert-stars="${expertStars5.toFixed(1)}"${isAutomatedBenchmark ? ' data-score-origin="automated_benchmark"' : ''}>
            <div class="stat-label" aria-hidden="true">${escapeHtml(t(ratedLabelKey))}</div>
            <div class="stat-val" role="img" aria-label="${escapeHtml(t(ratedAriaKey, [formattedExpertStars]))}" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;color:var(--indigo-text);">
              <span aria-hidden="true" style="position:relative;display:inline-block;width:79px;height:14px;flex-shrink:0;line-height:0;">
                ${EXPERT_STARS_TRACK_SVG}
                <span data-expert-stars-fill="true" style="position:absolute;top:0;left:0;bottom:0;width:${fillPercent}%;overflow:hidden;">${EXPERT_STARS_FILL_SVG}</span>
              </span>
              <span aria-hidden="true" style="font-size:14px;font-weight:700;font-variant-numeric:tabular-nums;">${escapeHtml(formattedExpertStars)}</span>
            </div>
          </div>`;
  } else {
    expertBoxHtml = `
          <div class="stat-box" data-expert-rating="true" data-expert-rating-state="empty">
            <div class="stat-label" aria-hidden="true">${escapeHtml(t('reviewExpertLabel'))}</div>
            <div class="stat-val" role="img" aria-label="${escapeHtml(t('reviewExpertUnratedAria'))}" style="display:flex;flex-direction:column;align-items:flex-start;gap:4px;">
              <span aria-hidden="true" data-expert-stars-empty="true" style="display:inline-block;width:79px;height:14px;flex-shrink:0;line-height:0;">${EXPERT_STARS_EMPTY_SVG}</span>
              <span aria-hidden="true" style="font-size:11px;font-weight:500;color:var(--text-muted);line-height:1.25;">${escapeHtml(t('reviewExpertUnrated'))}</span>
            </div>
          </div>`;
  }
  return `
      <div class="card">
        <div class="card-title">${escapeHtml(t('reviewCardTitle'))}</div>
        <div class="stats-grid">
          ${buyerBoxHtml}
          ${expertBoxHtml}
          <div class="stat-box" style="grid-column: 1 / -1;">
            <div class="stat-label">${escapeHtml(t('reviewAuthenticShare'))}</div>
            ${
              hasReviews
                ? `<div class="stat-val" style="color: var(--green-text);">${escapeHtml(t('reviewAuthenticValue', [formatSafeNumber(authenticPct, { min: 0, max: 100 }, locale), formatSafeNumber(analysed, { min: 0 }, locale)]))}</div>`
                : `<div class="stat-val">${escapeHtml(t('reviewNone'))}</div>`
            }
          </div>
        </div>
        ${
          summary
            ? `<p style="margin-top: 8px; color: var(--text-subtle); font-size: 13px;">${escapeHtml(summary)}</p>`
            : ''
        }
      </div>
    `;
}

/**
 * The lookup found no product, or the page is an accessory: the panel shows
 * a short state, not a product card (DOS/Rate#1299).
 */
export function isLookupWithoutProduct(
  lookup: Pick<
    ExtensionLookupData,
    'matchStatus' | 'isAccessoryOrPart' | 'priceAssessment'
  > | null
): boolean {
  if (!isPlainRecord(lookup)) return true;
  const matchStatus = safeGetOwn(lookup, 'matchStatus');
  const isAccessory = safeGetOwn(lookup, 'isAccessoryOrPart') === true;
  const assessment = safeGetOwn(lookup, 'priceAssessment');
  const verdict = safeGetOwn(assessment, 'verdict');
  return (
    matchStatus === 'not_found' ||
    matchStatus === 'accessory_skip' ||
    isAccessory ||
    verdict === 'accessory_skip'
  );
}

export function renderNotFoundHtml(
  signal: Pick<ExtractedPageProductSignal, 'title'> &
    Partial<
      Pick<
        ExtractedPageProductSignal,
        | 'price'
        | 'originalPrice'
        | 'ratingStar'
        | 'ratingCount'
        | 'selectedVariant'
        | 'stockState'
      >
    >,
  apiBaseUrl: string,
  accessory: boolean,
  locale = t('langCode')
): string {
  const rawTitle = safeGetOwn(signal, 'title');
  const query = safeString(rawTitle, 500).trim();
  const safeLocale =
    (typeof locale === 'string' ? safeString(locale, 32).trim() : '') ||
    t('langCode');
  const searchUrl = resolveSafeApiRelativeUrl(
    apiBaseUrl,
    query
      ? `/inspect?q=${encodeSurrogateSafeUriComponent(query, 500)}`
      : '/inspect',
    '/inspect'
  );

  let snapshotHtml = '';
  if (!accessory) {
    const rawPrice = safePositivePrice(safeGetOwn(signal, 'price'));
    const price =
      rawPrice !== null && rawPrice <= MAX_VALID_EXTENSION_VND_PRICE
        ? rawPrice
        : null;
    const rawOriginalPrice = safePositivePrice(
      safeGetOwn(signal, 'originalPrice')
    );
    const originalPrice =
      rawOriginalPrice !== null &&
      rawOriginalPrice <= MAX_VALID_EXTENSION_VND_PRICE &&
      price !== null &&
      rawOriginalPrice > price
        ? rawOriginalPrice
        : null;
    const starText = ratingStarText(
      safeGetOwn(signal, 'ratingStar'),
      safeLocale
    );
    const rawRatingCount = safeNonNegativeCount(
      safeGetOwn(signal, 'ratingCount')
    );
    const ratingCount =
      rawRatingCount !== null && rawRatingCount > 0 ? rawRatingCount : null;
    const selectedVariant = safeString(
      safeGetOwn(signal, 'selectedVariant'),
      MAX_PANEL_SHORT_TEXT_LENGTH
    ).trim();
    const rawStockState = safeGetOwn(signal, 'stockState');
    const stockBadge =
      rawStockState === 'in_stock'
        ? { label: t('notFoundStockInStock'), color: 'var(--green-text)' }
        : rawStockState === 'low_stock'
          ? { label: t('notFoundStockLowStock'), color: 'var(--amber-text)' }
          : rawStockState === 'out_of_stock'
            ? { label: t('notFoundStockOutOfStock'), color: 'var(--danger-text)' }
            : null;

    if (price !== null || starText !== null) {
      const boxes: string[] = [];
      if (price !== null) {
        const formattedPrice = formatSafeExtensionPrice(price, {
          currency: 'VND',
          fallbackText: t('notAvailable'),
          locale: safeLocale,
        });
        let originalPart = '';
        if (originalPrice !== null) {
          const formattedOriginal = formatSafeExtensionPrice(originalPrice, {
            currency: 'VND',
            fallbackText: t('notAvailable'),
            locale: safeLocale,
          });
          const discountPct = Math.round(
            ((originalPrice - price) / originalPrice) * 100
          );
          const discountBadge =
            discountPct > 0
              ? ` <span class="offer-mark offer-mark-warn">-${escapeHtml(formatSafeNumber(discountPct, { min: 1, max: 99 }, safeLocale))}%</span>`
              : '';
          originalPart = `<div style="margin-top: 2px; font-size: 12px; color: var(--text-muted);"><span style="text-decoration: line-through;">${escapeHtml(formattedOriginal)}</span>${discountBadge}</div>`;
        }
        boxes.push(`
          <div class="stat-box">
            <div class="stat-label">${escapeHtml(t('notFoundSnapshotPrice'))}</div>
            <div class="stat-val" style="color: var(--green-text);">${escapeHtml(formattedPrice)}</div>
            ${originalPart}
          </div>`);
      }
      if (starText !== null) {
        const countPart =
          ratingCount !== null
            ? ` <span style="font-size: 12px; font-weight: 500; color: var(--text-muted);">(${escapeHtml(t('notFoundSnapshotReviews', [formatSafeNumber(ratingCount, { min: 1 }, safeLocale)]))})</span>`
            : '';
        boxes.push(`
          <div class="stat-box">
            <div class="stat-label">${escapeHtml(t('notFoundSnapshotRating'))}</div>
            <div class="stat-val" style="color: var(--amber-text);">${escapeHtml(starText)}${countPart}</div>
          </div>`);
      }
      if (selectedVariant) {
        boxes.push(`
          <div class="stat-box">
            <div class="stat-label">${escapeHtml(t('notFoundSnapshotVariant'))}</div>
            <div class="stat-val" style="font-size: 13px; overflow-wrap: anywhere;">${contentTextHtml(selectedVariant)}</div>
          </div>`);
      }
      if (stockBadge) {
        boxes.push(`
          <div class="stat-box">
            <div class="stat-label">${escapeHtml(t('notFoundSnapshotStock'))}</div>
            <div class="stat-val" style="font-size: 13px; color: ${stockBadge.color};">${escapeHtml(stockBadge.label)}</div>
          </div>`);
      }
      snapshotHtml = `
        <div data-on-page-snapshot="true" style="margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--border);">
          <div class="card-title" style="margin-bottom: 6px;">${escapeHtml(t('notFoundSnapshotTitle'))}</div>
          <div class="stats-grid" style="margin-top: 0;">
            ${boxes.join('')}
          </div>
        </div>`;
    }
  }

  return `
      <div class="card">
        <div class="card-title">${escapeHtml(t('notFoundTitle'))}</div>
        ${query ? `<div class="product-name">${contentTextHtml(query)}</div>` : ''}
        <p style="color: var(--text-muted);">
          ${escapeHtml(t(accessory ? 'notFoundAccessory' : 'notFoundNoData'))}
        </p>
        ${snapshotHtml}
        <div class="btn-row">
          <a class="btn-secondary" href="${searchUrl}" target="_blank" rel="noopener noreferrer">${escapeHtml(t('notFoundSearch'))}</a>
        </div>
      </div>
    `;
}

type LookupFailureKind = 'rate_limited' | 'server' | 'network' | 'other';

/** `null` status: the request never got an answer (DOS/Rate#1300). */
export function classifyLookupFailure(
  status: number | null | undefined
): LookupFailureKind {
  if (
    typeof status !== 'number' ||
    !Number.isSafeInteger(status) ||
    status <= 0
  ) {
    return 'network';
  }
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'server';
  return 'other';
}

const LOOKUP_FAILURE_MESSAGE = {
  rate_limited: 'lookupErrorRateLimited',
  server: 'lookupErrorServer',
  network: 'lookupErrorNetwork',
  other: 'lookupErrorOther',
} as const satisfies Record<LookupFailureKind, MessageKey>;

/** An error card with a retry button (`data-action="retry"`), #1300. */
export function renderLookupErrorHtml(
  kind: LookupFailureKind,
  productTitle?: string | null,
  retryAfterSeconds?: number | null,
  locale = t('langCode')
): string {
  const safeKind: LookupFailureKind =
    typeof kind === 'string' && Object.hasOwn(LOOKUP_FAILURE_MESSAGE, kind)
      ? kind
      : 'other';
  const title = safeString(productTitle, MAX_PANEL_TEXT_LENGTH).trim();
  const safeRetryAfter = safeFiniteNumber(retryAfterSeconds);
  // A rate limit says how long to wait when the server said so (DOS/Rate#1466).
  const wait =
    safeKind === 'rate_limited' &&
    safeRetryAfter !== null &&
    safeRetryAfter > 0 &&
    safeRetryAfter <= Number.MAX_SAFE_INTEGER
      ? Math.ceil(safeRetryAfter)
      : null;
  const message =
    wait !== null
      ? t('lookupErrorRateLimitedWait', [
          formatSafeNumber(wait, { min: 1 }, locale),
        ])
      : t(LOOKUP_FAILURE_MESSAGE[safeKind]);
  return `
      <div class="card" role="alert">
        <div class="card-title">${escapeHtml(t('lookupErrorTitle'))}</div>
        ${title ? `<div class="product-name">${contentTextHtml(title)}</div>` : ''}
        <p style="color: var(--text-muted);">${escapeHtml(message)}</p>
        <div class="btn-row">
          <button type="button" class="btn-secondary" data-action="retry">${escapeHtml(t('retry'))}</button>
        </div>
      </div>
    `;
}

export interface PanelActionLink {
  href: string;
  label: string;
  icon?: string;
  primary?: boolean;
}

/**
 * The product card's links, two per row, each once: no rival means no
 * versus link, not a second inspect link (DOS/Rate#1299). `href`
 * values are already escaped by resolveSafeApiRelativeUrl.
 */
export function renderActionRowsHtml(links: PanelActionLink[]): string {
  const safeLinks: PanelActionLink[] = [];
  forEachOwnArrayItem(links, MAX_ACTION_LINKS, (item) => {
    if (!isPlainRecord(item)) return;
    const rawHref = safeGetOwn(item, 'href');
    const rawLabel = safeGetOwn(item, 'label');
    if (typeof rawHref !== 'string' || typeof rawLabel !== 'string') return;
    const rawIcon = safeGetOwn(item, 'icon');
    const primary = safeGetOwn(item, 'primary') === true;
    const entry = Object.create(null) as Record<string, unknown>;
    setOwnProperty(entry, 'href', sanitizeActionHref(rawHref));
    setOwnProperty(
      entry,
      'label',
      safeString(rawLabel, MAX_PANEL_SHORT_TEXT_LENGTH)
    );
    if (typeof rawIcon === 'string' && rawIcon) {
      setOwnProperty(entry, 'icon', safeString(rawIcon, 16));
    }
    if (primary) {
      setOwnProperty(entry, 'primary', true);
    }
    safeLinks.push(entry as unknown as PanelActionLink);
  });
  const rows: string[] = [];
  for (let i = 0; i < safeLinks.length; i += 2) {
    const cells = safeLinks
      .slice(i, i + 2)
      .map((l) => {
        const iconHtml = l.icon
          ? `<span aria-hidden="true">${escapeHtml(l.icon)} </span>`
          : '';
        return `<a class="${l.primary ? 'btn-primary' : 'btn-secondary'}" href="${l.href}" target="_blank" rel="noopener noreferrer">${iconHtml}${escapeHtml(l.label)}</a>`;
      })
      .join('\n        ');
    rows.push(
      `<div class="btn-row"${i > 0 ? ' style="margin-top: 6px;"' : ''}>
        ${cells}
      </div>`
    );
  }
  return rows.join('\n      ');
}

type MerchantTrustColor =
  | 'var(--green-text)'
  | 'var(--amber-text)'
  | 'var(--danger-text)'
  | 'var(--text-muted)';

/**
 * Resolves the side panel trust score colour using theme-aware CSS variables
 * meeting WCAG AA contrast in both Light and Dark themes from canonical rate.vn
 * merchant risk cutoffs (`risk < 20` / `trust > 80` green, `20 <= risk < 50` /
 * `trust > 50` amber, `risk >= 50` / `trust <= 50` danger, unknown muted),
 * preferring finite `risk_score` over `100 - trust_score` (DOS/Rate#1720).
 */
export function merchantTrustColor(
  merchant:
    | {
        risk_score?: number | null;
        trust_score?: number | null;
      }
    | null
    | undefined
): MerchantTrustColor {
  if (!isPlainRecord(merchant)) return 'var(--text-muted)';
  const riskScore = safeFiniteNumber(safeGetOwn(merchant, 'risk_score'));
  const trustScore = safeFiniteNumber(safeGetOwn(merchant, 'trust_score'));
  const risk =
    riskScore !== null
      ? riskScore
      : trustScore !== null
        ? 100 - trustScore
        : null;
  if (risk === null) return 'var(--text-muted)';
  if (risk < 20) return 'var(--green-text)';
  if (risk < 50) return 'var(--amber-text)';
  return 'var(--danger-text)';
}

// A risk score that is not known reads as no data, never as 0, the lowest risk: a store
// with no analysed review (DOS/Rate#1258) or no DOSafe score (DOS/Rate#1465).
/** "Trust N/100", or "no data yet" for a store with nothing to score (DOS/Rate#1484). */
export function trustText(
  score: number | null | undefined,
  locale = t('langCode')
): string {
  const safeScore = safeFiniteNumber(score);
  return safeScore === null
    ? t('merchantTrustNoData')
    : t('merchantTrust', [
        formatSafeNumber(safeScore, { min: 0, max: 100 }, locale),
      ]);
}

export function riskScoreText(
  score: number | null | undefined,
  locale = t('langCode')
): string {
  const safeScore = safeFiniteNumber(score);
  return safeScore === null
    ? t('reviewRiskNoData')
    : formatSafeNumber(safeScore, { min: 0, max: 100 }, locale);
}

export const MAX_PINNED_ALERTS = 50;
export const PINNED_ALERTS_STORAGE_KEY = 'pinnedAlerts';
export const EXTENSION_COMBO_MAX_ITEMS = 5;
export const EXTENSION_COMBO_MIN_ITEMS = 2;
const MAX_COMBO_SLUG_LENGTH = 120;
const MAX_COMBO_QUERY_ITEMS_LENGTH = 1000;

const UNSAFE_COMBO_SLUG_TOKENS = new Set([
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

const ALLOWED_PIN_CATEGORIES = new Set<PinnedPriceAlert['categorySlug']>(
  CANONICAL_CATEGORY_SLUGS
);

const RESERVED_PIN_SLUGS =
  /^(?:__proto__|constructor|prototype|toString|valueOf|null|undefined|nan|infinity|-infinity|true|false|0+)$/i;

function isValidPinnedProductSlug(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const cleaned = stripLoneSurrogates(raw)
    .replace(/\p{Cc}+/gu, '')
    .trim();
  if (cleaned.length < 2 || cleaned.length > 200) return false;
  if (cleaned.includes('..') || RESERVED_PIN_SLUGS.test(cleaned)) return false;
  return /^[a-z0-9][a-z0-9._-]*[a-z0-9]$/i.test(cleaned);
}

export function computeDefaultAlertTargetVnd(
  bestPriceVnd: number | null | undefined
): number | null {
  const safePrice = safeFiniteNumber(bestPriceVnd);
  if (
    safePrice === null ||
    Math.round(safePrice) < 10_000 ||
    Math.round(safePrice) > MAX_VALID_EXTENSION_VND_PRICE
  ) {
    return null;
  }
  return Math.max(
    10_000,
    Math.floor((Math.round(safePrice) * 0.95) / 10_000) * 10_000
  );
}

function isValidPinnedVndPrice(val: unknown): val is number {
  const safeVal = safeFiniteNumber(val);
  return (
    safeVal !== null &&
    Math.round(safeVal) >= 10_000 &&
    Math.round(safeVal) <= MAX_VALID_EXTENSION_VND_PRICE
  );
}

/**
 * Resolves the canonical pin-eligible product slug for a lookup result,
 * excluding non-retail entities (`organization` and `place`), unchosen Item
 * sizes, and unsafe/invalid slugs (`DOS/Rate#2174`).
 */
export function resolvePinEligibleProductSlug(
  lookup:
    | (Pick<
        ExtensionLookupData,
        'entityType' | 'categorySlug' | 'item' | 'selectedVariant'
      > & {
        masterProduct?: Pick<
          NonNullable<ExtensionLookupData['masterProduct']>,
          'slug'
        > | null;
      })
    | null
    | undefined
): string {
  if (!isPlainRecord(lookup)) return '';
  const entityCheck = Object.create(null) as Record<string, unknown>;
  setOwnProperty(entityCheck, 'entityType', safeGetOwn(lookup, 'entityType'));
  setOwnProperty(entityCheck, 'entity_type', safeGetOwn(lookup, 'entity_type'));
  setOwnProperty(
    entityCheck,
    'categorySlug',
    safeGetOwn(lookup, 'categorySlug')
  );
  if (isPinExcludedEntity(entityCheck)) return '';
  const sizeUnknown =
    Boolean(safeGetOwn(lookup, 'item')) &&
    !safeGetOwn(lookup, 'selectedVariant');
  if (sizeUnknown) return '';
  const master = safeGetOwn(lookup, 'masterProduct');
  const rawMasterSlug = safeGetOwn(master, 'slug');
  const rawSlug =
    typeof rawMasterSlug === 'string'
      ? stripLoneSurrogates(rawMasterSlug)
          .replace(/\p{Cc}+/gu, '')
          .trim()
      : '';
  if (!isValidPinnedProductSlug(rawSlug)) return '';
  return sliceCodePoints(rawSlug, 200).trim();
}

export function resolveLookupBestPriceVnd(
  lookup: ExtensionLookupData | null | undefined,
  signal?: Pick<ExtractedPageProductSignal, 'price'> | null
): number | null {
  if (isPlainRecord(lookup)) {
    const entityCheck = Object.create(null) as Record<string, unknown>;
    setOwnProperty(entityCheck, 'entityType', safeGetOwn(lookup, 'entityType'));
    setOwnProperty(
      entityCheck,
      'entity_type',
      safeGetOwn(lookup, 'entity_type')
    );
    setOwnProperty(
      entityCheck,
      'categorySlug',
      safeGetOwn(lookup, 'categorySlug')
    );
    let lookupCurrency = 'VND';
    try {
      lookupCurrency = resolveLookupPriceCurrency(lookup);
    } catch {
      lookupCurrency = 'VND';
    }
    if (isPinExcludedEntity(entityCheck) || lookupCurrency === 'PCT') {
      return null;
    }

    const rawAllOffers = safeGetOwn(lookup, 'allOffers');
    const rawTopOffers = safeGetOwn(lookup, 'topCheaperOffers');
    const collectedAll: ExtensionOfferItem[] = [];
    forEachOwnArrayItem(rawAllOffers, MAX_OFFERS_FOR_PANEL, (item) => {
      if (isPlainRecord(item)) {
        collectedAll.push(item as unknown as ExtensionOfferItem);
      }
    });
    const offersSource: ExtensionOfferItem[] =
      collectedAll.length > 0 ? collectedAll : [];
    if (offersSource.length === 0) {
      forEachOwnArrayItem(rawTopOffers, MAX_OFFERS_FOR_PANEL, (item) => {
        if (isPlainRecord(item)) {
          offersSource.push(item as unknown as ExtensionOfferItem);
        }
      });
    }
    const buyable = orderOffersForPanel(offersSource).find((o) => {
      const currency = safeGetOwn(o, 'currency');
      return (
        isOfferBuyable(o) &&
        (!currency ||
          (typeof currency === 'string' &&
            normalizeExtensionPriceCurrency(currency) === 'VND')) &&
        isValidPinnedVndPrice(safeGetOwn(o, 'price_current'))
      );
    });
    const buyablePrice = buyable
      ? safeGetOwn(buyable, 'price_current')
      : undefined;
    if (isValidPinnedVndPrice(buyablePrice)) {
      return Math.round(buyablePrice);
    }
    if (offersSource.length > 0) {
      return null;
    }
    const assessment = safeGetOwn(lookup, 'priceAssessment');
    const marketMinPrice = safeGetOwn(assessment, 'marketMinPrice');
    if (isValidPinnedVndPrice(marketMinPrice)) {
      return Math.round(marketMinPrice);
    }
    const master = safeGetOwn(lookup, 'masterProduct');
    const masterMinPrice = safeGetOwn(master, 'min_price');
    if (isValidPinnedVndPrice(masterMinPrice)) {
      return Math.round(masterMinPrice);
    }
    const observedPrice = safeGetOwn(assessment, 'observedPrice');
    if (isValidPinnedVndPrice(observedPrice)) {
      return Math.round(observedPrice);
    }
  }
  const signalPrice = safeGetOwn(signal, 'price');
  if (isValidPinnedVndPrice(signalPrice)) {
    return Math.round(signalPrice);
  }
  return null;
}

function sanitizeSinglePinnedAlert(raw: unknown): PinnedPriceAlert | null {
  if (!isPlainRecord(raw)) return null;

  const rawSlug = safeGetOwn(raw, 'slug');
  if (!isValidPinnedProductSlug(rawSlug)) return null;
  const slug = stripLoneSurrogates(rawSlug)
    .replace(/\p{Cc}+/gu, '')
    .trim();

  const rawName = safeGetOwn(raw, 'productName');
  if (typeof rawName !== 'string') return null;
  const productName = sliceCodePoints(
    stripLoneSurrogates(rawName)
      .replace(/\p{Cc}+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
    200
  );
  if (!productName) return null;

  const rawCat = safeGetOwn(raw, 'categorySlug');
  const categorySlug: PinnedPriceAlert['categorySlug'] =
    typeof rawCat === 'string' &&
    ALLOWED_PIN_CATEGORIES.has(rawCat as PinnedPriceAlert['categorySlug'])
      ? (rawCat as PinnedPriceAlert['categorySlug'])
      : 'smartphones';

  const rawTarget = safeGetOwn(raw, 'targetPriceVnd');
  if (!isValidPinnedVndPrice(rawTarget)) {
    return null;
  }
  const targetPriceVnd = Math.round(rawTarget);

  const rawBest = safeGetOwn(raw, 'bestPriceAtPinVnd');
  const bestPriceAtPinVnd = isValidPinnedVndPrice(rawBest)
    ? Math.round(rawBest)
    : targetPriceVnd;

  const rawCurrent = safeGetOwn(raw, 'currentPriceVnd');
  const currentPriceVnd = isValidPinnedVndPrice(rawCurrent)
    ? Math.round(rawCurrent)
    : undefined;

  const rawPinnedAt = safeGetOwn(raw, 'pinnedAt');
  let pinnedAt = '1970-01-01T00:00:00.000Z';
  if (typeof rawPinnedAt === 'string' && rawPinnedAt.length <= 64) {
    const ts = Date.parse(rawPinnedAt.trim());
    if (Number.isFinite(ts)) {
      pinnedAt = new Date(ts).toISOString();
    }
  }

  return {
    slug,
    productName,
    categorySlug,
    targetPriceVnd,
    bestPriceAtPinVnd,
    pinnedAt,
    ...(currentPriceVnd !== undefined ? { currentPriceVnd } : {}),
  };
}

/**
 * Prototype-safe schema validation and deduplication for `pinnedAlerts` read
 * from `chrome.storage.local`, strictly bounded to `<= 50` items.
 */
export function sanitizePinnedAlerts(raw: unknown): PinnedPriceAlert[] {
  if (!safeIsArray(raw)) return [];
  const out: PinnedPriceAlert[] = [];
  const seenSlugs = new Set<string>();

  forEachOwnArrayItem(raw, MAX_PINNED_ALERTS * 4, (item) => {
    if (out.length >= MAX_PINNED_ALERTS) return false;
    const clean = sanitizeSinglePinnedAlert(item);
    if (!clean) return;
    const lowerSlug = clean.slug.toLowerCase();
    if (seenSlugs.has(lowerSlug)) return;
    seenSlugs.add(lowerSlug);
    out.push(clean);
    if (out.length >= MAX_PINNED_ALERTS) return false;
  });
  return out;
}

export function togglePinnedAlert(
  existingRaw: unknown,
  candidateRaw: PinnedPriceAlert
): { alerts: PinnedPriceAlert[]; pinned: boolean } {
  const existing = sanitizePinnedAlerts(existingRaw);
  const candidate = sanitizeSinglePinnedAlert(candidateRaw);
  if (!candidate) {
    return { alerts: existing, pinned: false };
  }
  const lowerSlug = candidate.slug.toLowerCase();
  const alreadyPinned = existing.some(
    (a) => a.slug.toLowerCase() === lowerSlug
  );
  if (alreadyPinned) {
    return {
      alerts: existing.filter((a) => a.slug.toLowerCase() !== lowerSlug),
      pinned: false,
    };
  }
  return {
    alerts: [candidate, ...existing].slice(0, MAX_PINNED_ALERTS),
    pinned: true,
  };
}

export function removePinnedAlertBySlug(
  existingRaw: unknown,
  rawSlug: unknown
): PinnedPriceAlert[] {
  const existing = sanitizePinnedAlerts(existingRaw);
  if (typeof rawSlug !== 'string') return existing;
  const targetLower = stripLoneSurrogates(rawSlug)
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase();
  if (!targetLower) return existing;
  return existing.filter((a) => a.slug.toLowerCase() !== targetLower);
}

function resolveExtensionUrlLocalePrefix(
  rawLocale = t('langCode')
): 'vi' | 'en' {
  if (typeof rawLocale !== 'string') return 'vi';
  const primary = safeString(rawLocale, 32)
    .trim()
    .toLowerCase()
    .split(/[-_]/)[0];
  if (primary === 'en') return 'en';
  return 'vi';
}

export function buildWatchlistEmailAlertUrl(
  apiBaseUrl: string | null | undefined,
  slug: string,
  targetPriceVnd: number,
  locale = t('langCode')
): string {
  const localePrefix = resolveExtensionUrlLocalePrefix(locale);
  const cleanSlug = isValidPinnedProductSlug(slug)
    ? stripLoneSurrogates(slug)
        .replace(/\p{Cc}+/gu, '')
        .trim()
    : '';
  const cleanTarget =
    typeof targetPriceVnd === 'number' &&
    Number.isFinite(targetPriceVnd) &&
    Math.round(targetPriceVnd) >= 10_000 &&
    Math.round(targetPriceVnd) <= MAX_VALID_EXTENSION_VND_PRICE
      ? Math.round(targetPriceVnd)
      : null;
  if (!cleanSlug || cleanTarget === null) {
    return resolveSafeApiRelativeUrl(
      apiBaseUrl,
      `/${localePrefix}/watchlist`,
      '/watchlist'
    );
  }
  return resolveSafeApiRelativeUrl(
    apiBaseUrl,
    `/${localePrefix}/watchlist?add=${encodeSurrogateSafeUriComponent(cleanSlug, 200)}&target=${cleanTarget}`,
    '/watchlist'
  );
}

type ComboAlertSlugSource =
  | (Pick<PinnedPriceAlert, 'slug'> & {
      categorySlug?: PinnedPriceAlert['categorySlug'] | string | null;
      entityType?: ExtensionLookupData['entityType'] | string | null;
      entity_type?: ExtensionLookupData['entityType'] | string | null;
      currency?: string | null;
    })
  | string;

function isComboCartEligibleSlug(cleanSlug: string): boolean {
  if (!isValidPinnedProductSlug(cleanSlug)) return false;
  if (cleanSlug.length > MAX_COMBO_SLUG_LENGTH) return false;
  const lower = cleanSlug.toLowerCase();
  if (
    Object.prototype.hasOwnProperty.call(Object.prototype, cleanSlug) ||
    Object.prototype.hasOwnProperty.call(Object.prototype, lower) ||
    UNSAFE_COMBO_SLUG_TOKENS.has(lower)
  ) {
    return false;
  }
  return true;
}

function filterPlainRecords<T>(rawList: unknown): T[] {
  const out: T[] = [];
  forEachOwnArrayItem(rawList, MAX_FEED_ITEMS, (item) => {
    if (isPlainRecord(item)) {
      out.push(item as unknown as T);
    }
  });
  return out;
}

export interface DealRadarFeedItem {
  id: string;
  verdict: string;
  verdictBadgeVi: string;
  productSlug: string;
  productName: string;
  categorySlug: string;
  productHref: string;
  platform: string;
  merchantName: string;
  offerUrl: string;
  currency?: string;
  priceCurrent: number;
  priceOriginal: number | null;
  savingsVsMedianVnd: number;
  savingsVsMedianPct: number;
  fakeMarkupPct: number;
  explanationVi: string;
}

export interface PriceSpreadFeedItem {
  id: string;
  productSlug: string;
  productName: string;
  categorySlug?: string;
  productHref: string;
  currency?: string;
  minPrice: number;
  maxPrice: number;
  spreadVnd: number;
  spreadPct: number;
  cheapestPlatform: string;
  cheapestOfferUrl: string;
  priciestPlatform: string;
}

export interface MerchantTrustFeedItem {
  id: string;
  platform: string;
  name: string;
  slug: string | null;
  is_official: boolean;
  is_verified?: boolean | null;
  verified?: boolean | null;
  logo_url?: string | null;
  /** Null when no verified DOSafe threat_intel provenance exists (DOS/Rate#1465, #4817). */
  dosafe_risk_score: number | null;
  /** Rate's own pricing-anomaly risk score (0-100), separate from DOSafe (#4817). */
  pricing_risk_score?: number | null;
  /** Null when the store has no analysed review (DOS/Rate#1258). */
  review_risk_score: number | null;
  /** Null for a store with neither a DOSafe score nor analysed reviews (DOS/Rate#1484). */
  risk_score: number | null;
  trust_score: number | null;
  product_count: number;
}

/**
 * Validates and extracts Deal Radar feed arrays from `GET /api/v1/rate/deals`
 * JSON payloads without reading inherited prototype properties.
 */
export function parseDealRadarFeedPayload(raw: unknown): {
  genuineDeals: DealRadarFeedItem[];
  fakeSaleTraps: DealRadarFeedItem[];
  priceSpreadLeaders: PriceSpreadFeedItem[];
} | null {
  if (!isPlainRecord(raw) || safeGetOwn(raw, 'ok') === false) return null;
  const data = safeGetOwn(raw, 'data');
  if (!isPlainRecord(data)) return null;

  const genuineDeals = filterPlainRecords<DealRadarFeedItem>(
    safeGetOwn(data, 'genuineDeals')
  );
  const fakeSaleTraps = filterPlainRecords<DealRadarFeedItem>(
    safeGetOwn(data, 'fakeSaleTraps')
  );
  const priceSpreadLeaders = filterPlainRecords<PriceSpreadFeedItem>(
    safeGetOwn(data, 'priceSpreadLeaders')
  );

  if (
    genuineDeals.length === 0 &&
    fakeSaleTraps.length === 0 &&
    priceSpreadLeaders.length === 0
  ) {
    return null;
  }

  return { genuineDeals, fakeSaleTraps, priceSpreadLeaders };
}

/**
 * Validates and extracts merchant trust feed items from
 * `GET /api/v1/rate/merchants` JSON payloads.
 */
export function parseMerchantTrustFeedPayload(
  raw: unknown
): MerchantTrustFeedItem[] {
  if (!isPlainRecord(raw) || safeGetOwn(raw, 'ok') === false) return [];
  const data = safeGetOwn(raw, 'data');
  return filterPlainRecords<MerchantTrustFeedItem>(data);
}

function safeBoundedMerchantScore(raw: unknown): number | null {
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    Object.is(raw, -0) ||
    raw < 0 ||
    raw > 100
  ) {
    return null;
  }
  return raw;
}

function readFiniteTrustScore(raw: unknown): number {
  const safe = safeBoundedMerchantScore(raw);
  return safe !== null ? safe : -1;
}

function readFiniteProductCount(raw: unknown): number {
  const c = safeNonNegativeCount(raw);
  return c !== null && c > 0 ? c : 0;
}

/**
 * Returns a sorted shallow copy of merchant trust items: matching platform
 * first, then finite `trust_score` descending (unknown last), then finite
 * `product_count` descending.
 */
export function sortMerchantTrustFeed(
  merchants: readonly MerchantTrustFeedItem[],
  platform?: string | null
): MerchantTrustFeedItem[] {
  const normalizedPlatform = safeString(platform, 64).trim().toLowerCase();
  const safeMerchants = filterPlainRecords<MerchantTrustFeedItem>(merchants);
  return safeMerchants.sort((a, b) => {
    if (normalizedPlatform) {
      const aPlatform = safeString(safeGetOwn(a, 'platform'), 64)
        .trim()
        .toLowerCase();
      const bPlatform = safeString(safeGetOwn(b, 'platform'), 64)
        .trim()
        .toLowerCase();
      const aMatch = aPlatform === normalizedPlatform ? 1 : 0;
      const bMatch = bPlatform === normalizedPlatform ? 1 : 0;
      if (aMatch !== bMatch) return bMatch - aMatch;
    }
    const trustDiff =
      readFiniteTrustScore(safeGetOwn(b, 'trust_score')) -
      readFiniteTrustScore(safeGetOwn(a, 'trust_score'));
    if (trustDiff !== 0) return trustDiff;
    return (
      readFiniteProductCount(safeGetOwn(b, 'product_count')) -
      readFiniteProductCount(safeGetOwn(a, 'product_count'))
    );
  });
}

export interface RenderMerchantTrustDirectoryOptions {
  apiBaseUrl?: string | null;
  platform?: string | null;
  locale?: string;
  limit?: number;
}

function safeMerchantProductCount(raw: unknown): number | null {
  if (
    typeof raw !== 'number' ||
    !Number.isSafeInteger(raw) ||
    Object.is(raw, -0) ||
    raw < 0
  ) {
    return null;
  }
  return raw;
}

function cleanMerchantUrlSegment(raw: unknown, maxCodePoints: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = stripLoneSurrogates(raw)
    .replace(/\p{Cc}+/gu, '')
    .trim();
  if (!cleaned) return '';
  const safeLimit =
    Number.isSafeInteger(maxCodePoints) && maxCodePoints > 0
      ? maxCodePoints
      : MAX_PANEL_SHORT_TEXT_LENGTH;
  const truncated = sliceCodePoints(cleaned, safeLimit).trim();
  if (
    !truncated ||
    UNSAFE_OBJECT_KEYS.has(truncated.toLowerCase()) ||
    truncated === '.' ||
    truncated === '..' ||
    truncated.includes('..') ||
    /[\\/]/.test(truncated)
  ) {
    return '';
  }
  return truncated;
}

/**
 * Pure, XSS-safe HTML builder for the Merchant Trust Directory card in the
 * sidepanel, rendering 24x24 merchant avatars (with CSP-safe monogram
 * fallbacks) and official/verified badges (DOS/Rate#3847).
 */
export function renderMerchantTrustDirectoryCardHtml(
  merchants: readonly MerchantTrustFeedItem[],
  options?: RenderMerchantTrustDirectoryOptions | null
): string {
  const safeOptions = isPlainRecord(options) ? options : null;
  const rawApiBaseUrl = safeGetOwn(safeOptions, 'apiBaseUrl');
  const apiBaseUrl = typeof rawApiBaseUrl === 'string' ? rawApiBaseUrl : null;
  const rawPlatform = safeGetOwn(safeOptions, 'platform');
  const platform = typeof rawPlatform === 'string' ? rawPlatform : null;
  const rawLocale = safeGetOwn(safeOptions, 'locale');
  const cleanedLocale =
    typeof rawLocale === 'string' ? safeString(rawLocale, 32).trim() : '';
  const uiLocale = cleanedLocale || t('langCode');
  const rawLimit = safeGetOwn(safeOptions, 'limit');
  const limit =
    typeof rawLimit === 'number' &&
    Number.isSafeInteger(rawLimit) &&
    !Object.is(rawLimit, -0) &&
    rawLimit >= 1
      ? Math.min(rawLimit, MAX_FEED_ITEMS)
      : 5;

  const sorted = sortMerchantTrustFeed(merchants, platform);
  if (sorted.length === 0) return '';
  ensureDocumentLogoErrorFallback();

  return `
      <div class="card" data-merchant-trust-directory="true">
        <div class="card-title"><span aria-hidden="true">🛡️ </span>${escapeHtml(t('merchantDirTitle', [formatSafeNumber(sorted.length, { min: 0 }, uiLocale)]))}</div>
        ${sorted
          .slice(0, limit)
          .map((rawM) => {
            const merchantSegment =
              cleanMerchantUrlSegment(safeGetOwn(rawM, 'slug'), 200) ||
              cleanMerchantUrlSegment(safeGetOwn(rawM, 'id'), 200);
            const detailHref = resolveSafeApiRelativeUrl(
              apiBaseUrl,
              merchantSegment
                ? `/merchants/${encodeSurrogateSafeUriComponent(merchantSegment)}`
                : '/merchants',
              '/merchants'
            );
            const m = Object.create(null) as {
              trust_score: number | null;
              risk_score: number | null;
              dosafe_risk_score: number | null;
              pricing_risk_score: number | null;
              review_risk_score: number | null;
            };
            setOwnProperty(
              m,
              'trust_score',
              safeBoundedMerchantScore(safeGetOwn(rawM, 'trust_score'))
            );
            setOwnProperty(
              m,
              'risk_score',
              safeBoundedMerchantScore(safeGetOwn(rawM, 'risk_score'))
            );
            setOwnProperty(
              m,
              'dosafe_risk_score',
              safeBoundedMerchantScore(safeGetOwn(rawM, 'dosafe_risk_score'))
            );
            const rawPricingObj = safeGetOwn(rawM, 'pricing_risk');
            const pricingFromObj = isPlainRecord(rawPricingObj)
              ? safeBoundedMerchantScore(safeGetOwn(rawPricingObj, 'score'))
              : null;
            setOwnProperty(
              m,
              'pricing_risk_score',
              safeBoundedMerchantScore(
                safeGetOwn(rawM, 'pricing_risk_score')
              ) ?? pricingFromObj
            );
            setOwnProperty(
              m,
              'review_risk_score',
              safeBoundedMerchantScore(safeGetOwn(rawM, 'review_risk_score'))
            );
            const trustColor =
              m.trust_score === null ? 'var(--text-muted)' : merchantTrustColor(m);
            const merchantName = safeString(
              safeGetOwn(rawM, 'name'),
              MAX_PANEL_SHORT_TEXT_LENGTH
            );
            const rawPlatformField = safeGetOwn(rawM, 'platform');
            const platformRaw =
              typeof rawPlatformField === 'string'
                ? safeString(rawPlatformField, 64).trim()
                : '';
            const platformText = platformRaw.toUpperCase();
            const isOfficial = safeGetOwn(rawM, 'is_official') === true;
            const isVerified =
              safeGetOwn(rawM, 'is_verified') === true ||
              safeGetOwn(rawM, 'verified') === true;
            const badgeHtml = isOfficial
              ? officialBadgeHtml()
              : isVerified
                ? verifiedStoreBadgeHtml()
                : '';
            const avatarHtml = renderMerchantAvatarHtml(rawM, platformRaw);
            const productCount = safeMerchantProductCount(
              safeGetOwn(rawM, 'product_count')
            );
            const metaParts: string[] = [];
            if (platformText) metaParts.push(platformText);
            metaParts.push(
              t('merchantProductCount', [
                formatSafeNumber(productCount, { min: 0 }, uiLocale),
              ])
            );
            if (m.dosafe_risk_score !== null) {
              metaParts.push(
                t('merchantScamRisk', [
                  riskScoreText(m.dosafe_risk_score, uiLocale),
                ])
              );
            }
            if (m.pricing_risk_score !== null) {
              metaParts.push(
                t('merchantPricingRisk', [
                  riskScoreText(m.pricing_risk_score, uiLocale),
                ])
              );
            }
            if (m.review_risk_score !== null) {
              metaParts.push(
                t('merchantReviewRisk', [
                  riskScoreText(m.review_risk_score, uiLocale),
                ])
              );
            }
            return `
              <div class="offer-item" data-merchant-directory-item="true">
                ${avatarHtml}
                <div class="offer-main">
                  <div class="offer-shop" style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;">
                    <a href="${detailHref}" target="_blank" rel="noopener noreferrer" style="color:var(--text-main);text-decoration:none;">
                      ${contentTextHtml(merchantName)}
                    </a>
                    ${badgeHtml}
                  </div>
                  <div class="offer-meta">
                    ${escapeHtml(metaParts.join(' · '))}
                  </div>
                </div>
                <a href="${detailHref}" target="_blank" rel="noopener noreferrer" class="offer-price" style="text-decoration:none;color:${trustColor};">
                  ${escapeHtml(trustText(m.trust_score, uiLocale))}
                </a>
              </div>
            `;
          })
          .join('')}
      </div>
    `;
}

function collectComboEligibleSlugs(
  alerts: unknown,
  options: { maxCount: number; maxJoinedLength: number }
): string[] {
  if (!safeIsArray(alerts)) return [];
  const out: string[] = [];
  const seenLower = new Set<string>();
  let joinedLength = 0;

  forEachOwnArrayItem(alerts, MAX_PINNED_ALERTS * 4, (item) => {
    if (out.length >= options.maxCount) return false;
    let rawSlug: unknown;
    if (typeof item === 'string') {
      rawSlug = item;
    } else if (isPlainRecord(item)) {
      rawSlug = safeGetOwn(item, 'slug');
      const rawCategorySlug = safeGetOwn(item, 'categorySlug');
      const rawEntityType = safeGetOwn(item, 'entityType');
      const rawEntityTypeSnake = safeGetOwn(item, 'entity_type');
      const rawCurrency = safeGetOwn(item, 'currency');
      if (
        isPinExcludedEntity({
          entityType: typeof rawEntityType === 'string' ? rawEntityType : null,
          entity_type:
            typeof rawEntityTypeSnake === 'string' ? rawEntityTypeSnake : null,
          categorySlug:
            typeof rawCategorySlug === 'string' ? rawCategorySlug : null,
        })
      ) {
        return;
      }
      if (
        (typeof rawCurrency === 'string' &&
          normalizeExtensionPriceCurrency(rawCurrency) === 'PCT') ||
        (typeof rawCategorySlug === 'string' &&
          rawCategorySlug.trim().toLowerCase() === 'bank-savings')
      ) {
        return;
      }
    }
    if (typeof rawSlug !== 'string') return;
    const cleanSlug = stripLoneSurrogates(rawSlug)
      .replace(/\p{Cc}+/gu, '')
      .trim();
    if (!isComboCartEligibleSlug(cleanSlug)) return;
    const lower = cleanSlug.toLowerCase();
    if (seenLower.has(lower)) return;
    const nextJoinedLength =
      out.length === 0 ? cleanSlug.length : joinedLength + 1 + cleanSlug.length;
    if (nextJoinedLength > options.maxJoinedLength) return;
    seenLower.add(lower);
    out.push(cleanSlug);
    joinedLength = nextJoinedLength;
    if (out.length >= options.maxCount) return false;
  });
  return out;
}

/**
 * Extracts up to `EXTENSION_COMBO_MAX_ITEMS` (5) valid, case-insensitively
 * deduplicated product slugs compatible with the web Combo Cart Optimizer
 * contract (`<= 120` chars per slug, `<= 1000` chars joined).
 */
export function extractValidPinnedComboSlugs(alerts: unknown): string[] {
  return collectComboEligibleSlugs(alerts, {
    maxCount: EXTENSION_COMBO_MAX_ITEMS,
    maxJoinedLength: MAX_COMBO_QUERY_ITEMS_LENGTH,
  });
}

/**
 * Builds the 1-click Combo Cart Optimizer URL (`/{locale}/watchlist?items=...`)
 * when at least `EXTENSION_COMBO_MIN_ITEMS` (2) valid unique pinned slugs exist,
 * capped at `EXTENSION_COMBO_MAX_ITEMS` (5) items.
 */
export function buildWatchlistComboCartUrl(
  apiBaseUrl: string | null | undefined,
  alerts: readonly ComboAlertSlugSource[] | unknown,
  locale = t('langCode')
): string | null {
  const slugs = extractValidPinnedComboSlugs(alerts);
  if (slugs.length < EXTENSION_COMBO_MIN_ITEMS) {
    return null;
  }
  const localePrefix = resolveExtensionUrlLocalePrefix(locale);
  const encodedItems = slugs
    .map((slug) => encodeSurrogateSafeUriComponent(slug, MAX_COMBO_SLUG_LENGTH))
    .join(',');
  return resolveSafeApiRelativeUrl(
    apiBaseUrl,
    `/${localePrefix}/watchlist?items=${encodedItems}`,
    `/${localePrefix}/watchlist`
  );
}

export function resolvePinnedAlertLivePriceVnd(
  alert: Pick<
    PinnedPriceAlert,
    'slug' | 'bestPriceAtPinVnd' | 'currentPriceVnd'
  >,
  livePriceBySlug?: ReadonlyMap<string, number | null>
): number {
  const rawSlug = safeGetOwn(alert, 'slug');
  const rawBest = safeGetOwn(alert, 'bestPriceAtPinVnd');
  const rawCurrent = safeGetOwn(alert, 'currentPriceVnd');
  const fallbackBest = isValidPinnedVndPrice(rawBest)
    ? Math.round(rawBest)
    : 10_000;
  const lowerSlug =
    typeof rawSlug === 'string'
      ? stripLoneSurrogates(rawSlug)
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .toLowerCase()
      : '';
  if (lowerSlug) {
    const liveEntry = readSafeMapPrice(livePriceBySlug, lowerSlug);
    if (liveEntry.has) {
      return isValidPinnedVndPrice(liveEntry.value)
        ? Math.round(liveEntry.value)
        : fallbackBest;
    }
  }
  if (isValidPinnedVndPrice(rawCurrent)) {
    return Math.round(rawCurrent);
  }
  return fallbackBest;
}

/**
 * Returns a new sanitized array of pinned alerts with `currentPriceVnd` updated
 * from `livePriceBySlug` without mutating input objects. A `null` map value
 * clears stale `currentPriceVnd` when offers become unavailable; absent slugs
 * keep their existing state.
 */
export function applyLivePricesToPinnedAlerts(
  existingRaw: unknown,
  livePriceBySlug: ReadonlyMap<string, number | null>
): { alerts: PinnedPriceAlert[]; changed: boolean } {
  const existing = sanitizePinnedAlerts(existingRaw);
  let mapSize = 0;
  try {
    mapSize =
      livePriceBySlug && typeof livePriceBySlug.size === 'number'
        ? livePriceBySlug.size
        : 0;
  } catch {
    mapSize = 0;
  }
  if (existing.length === 0 || mapSize === 0) {
    return { alerts: existing, changed: false };
  }
  let changed = false;
  const nextAlerts = existing.map((alert) => {
    const key = alert.slug.toLowerCase();
    const liveEntry = readSafeMapPrice(livePriceBySlug, key);
    if (!liveEntry.has) {
      return alert;
    }
    const nextCurrent = isValidPinnedVndPrice(liveEntry.value)
      ? Math.round(liveEntry.value)
      : undefined;
    if (alert.currentPriceVnd === nextCurrent) {
      return alert;
    }
    changed = true;
    if (nextCurrent === undefined) {
      return {
        slug: alert.slug,
        productName: alert.productName,
        categorySlug: alert.categorySlug,
        targetPriceVnd: alert.targetPriceVnd,
        bestPriceAtPinVnd: alert.bestPriceAtPinVnd,
        pinnedAt: alert.pinnedAt,
      };
    }
    return {
      ...alert,
      currentPriceVnd: nextCurrent,
    };
  });
  return { alerts: changed ? nextAlerts : existing, changed };
}

/**
 * Extracts live VND lowest prices keyed by lowercase product slug from
 * `GET /api/v1/rate/watchlist?slugs=...` JSON responses.
 */
export function extractLivePricesFromWatchlistResponse(
  json: unknown
): Map<string, number | null> {
  const out = new Map<string, number | null>();
  if (!isPlainRecord(json)) return out;
  if (safeGetOwn(json, 'ok') === false) return out;
  const rawItems = safeGetOwn(json, 'items');
  if (!isPlainRecord(rawItems)) {
    return out;
  }
  let itemKeys: string[];
  try {
    itemKeys = Object.keys(rawItems);
  } catch {
    return out;
  }
  let processed = 0;
  for (
    let i = 0;
    i < itemKeys.length && processed < MAX_WATCHLIST_ITEMS;
    i += 1
  ) {
    const rawSlug = itemKeys[i]!;
    if (!isValidPinnedProductSlug(rawSlug)) continue;
    const rawEntry = safeGetOwn(rawItems, rawSlug);
    if (!isPlainRecord(rawEntry)) {
      continue;
    }
    processed += 1;
    const bestOffer = safeGetOwn(rawEntry, 'best_offer');
    const currentMin = safeGetOwn(rawEntry, 'current_min_price');
    let resolved: number | null = null;
    if (isPlainRecord(bestOffer)) {
      const offerPrice = safeGetOwn(bestOffer, 'price');
      const offerCurrency = safeGetOwn(bestOffer, 'currency');
      if (
        (typeof offerCurrency !== 'string' ||
          normalizeExtensionPriceCurrency(offerCurrency) === 'VND') &&
        isValidPinnedVndPrice(offerPrice)
      ) {
        resolved = Math.round(offerPrice);
      }
    } else if (bestOffer === undefined && isValidPinnedVndPrice(currentMin)) {
      resolved = Math.round(currentMin);
    }
    out.set(
      stripLoneSurrogates(rawSlug)
        .replace(/\p{Cc}+/gu, '')
        .trim()
        .toLowerCase(),
      resolved
    );
  }
  return out;
}

export function renderPinAlertButtonHtml(options: {
  pinnedAlert: PinnedPriceAlert | null;
  defaultTargetVnd: number | null;
  entityType?: ExtensionLookupData['entityType'] | null;
  categorySlug?: ExtensionLookupData['categorySlug'] | string | null;
  locale?: string;
}): string {
  if (!isPlainRecord(options)) return '';
  const rawPinnedAlert = safeGetOwn(options, 'pinnedAlert');
  const existing = isPlainRecord(rawPinnedAlert)
    ? (rawPinnedAlert as unknown as PinnedPriceAlert)
    : null;
  const rawEntityType = safeGetOwn(options, 'entityType');
  const rawCategorySlug =
    safeGetOwn(options, 'categorySlug') ?? safeGetOwn(existing, 'categorySlug');
  if (
    isPinExcludedEntity({
      entityType: typeof rawEntityType === 'string' ? rawEntityType : null,
      categorySlug:
        typeof rawCategorySlug === 'string' ? rawCategorySlug : null,
    })
  ) {
    return '';
  }
  const rawLocale = safeGetOwn(options, 'locale');
  const locale =
    typeof rawLocale === 'string' ? safeString(rawLocale, 32) : t('langCode');
  const existingTarget = safePositivePrice(
    safeGetOwn(existing, 'targetPriceVnd')
  );
  const defaultTarget = safePositivePrice(
    safeGetOwn(options, 'defaultTargetVnd')
  );
  const displayTarget = existingTarget ?? defaultTarget;
  if (displayTarget === null) return '';

  const formattedTarget = formatSafeExtensionVnd(
    displayTarget,
    t('notAvailable'),
    locale
  );
  const isPinned = existing !== null;
  const label = isPinned
    ? t('unpinAlertBtn', [formattedTarget])
    : t('pinAlertBtn', [formattedTarget]);

  return `
      <div class="btn-row" style="margin-top: 8px;">
        <button
          type="button"
          class="btn-pin-alert${isPinned ? ' active' : ''}"
          data-pin-alert-toggle="true"
          aria-pressed="${isPinned ? 'true' : 'false'}"
        ><span aria-hidden="true">📌 </span>${escapeHtml(label)}</button>
      </div>
    `;
}

export function renderPinnedAlertsCardHtml(
  alerts: readonly PinnedPriceAlert[],
  options: {
    apiBaseUrl: string;
    livePriceBySlug?: ReadonlyMap<string, number | null>;
    locale?: string;
  }
): string {
  const safeAlerts = sanitizePinnedAlerts(alerts);
  if (safeAlerts.length === 0) return '';
  const rawApiBaseUrl = safeGetOwn(options, 'apiBaseUrl');
  const apiBaseUrl = typeof rawApiBaseUrl === 'string' ? rawApiBaseUrl : '';
  const rawLivePriceBySlug = safeGetOwn(options, 'livePriceBySlug') as
    ReadonlyMap<string, number | null> | undefined;
  const rawLocale = safeGetOwn(options, 'locale');
  const locale =
    typeof rawLocale === 'string' ? safeString(rawLocale, 32) : t('langCode');

  const rows = safeAlerts
    .map((alert) => {
      const livePrice = resolvePinnedAlertLivePriceVnd(
        alert,
        rawLivePriceBySlug
      );
      const hitTarget = livePrice <= alert.targetPriceVnd;
      const productHref = resolveSafeApiRelativeUrl(
        apiBaseUrl,
        `/${alert.categorySlug}/${encodeSurrogateSafeUriComponent(alert.slug, 200)}`,
        `/${alert.categorySlug}`
      );
      const emailAlertHref = buildWatchlistEmailAlertUrl(
        apiBaseUrl,
        alert.slug,
        alert.targetPriceVnd,
        locale
      );
      const targetVsLive = t('pinnedAlertTargetVsLive', [
        formatSafeExtensionVnd(alert.targetPriceVnd, t('notAvailable'), locale),
        formatSafeExtensionVnd(livePrice, t('notAvailable'), locale),
      ]);

      return `
        <div class="pinned-alert-row">
          <div style="min-width:0;flex:1;">
            <div class="offer-shop">
              <a href="${productHref}" target="_blank" rel="noopener noreferrer" style="color:var(--text-main);text-decoration:none;">
                ${contentTextHtml(alert.productName)}
              </a>
            </div>
            <div class="offer-meta" style="color:${hitTarget ? 'var(--green-text)' : 'var(--text-muted)'};">
              ${escapeHtml(targetVsLive)}
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;">
              <a
                href="${emailAlertHref}"
                target="_blank"
                rel="noopener noreferrer"
                class="pin-email-link"
              ><span aria-hidden="true">✉️ </span>${escapeHtml(t('pinnedAlertEmailCta'))}</a>
              <button
                type="button"
                class="pin-remove-btn"
                data-unpin-slug="${escapeHtml(alert.slug)}"
              >${escapeHtml(t('pinnedAlertUnpinShort'))}</button>
            </div>
          </div>
        </div>
      `;
    })
    .join('');

  const allEligibleSlugs = collectComboEligibleSlugs(safeAlerts, {
    maxCount: MAX_PINNED_ALERTS,
    maxJoinedLength: Number.POSITIVE_INFINITY,
  });
  const selectedComboSlugs = extractValidPinnedComboSlugs(safeAlerts);
  const comboCartUrl = buildWatchlistComboCartUrl(
    apiBaseUrl,
    selectedComboSlugs,
    locale
  );
  const comboCtaHtml = comboCartUrl
    ? (() => {
        const isCapped = allEligibleSlugs.length > selectedComboSlugs.length;
        const countStr = formatSafeNumber(
          selectedComboSlugs.length,
          { min: EXTENSION_COMBO_MIN_ITEMS, max: EXTENSION_COMBO_MAX_ITEMS },
          locale
        );
        const label = isCapped
          ? t('pinnedAlertsComboCtaCapped', [countStr])
          : t('pinnedAlertsComboCta', [countStr]);
        return `
        <div class="btn-row" style="margin-top: 10px;">
          <a
            href="${comboCartUrl}"
            target="_blank"
            rel="noopener noreferrer"
            class="btn-primary"
            data-combo-cart-bridge="true"
          ><span aria-hidden="true">🛒 </span>${escapeHtml(label)}</a>
        </div>`;
      })()
    : '';

  return `
      <div class="card">
        <div class="card-title"><span aria-hidden="true">📌 </span>${escapeHtml(t('pinnedAlertsTitle', [formatSafeNumber(safeAlerts.length, { min: 1, max: MAX_PINNED_ALERTS }, locale)]))}</div>
        ${rows}
        ${comboCtaHtml}
      </div>
    `;
}
