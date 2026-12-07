/**
 * Pure HTML builders for the side panel: no DOM and no chrome APIs, so the
 * test suite can render them. Every interpolated value goes through
 * escapeHtml or a formatSafe* helper.
 */
import {
  classifySellerChannel,
  detectProductOrigin,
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
  resolveExtensionMasterRating,
  resolveLookupPriceCurrency,
  resolveSafeApiRelativeUrl,
} from '../security-guards.js';
import { contentTextHtml, escapeHtml, t, type MessageKey } from '../i18n.js';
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

function sanitizeStrictHttpHref(raw: unknown): string {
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
    return escapeHtml(parsed.toString());
  } catch {
    return 'https://rate.vn';
  }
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
    return `<div style="font-size: 13px; color: #9ca3af; padding: 8px 0;">${escapeHtml(t('historyAccumulating'))}</div>`;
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
    <svg aria-hidden="true" focusable="false" viewBox="0 0 ${width} ${height}" width="100%" height="${height}" style="background: #101318; border-radius: 8px; border: 1px solid #2a2f3a; margin-top: 8px;">
      <polyline
        fill="none"
        stroke="#d83030"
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
  'id' | 'price_current' | 'availability' | 'implausiblyLow'
>;

function isOfferSoldOut(offer: PanelOffer): boolean {
  const availability = safeGetOwn(offer, 'availability');
  return availability === 'out_of_stock' || availability === 'discontinued';
}

/** Whether the row is a price someone can buy at now (DOS/Rate#1297). */
function isOfferBuyable(offer: PanelOffer): boolean {
  return !isOfferSoldOut(offer) && safeGetOwn(offer, 'implausiblyLow') !== true;
}

function hasValidPrice(offer: PanelOffer): boolean {
  return safePositivePrice(safeGetOwn(offer, 'price_current')) !== null;
}

/**
 * In-stock, plausible offers first, then bait prices, then sold-out and
 * discontinued rows; each group by price, ties in server order
 * (DOS/Rate#1297).
 */
export function orderOffersForPanel<T extends PanelOffer>(offers: T[]): T[] {
  const group = (o: T) =>
    isOfferSoldOut(o) ? 2 : safeGetOwn(o, 'implausiblyLow') === true ? 1 : 0;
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

export function officialBadgeHtml(): string {
  return `<span style="color:#34d399;font-size: 13px;">${escapeHtml(t('officialStore'))}</span>`;
}

/**
 * Seller channel pill from Open-Core rules, deduplicating against
 * `officialBadgeHtml()` so official merchants never render redundant pills.
 */
export function renderOfferChannelBadgeHtml(
  off: Pick<ExtensionOfferItem, 'platform' | 'title' | 'merchant'>
): string {
  if (!isPlainRecord(off)) return '';
  const safeTitle = safeString(safeGetOwn(off, 'title'), MAX_PANEL_TEXT_LENGTH);
  const rawPlatform = safeGetOwn(off, 'platform');
  const safePlatform =
    typeof rawPlatform === 'string' ? safeString(rawPlatform, 64) : undefined;
  const rawMerchant = safeGetOwn(off, 'merchant');
  const isOfficial = safeGetOwn(rawMerchant, 'is_official') === true;
  const merchantName = safeString(
    safeGetOwn(rawMerchant, 'name'),
    MAX_PANEL_SHORT_TEXT_LENGTH
  );
  const origin = detectProductOrigin(safeTitle);
  const channel = classifySellerChannel({
    platform: safePlatform,
    isOfficial,
    merchantName,
    title: safeTitle,
  });
  if (channel === 'authorized_vat') {
    return `<span class="offer-mark offer-mark-best">${escapeHtml(t('offerChannelAuthorizedVat'))}</span>`;
  }
  if (channel === 'official_mall') {
    return `<span class="offer-mark offer-mark-best">${escapeHtml(t('offerChannelOfficialMall'))}</span>`;
  }
  if (isOfficial && origin !== 'imported') {
    return officialBadgeHtml();
  }
  return '';
}

/**
 * Distribution origin pill (`VN/A` vs parallel import), returning empty string
 * when origin is unknown so unverified labels are never fabricated.
 */
export function renderOfferOriginBadgeHtml(
  off: Pick<ExtensionOfferItem, 'title'>
): string {
  if (!isPlainRecord(off)) return '';
  const origin = detectProductOrigin(
    safeString(safeGetOwn(off, 'title'), MAX_PANEL_TEXT_LENGTH)
  );
  if (origin === 'official_vna') {
    return `<span class="offer-mark offer-mark-info">${escapeHtml(t('offerOriginOfficialVna'))}</span>`;
  }
  if (origin === 'imported') {
    return `<span class="offer-mark offer-mark-warn">${escapeHtml(t('offerOriginImported'))}</span>`;
  }
  return '';
}

function renderOfferRowHtml(
  rawOff: ExtensionOfferItem,
  cheapest: boolean,
  locale: string,
  fallbackCurrency?: string | null
): string {
  if (!isPlainRecord(rawOff)) return '';
  const marks = offerMarkItems(rawOff);
  const muted = !isOfferBuyable(rawOff);
  const star = ratingStarText(safeGetOwn(rawOff, 'rating_star'), locale);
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
  const off = Object.create(null) as { merchant: typeof cleanMerchant };
  setOwnProperty(off, 'merchant', cleanMerchant);
  const isHighTrust = merchantTrustColor(off.merchant) === '#34d399';
  const platformText = safeString(
    safeGetOwn(rawOff, 'platform'),
    64
  ).toUpperCase();
  const meta = [
    escapeHtml(platformText),
    star,
    // The combined score, as the product page labels it (DOS/Rate#1280).
    // No score at all: "no data yet", never 0/100 (DOS/Rate#1484).
    escapeHtml(
      off.merchant.risk_score == null
        ? t('offerCombinedRiskNoData')
        : t('offerCombinedRisk', [
            formatSafeNumber(
              off.merchant.risk_score,
              { min: 0, max: 100 },
              locale
            ),
          ])
    ),
    ...(isHighTrust
      ? [
          `<span class="offer-trust-high">${escapeHtml(t('offerHighTrust'))}</span>`,
        ]
      : []),
  ].filter(Boolean);
  const channelBadgeHtml = renderOfferChannelBadgeHtml(rawOff);
  const originBadgeHtml = renderOfferOriginBadgeHtml(rawOff);
  const marksHtml = [
    ...(cheapest
      ? [
          `<span class="offer-mark offer-mark-best">${escapeHtml(t('offerCheapest'))}</span>`,
        ]
      : []),
    ...marks.map(
      (m) =>
        `<span class="offer-mark ${m.warn ? 'offer-mark-warn' : 'offer-mark-muted'}">${escapeHtml(m.text)}</span>`
    ),
  ].join(' ');
  const shopBadgesHtml = [channelBadgeHtml, originBadgeHtml, marksHtml]
    .filter(Boolean)
    .join(' ');
  const priceTitle = isOfferSoldOut(rawOff)
    ? ` title="${escapeHtml(t('offerLastSeenPrice'))}"`
    : '';
  const offerUrl = safeGetOwn(rawOff, 'url');
  const offerPrice = safePositivePrice(safeGetOwn(rawOff, 'price_current'));
  const rawOfferCurrency = safeGetOwn(rawOff, 'currency');
  const offerCurrency =
    typeof rawOfferCurrency === 'string'
      ? safeString(rawOfferCurrency, 16)
      : fallbackCurrency;
  return `
            <div class="offer-item${muted ? ' offer-item-muted' : ''}">
              <div class="offer-main">
                <div class="offer-shop">
                  ${contentTextHtml(off.merchant.name)}
                  ${shopBadgesHtml}
                </div>
                <div class="offer-meta">
                  ${meta.join(' - ')}
                </div>
              </div>
              <a href="${sanitizeStrictHttpHref(offerUrl)}" target="_blank" rel="noopener noreferrer" class="offer-price${muted ? ' offer-price-muted' : ''}"${priceTitle} style="text-decoration:none;">
                ${formatSafeExtensionPrice(offerPrice, { currency: offerCurrency, fallbackText: t('notAvailable'), locale })}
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
  const cheapestId = cheapestBuyableOfferId(ordered);
  return `
      <div class="card">
        <div class="card-title">${escapeHtml(t('offersCardTitle', [formatSafeNumber(ordered.length, { min: 0 }, locale)]))}</div>
        ${ordered
          .slice(0, 5)
          .map((off) => {
            const offId = safeGetOwn(off, 'id');
            return renderOfferRowHtml(
              off,
              cheapestId !== null &&
                typeof offId === 'string' &&
                offId === cheapestId,
              locale,
              fallbackCurrency
            );
          })
          .join('')}
      </div>
    `;
}

/**
 * The review card. With nothing analysed it says so instead of "100% genuine
 * of 0 reviews", and an unknown rating shows no star (DOS/Rate#1301).
 */
export function renderReviewCardHtml(
  reviews: ExtensionLookupData['reviewSummary'],
  master: Pick<
    NonNullable<ExtensionLookupData['masterProduct']>,
    | 'rating_score_5'
    | 'rating_score'
    | 'user_rating_weighted'
    | 'average_rating'
  > | null,
  locale = t('langCode')
): string {
  if (!isPlainRecord(reviews)) return '';
  let safeMaster: Pick<
    NonNullable<ExtensionLookupData['masterProduct']>,
    | 'rating_score_5'
    | 'rating_score'
    | 'user_rating_weighted'
    | 'average_rating'
  > | null = null;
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
  }
  const star = ratingStarText(resolveExtensionMasterRating(safeMaster), locale);
  const rawTotalAnalyzed = safeGetOwn(reviews, 'total_analyzed');
  const analysed = safeNonNegativeCount(rawTotalAnalyzed);
  const hasReviews = analysed !== null && analysed > 0;
  // The server writes the summary in Vietnamese only. An English or Czech
  // panel leaves it out rather than machine-translating it or guessing its
  // language: the genuine share and the count above say the same
  // (DOS/Rate#1374).
  const isViLocale =
    typeof locale === 'string' &&
    safeString(locale, 32).trim().toLowerCase().split(/[-_]/)[0] === 'vi';
  const rawAiSummary = safeGetOwn(reviews, 'ai_summary');
  const cleanSummary =
    typeof rawAiSummary === 'string'
      ? safeString(rawAiSummary, 1000).trim()
      : '';
  const summary =
    hasReviews && cleanSummary && isViLocale && t('langCode') === 'vi'
      ? cleanSummary
      : null;
  const authenticPct = safeFiniteNumber(safeGetOwn(reviews, 'authentic_pct'));
  return `
      <div class="card">
        <div class="card-title">${escapeHtml(t('reviewCardTitle'))}</div>
        <div class="stats-grid">
          <div class="stat-box">
            <div class="stat-label">${escapeHtml(t('reviewUserScore'))}</div>
            <div class="stat-val"${star ? ' style="color: #fbbf24;"' : ''}>${star ? `${star} / 5` : escapeHtml(t('notAvailable'))}</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">${escapeHtml(t('reviewAuthenticShare'))}</div>
            ${
              hasReviews
                ? `<div class="stat-val" style="color: #34d399;">${escapeHtml(t('reviewAuthenticValue', [formatSafeNumber(authenticPct, { min: 0, max: 100 }, locale), formatSafeNumber(analysed, { min: 0 }, locale)]))}</div>`
                : `<div class="stat-val">${escapeHtml(t('reviewNone'))}</div>`
            }
          </div>
        </div>
        ${
          summary
            ? `<p style="margin-top: 8px; color: #d1d5db; font-size: 13px;">${escapeHtml(summary)}</p>`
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
  signal: Pick<ExtractedPageProductSignal, 'title'>,
  apiBaseUrl: string,
  accessory: boolean
): string {
  const rawTitle = safeGetOwn(signal, 'title');
  const query = safeString(rawTitle, 500).trim();
  const searchUrl = resolveSafeApiRelativeUrl(
    apiBaseUrl,
    query
      ? `/inspect?q=${encodeSurrogateSafeUriComponent(query, 500)}`
      : '/inspect',
    '/inspect'
  );
  return `
      <div class="card">
        <div class="card-title">${escapeHtml(t('notFoundTitle'))}</div>
        ${query ? `<div class="product-name">${contentTextHtml(query)}</div>` : ''}
        <p style="color: #9ca3af;">
          ${escapeHtml(t(accessory ? 'notFoundAccessory' : 'notFoundNoData'))}
        </p>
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
        <p style="color: #9ca3af;">${escapeHtml(message)}</p>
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

type MerchantTrustColor = '#34d399' | '#fbbf24' | '#f87171' | '#9ca3af';

/**
 * Resolves the side panel trust score colour from canonical rate.vn merchant
 * risk cutoffs (`risk < 20` / `trust > 80` `#34d399`, `20 <= risk < 50` /
 * `trust > 50` `#fbbf24`, `risk >= 50` / `trust <= 50` `#f87171`, unknown
 * `#9ca3af`), preferring finite `risk_score` over `100 - trust_score`
 * (DOS/Rate#1720).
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
  if (!isPlainRecord(merchant)) return '#9ca3af';
  const riskScore = safeFiniteNumber(safeGetOwn(merchant, 'risk_score'));
  const trustScore = safeFiniteNumber(safeGetOwn(merchant, 'trust_score'));
  const risk =
    riskScore !== null
      ? riskScore
      : trustScore !== null
        ? 100 - trustScore
        : null;
  if (risk === null) return '#9ca3af';
  if (risk < 20) return '#34d399';
  if (risk < 50) return '#fbbf24';
  return '#f87171';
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
): 'vi' | 'en' | 'cs' {
  if (typeof rawLocale !== 'string') return 'vi';
  const primary = safeString(rawLocale, 32)
    .trim()
    .toLowerCase()
    .split(/[-_]/)[0];
  if (primary === 'en' || primary === 'cs') return primary;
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
  /** Null when no DOSafe score is known (DOS/Rate#1465). */
  dosafe_risk_score: number | null;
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

function readFiniteTrustScore(raw: unknown): number {
  const safe = safeFiniteNumber(raw);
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
              <a href="${productHref}" target="_blank" rel="noopener noreferrer" style="color:#f3f4f6;text-decoration:none;">
                ${contentTextHtml(alert.productName)}
              </a>
            </div>
            <div class="offer-meta" style="color:${hitTarget ? '#34d399' : '#9ca3af'};">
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
