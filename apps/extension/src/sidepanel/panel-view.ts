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
  escapeSafeExternalHref,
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

export function buildSvgSparkline(
  points: ExtensionPriceHistoryPoint[]
): string {
  if (!points || points.length < 2) {
    return `<div style="font-size: 13px; color: #9ca3af; padding: 8px 0;">${escapeHtml(t('historyAccumulating'))}</div>`;
  }
  const prices = filterValidSparklinePrices(points);
  if (prices.length < 2) return '';

  const minP = Math.min(...prices);
  const maxP = Math.max(...prices);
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
  if (lookup.matchStatus === 'ambiguous_variant') return false;
  if (
    typeof lookup.detectedStorageGb === 'number' &&
    Number.isFinite(lookup.detectedStorageGb) &&
    lookup.detectedStorageGb > 0 &&
    typeof candidate.storageGb === 'number' &&
    Number.isFinite(candidate.storageGb) &&
    candidate.storageGb > 0
  ) {
    return lookup.detectedStorageGb === candidate.storageGb;
  }
  const selected =
    typeof lookup.selectedVariant === 'string'
      ? lookup.selectedVariant.trim().toLowerCase()
      : '';
  if (!selected) return false;
  const label =
    typeof candidate.label === 'string'
      ? candidate.label.trim().toLowerCase()
      : '';
  const slug =
    typeof candidate.slug === 'string'
      ? candidate.slug.trim().toLowerCase()
      : '';
  return selected === label || selected === slug;
}

const STORAGE_VARIANT_CATEGORY_SET = new Set<string>(
  STORAGE_VARIANT_CATEGORY_SLUGS
);
const SERVICE_CATEGORY_SET = new Set<string>(SERVICE_CATEGORY_SLUGS);

function resolveVariantPickerTitleKey(
  categorySlug: string | null | undefined
): MessageKey {
  const clean =
    typeof categorySlug === 'string' ? categorySlug.trim().toLowerCase() : '';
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
  if (lookup.variantCandidates.length <= 1) return '';
  const titleKey = resolveVariantPickerTitleKey(lookup.categorySlug);
  const currency = resolveLookupPriceCurrency(lookup);
  return `
      <div class="card">
        <div class="card-title">${escapeHtml(t(titleKey))}</div>
        <div class="variant-row">
          ${lookup.variantCandidates
            .map((v) => {
              const active = isVariantCandidateActive(lookup, v);
              return `
              <button
                type="button"
                class="variant-btn${active ? ' active' : ''}"
                aria-pressed="${active ? 'true' : 'false'}"
                data-variant="${escapeHtml(v.label)}"
              >
                ${contentTextHtml(v.label)} (${formatSafeExtensionPrice(v.minPrice, { currency, fallbackText: t('notAvailable'), locale })})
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
  return (
    offer.availability === 'out_of_stock' ||
    offer.availability === 'discontinued'
  );
}

/** Whether the row is a price someone can buy at now (DOS/Rate#1297). */
function isOfferBuyable(offer: PanelOffer): boolean {
  return !isOfferSoldOut(offer) && !offer.implausiblyLow;
}

function hasValidPrice(offer: PanelOffer): boolean {
  return (
    typeof offer.price_current === 'number' &&
    Number.isFinite(offer.price_current) &&
    offer.price_current > 0
  );
}

/**
 * In-stock, plausible offers first, then bait prices, then sold-out and
 * discontinued rows; each group by price, ties in server order
 * (DOS/Rate#1297).
 */
export function orderOffersForPanel<T extends PanelOffer>(offers: T[]): T[] {
  const group = (o: T) => (isOfferSoldOut(o) ? 2 : o.implausiblyLow ? 1 : 0);
  return offers
    .map((offer, index) => ({ offer, index }))
    .sort((a, b) => {
      const byGroup = group(a.offer) - group(b.offer);
      if (byGroup !== 0) return byGroup;
      const aValid = hasValidPrice(a.offer);
      const bValid = hasValidPrice(b.offer);
      if (aValid !== bValid) return aValid ? -1 : 1;
      const byPrice = aValid
        ? a.offer.price_current - b.offer.price_current
        : 0;
      return byPrice !== 0 ? byPrice : a.index - b.index;
    })
    .map(({ offer }) => offer);
}

/** The cheapest row a shopper can buy at; never sold out or bait (#1297). */
export function cheapestBuyableOfferId(offers: PanelOffer[]): string | null {
  const buyable = orderOffersForPanel(offers).find(
    (o) => isOfferBuyable(o) && hasValidPrice(o)
  );
  return buyable ? buyable.id : null;
}

interface OfferMark {
  text: string;
  warn: boolean;
}

function offerMarkItems(offer: PanelOffer): OfferMark[] {
  const marks: OfferMark[] = [];
  if (offer.availability === 'out_of_stock') {
    marks.push({ text: t('offerOutOfStock'), warn: false });
  }
  if (offer.availability === 'discontinued') {
    marks.push({ text: t('offerDiscontinued'), warn: false });
  }
  if (offer.implausiblyLow) {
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
  const rating = normalizeFiveStarRating(raw);
  return rating == null
    ? null
    : `★ ${formatSafeNumber(rating, { min: 0, max: 5, decimals: 1 }, locale)}`;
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
  const safeTitle = stripLoneSurrogates(String(off.title ?? ''));
  const origin = detectProductOrigin(safeTitle);
  const channel = classifySellerChannel({
    platform: off.platform,
    isOfficial: off.merchant?.is_official,
    merchantName: stripLoneSurrogates(String(off.merchant?.name ?? '')),
    title: safeTitle,
  });
  if (channel === 'authorized_vat') {
    return `<span class="offer-mark offer-mark-best">${escapeHtml(t('offerChannelAuthorizedVat'))}</span>`;
  }
  if (channel === 'official_mall') {
    return `<span class="offer-mark offer-mark-best">${escapeHtml(t('offerChannelOfficialMall'))}</span>`;
  }
  if (off.merchant?.is_official === true && origin !== 'imported') {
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
  const origin = detectProductOrigin(
    stripLoneSurrogates(String(off.title ?? ''))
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
  off: ExtensionOfferItem,
  cheapest: boolean,
  locale: string,
  fallbackCurrency?: string | null
): string {
  const marks = offerMarkItems(off);
  const muted = !isOfferBuyable(off);
  const star = ratingStarText(off.rating_star, locale);
  const isHighTrust = merchantTrustColor(off.merchant) === '#34d399';
  const meta = [
    escapeHtml(String(off.platform ?? '').toUpperCase()),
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
  const channelBadgeHtml = renderOfferChannelBadgeHtml(off);
  const originBadgeHtml = renderOfferOriginBadgeHtml(off);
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
  const priceTitle = isOfferSoldOut(off)
    ? ` title="${escapeHtml(t('offerLastSeenPrice'))}"`
    : '';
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
              <a href="${escapeSafeExternalHref(off.url)}" target="_blank" rel="noopener noreferrer" class="offer-price${muted ? ' offer-price-muted' : ''}"${priceTitle} style="text-decoration:none;">
                ${formatSafeExtensionPrice(off.price_current, { currency: off.currency ?? fallbackCurrency, fallbackText: t('notAvailable'), locale })}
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
  if (offers.length === 0) return '';
  const ordered = orderOffersForPanel(offers);
  const cheapestId = cheapestBuyableOfferId(ordered);
  return `
      <div class="card">
        <div class="card-title">${escapeHtml(t('offersCardTitle', [formatSafeNumber(offers.length, { min: 0 }, locale)]))}</div>
        ${ordered
          .slice(0, 5)
          .map((off) =>
            renderOfferRowHtml(
              off,
              off.id === cheapestId,
              locale,
              fallbackCurrency
            )
          )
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
  if (!reviews) return '';
  const star = ratingStarText(resolveExtensionMasterRating(master), locale);
  const analysed = Number(reviews.total_analyzed);
  const hasReviews = Number.isFinite(analysed) && analysed > 0;
  // The server writes the summary in Vietnamese only. An English or Czech
  // panel leaves it out rather than machine-translating it or guessing its
  // language: the genuine share and the count above say the same
  // (DOS/Rate#1374).
  const isViLocale =
    typeof locale === 'string' &&
    locale.trim().slice(0, 32).toLowerCase().split(/[-_]/)[0] === 'vi';
  const summary =
    hasReviews && reviews.ai_summary && isViLocale && t('langCode') === 'vi'
      ? reviews.ai_summary
      : null;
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
                ? `<div class="stat-val" style="color: #34d399;">${escapeHtml(t('reviewAuthenticValue', [formatSafeNumber(reviews.authentic_pct, { min: 0, max: 100 }, locale), formatSafeNumber(analysed, { min: 0 }, locale)]))}</div>`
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
  if (!lookup) return true;
  return (
    lookup.matchStatus === 'not_found' ||
    lookup.matchStatus === 'accessory_skip' ||
    lookup.isAccessoryOrPart ||
    lookup.priceAssessment?.verdict === 'accessory_skip'
  );
}

export function renderNotFoundHtml(
  signal: Pick<ExtractedPageProductSignal, 'title'>,
  apiBaseUrl: string,
  accessory: boolean
): string {
  const query = sliceCodePoints(String(signal.title ?? '').trim(), 500).trim();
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
  if (typeof status !== 'number' || !Number.isFinite(status) || status <= 0) {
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
  const title = stripLoneSurrogates(String(productTitle ?? '')).trim();
  // A rate limit says how long to wait when the server said so (DOS/Rate#1466).
  const wait =
    kind === 'rate_limited' &&
    typeof retryAfterSeconds === 'number' &&
    Number.isFinite(retryAfterSeconds) &&
    retryAfterSeconds > 0
      ? Math.ceil(retryAfterSeconds)
      : null;
  const message =
    wait !== null
      ? t('lookupErrorRateLimitedWait', [
          formatSafeNumber(wait, { min: 1 }, locale),
        ])
      : t(LOOKUP_FAILURE_MESSAGE[kind]);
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
  const rows: string[] = [];
  for (let i = 0; i < links.length; i += 2) {
    const cells = links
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
  if (!merchant || typeof merchant !== 'object') return '#9ca3af';
  const risk =
    typeof merchant.risk_score === 'number' &&
    Number.isFinite(merchant.risk_score)
      ? merchant.risk_score
      : typeof merchant.trust_score === 'number' &&
          Number.isFinite(merchant.trust_score)
        ? 100 - merchant.trust_score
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
  return typeof score !== 'number' || !Number.isFinite(score)
    ? t('merchantTrustNoData')
    : t('merchantTrust', [
        formatSafeNumber(score, { min: 0, max: 100 }, locale),
      ]);
}

export function riskScoreText(
  score: number | null | undefined,
  locale = t('langCode')
): string {
  return typeof score !== 'number' || !Number.isFinite(score)
    ? t('reviewRiskNoData')
    : formatSafeNumber(score, { min: 0, max: 100 }, locale);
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
  if (
    typeof bestPriceVnd !== 'number' ||
    !Number.isFinite(bestPriceVnd) ||
    Math.round(bestPriceVnd) < 10_000 ||
    Math.round(bestPriceVnd) > MAX_VALID_EXTENSION_VND_PRICE
  ) {
    return null;
  }
  return Math.max(
    10_000,
    Math.floor((Math.round(bestPriceVnd) * 0.95) / 10_000) * 10_000
  );
}

function isValidPinnedVndPrice(val: unknown): val is number {
  return (
    typeof val === 'number' &&
    Number.isFinite(val) &&
    Math.round(val) >= 10_000 &&
    Math.round(val) <= MAX_VALID_EXTENSION_VND_PRICE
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
  if (!lookup || isPinExcludedEntity(lookup)) return '';
  const sizeUnknown = Boolean(lookup.item) && !lookup.selectedVariant;
  if (sizeUnknown) return '';
  const rawSlug =
    typeof lookup.masterProduct?.slug === 'string'
      ? stripLoneSurrogates(lookup.masterProduct.slug)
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
  if (
    lookup &&
    (isPinExcludedEntity(lookup) ||
      resolveLookupPriceCurrency(lookup) === 'PCT')
  ) {
    return null;
  }

  if (lookup) {
    const offersSource =
      Array.isArray(lookup.allOffers) && lookup.allOffers.length > 0
        ? lookup.allOffers
        : Array.isArray(lookup.topCheaperOffers)
          ? lookup.topCheaperOffers
          : [];
    const buyable = orderOffersForPanel(offersSource).find(
      (o) =>
        isOfferBuyable(o) &&
        (!o.currency ||
          normalizeExtensionPriceCurrency(o.currency) === 'VND') &&
        isValidPinnedVndPrice(o.price_current)
    );
    if (buyable && isValidPinnedVndPrice(buyable.price_current)) {
      return Math.round(buyable.price_current);
    }
    if (offersSource.length > 0) {
      return null;
    }
    if (isValidPinnedVndPrice(lookup.priceAssessment?.marketMinPrice)) {
      return Math.round(lookup.priceAssessment.marketMinPrice);
    }
    if (isValidPinnedVndPrice(lookup.masterProduct?.min_price)) {
      return Math.round(lookup.masterProduct.min_price);
    }
    if (isValidPinnedVndPrice(lookup.priceAssessment?.observedPrice)) {
      return Math.round(lookup.priceAssessment.observedPrice);
    }
  }
  if (isValidPinnedVndPrice(signal?.price)) {
    return Math.round(signal.price);
  }
  return null;
}

function sanitizeSinglePinnedAlert(raw: unknown): PinnedPriceAlert | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const getOwn = (key: string): unknown =>
    Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;

  const rawSlug = getOwn('slug');
  if (!isValidPinnedProductSlug(rawSlug)) return null;
  const slug = stripLoneSurrogates(rawSlug)
    .replace(/\p{Cc}+/gu, '')
    .trim();

  const rawName = getOwn('productName');
  if (typeof rawName !== 'string') return null;
  const productName = sliceCodePoints(
    stripLoneSurrogates(rawName)
      .replace(/\p{Cc}+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
    200
  );
  if (!productName) return null;

  const rawCat = getOwn('categorySlug');
  const categorySlug: PinnedPriceAlert['categorySlug'] =
    typeof rawCat === 'string' &&
    ALLOWED_PIN_CATEGORIES.has(rawCat as PinnedPriceAlert['categorySlug'])
      ? (rawCat as PinnedPriceAlert['categorySlug'])
      : 'smartphones';

  const rawTarget = getOwn('targetPriceVnd');
  if (!isValidPinnedVndPrice(rawTarget)) {
    return null;
  }
  const targetPriceVnd = Math.round(rawTarget);

  const rawBest = getOwn('bestPriceAtPinVnd');
  const bestPriceAtPinVnd = isValidPinnedVndPrice(rawBest)
    ? Math.round(rawBest)
    : targetPriceVnd;

  const rawCurrent = getOwn('currentPriceVnd');
  const currentPriceVnd = isValidPinnedVndPrice(rawCurrent)
    ? Math.round(rawCurrent)
    : undefined;

  const rawPinnedAt = getOwn('pinnedAt');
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
  if (!Array.isArray(raw)) return [];
  const out: PinnedPriceAlert[] = [];
  const seenSlugs = new Set<string>();

  for (const item of raw) {
    if (out.length >= MAX_PINNED_ALERTS) break;
    const clean = sanitizeSinglePinnedAlert(item);
    if (!clean) continue;
    const lowerSlug = clean.slug.toLowerCase();
    if (seenSlugs.has(lowerSlug)) continue;
    seenSlugs.add(lowerSlug);
    out.push(clean);
  }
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
  const targetLower = stripLoneSurrogates(rawSlug).trim().toLowerCase();
  if (!targetLower) return existing;
  return existing.filter((a) => a.slug.toLowerCase() !== targetLower);
}

function resolveExtensionUrlLocalePrefix(
  rawLocale = t('langCode')
): 'vi' | 'en' | 'cs' {
  if (typeof rawLocale !== 'string') return 'vi';
  const primary = rawLocale.trim().slice(0, 32).toLowerCase().split(/[-_]/)[0];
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function filterPlainRecords<T>(rawList: unknown): T[] {
  if (!Array.isArray(rawList)) return [];
  return rawList.filter((item): item is T => isPlainRecord(item));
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
  if (!isPlainRecord(raw) || ownProp(raw, 'ok') === false) return null;
  const data = ownProp(raw, 'data');
  if (!isPlainRecord(data)) return null;

  const genuineDeals = filterPlainRecords<DealRadarFeedItem>(
    ownProp(data, 'genuineDeals')
  );
  const fakeSaleTraps = filterPlainRecords<DealRadarFeedItem>(
    ownProp(data, 'fakeSaleTraps')
  );
  const priceSpreadLeaders = filterPlainRecords<PriceSpreadFeedItem>(
    ownProp(data, 'priceSpreadLeaders')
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
  if (!isPlainRecord(raw) || ownProp(raw, 'ok') === false) return [];
  const data = ownProp(raw, 'data');
  return filterPlainRecords<MerchantTrustFeedItem>(data);
}

function readFiniteTrustScore(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : -1;
}

function readFiniteProductCount(raw: unknown): number {
  const c =
    typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
  return Number.isFinite(c) && c > 0 ? c : 0;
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
  const normalizedPlatform =
    typeof platform === 'string' ? platform.trim().toLowerCase() : '';
  return [...merchants].sort((a, b) => {
    if (normalizedPlatform) {
      const aPlatform =
        typeof a.platform === 'string' ? a.platform.trim().toLowerCase() : '';
      const bPlatform =
        typeof b.platform === 'string' ? b.platform.trim().toLowerCase() : '';
      const aMatch = aPlatform === normalizedPlatform ? 1 : 0;
      const bMatch = bPlatform === normalizedPlatform ? 1 : 0;
      if (aMatch !== bMatch) return bMatch - aMatch;
    }
    const trustDiff =
      readFiniteTrustScore(b.trust_score) - readFiniteTrustScore(a.trust_score);
    if (trustDiff !== 0) return trustDiff;
    return (
      readFiniteProductCount(b.product_count) -
      readFiniteProductCount(a.product_count)
    );
  });
}

function collectComboEligibleSlugs(
  alerts: unknown,
  options: { maxCount: number; maxJoinedLength: number }
): string[] {
  if (!Array.isArray(alerts)) return [];
  const out: string[] = [];
  const seenLower = new Set<string>();
  let joinedLength = 0;

  for (const item of alerts) {
    if (out.length >= options.maxCount) break;
    let rawSlug: unknown;
    if (typeof item === 'string') {
      rawSlug = item;
    } else if (isPlainRecord(item)) {
      rawSlug = ownProp(item, 'slug');
      const rawCategorySlug = ownProp(item, 'categorySlug');
      const rawEntityType = ownProp(item, 'entityType');
      const rawEntityTypeSnake = ownProp(item, 'entity_type');
      const rawCurrency = ownProp(item, 'currency');
      if (
        isPinExcludedEntity({
          entityType: typeof rawEntityType === 'string' ? rawEntityType : null,
          entity_type:
            typeof rawEntityTypeSnake === 'string' ? rawEntityTypeSnake : null,
          categorySlug:
            typeof rawCategorySlug === 'string' ? rawCategorySlug : null,
        })
      ) {
        continue;
      }
      if (
        (typeof rawCurrency === 'string' &&
          normalizeExtensionPriceCurrency(rawCurrency) === 'PCT') ||
        (typeof rawCategorySlug === 'string' &&
          rawCategorySlug.trim().toLowerCase() === 'bank-savings')
      ) {
        continue;
      }
    }
    if (typeof rawSlug !== 'string') continue;
    const cleanSlug = stripLoneSurrogates(rawSlug)
      .replace(/\p{Cc}+/gu, '')
      .trim();
    if (!isComboCartEligibleSlug(cleanSlug)) continue;
    const lower = cleanSlug.toLowerCase();
    if (seenLower.has(lower)) continue;
    const nextJoinedLength =
      out.length === 0 ? cleanSlug.length : joinedLength + 1 + cleanSlug.length;
    if (nextJoinedLength > options.maxJoinedLength) continue;
    seenLower.add(lower);
    out.push(cleanSlug);
    joinedLength = nextJoinedLength;
  }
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
  const lowerSlug = alert.slug.toLowerCase();
  if (livePriceBySlug && livePriceBySlug.has(lowerSlug)) {
    const liveOverride = livePriceBySlug.get(lowerSlug);
    return isValidPinnedVndPrice(liveOverride)
      ? Math.round(liveOverride)
      : alert.bestPriceAtPinVnd;
  }
  if (isValidPinnedVndPrice(alert.currentPriceVnd)) {
    return Math.round(alert.currentPriceVnd);
  }
  return alert.bestPriceAtPinVnd;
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
  if (existing.length === 0 || livePriceBySlug.size === 0) {
    return { alerts: existing, changed: false };
  }
  let changed = false;
  const nextAlerts = existing.map((alert) => {
    const key = alert.slug.toLowerCase();
    if (!livePriceBySlug.has(key)) {
      return alert;
    }
    const rawNext = livePriceBySlug.get(key);
    const nextCurrent = isValidPinnedVndPrice(rawNext)
      ? Math.round(rawNext)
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
  if (ownProp(json, 'ok') === false) return out;
  const rawItems = ownProp(json, 'items');
  if (!isPlainRecord(rawItems)) {
    return out;
  }
  for (const [rawSlug, rawEntry] of Object.entries(rawItems)) {
    if (!isValidPinnedProductSlug(rawSlug)) continue;
    if (!isPlainRecord(rawEntry)) {
      continue;
    }
    const bestOffer = ownProp(rawEntry, 'best_offer');
    const currentMin = ownProp(rawEntry, 'current_min_price');
    let resolved: number | null = null;
    if (isPlainRecord(bestOffer)) {
      const offerPrice = ownProp(bestOffer, 'price');
      const offerCurrency = ownProp(bestOffer, 'currency');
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
    out.set(rawSlug.trim().toLowerCase(), resolved);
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
  if (
    isPinExcludedEntity({
      entityType: options.entityType ?? null,
      categorySlug:
        options.categorySlug ?? options.pinnedAlert?.categorySlug ?? null,
    })
  ) {
    return '';
  }
  const locale = options.locale ?? t('langCode');
  const existing = options.pinnedAlert;
  const displayTarget = existing?.targetPriceVnd ?? options.defaultTargetVnd;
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
  const locale = options.locale ?? t('langCode');

  const rows = safeAlerts
    .map((alert) => {
      const livePrice = resolvePinnedAlertLivePriceVnd(
        alert,
        options.livePriceBySlug
      );
      const hitTarget = livePrice <= alert.targetPriceVnd;
      const productHref = resolveSafeApiRelativeUrl(
        options.apiBaseUrl,
        `/${alert.categorySlug}/${encodeSurrogateSafeUriComponent(alert.slug, 200)}`,
        `/${alert.categorySlug}`
      );
      const emailAlertHref = buildWatchlistEmailAlertUrl(
        options.apiBaseUrl,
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
    options.apiBaseUrl,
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
