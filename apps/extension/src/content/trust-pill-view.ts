/**
 * Pure Shadow DOM Trust Pill view builder: no DOM and no chrome runtime APIs,
 * so the test suite can unit-test every rating, radar, WCAG 2.5.3, and XSS
 * path directly (DOS/Rate#3855).
 *
 * Every user-facing rating is rendered strictly on the 5-star scale using
 * static inline SVG star tiles matching the sidepanel (#3830, #3847).
 */
import { escapeHtml, t } from '../i18n.js';
import {
  formatSafeExtensionPrice,
  formatSafeNumber,
  isNonRetailEntity,
  isValidExtensionPrice,
  resolveExtensionExpertStars5,
  resolveExtensionMasterRating,
  resolveLookupPriceCurrency,
  shouldRenderTrustPill,
  sliceCodePoints,
  stripLoneSurrogates,
} from '../security-guards.js';
import type { ExtensionLookupData } from '../types.js';
import {
  buildPillAriaLabel,
  resolvePillTheme,
  verdictTexts,
  type PillTheme,
} from '../verdict-display.js';

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const STAR_TILE_X = [1, 19, 37, 55, 73] as const;
const STAR_PATH_D =
  'M8 2.4l1.55 3.35 3.68.49-2.7 2.57.68 3.64L8 10.7l-3.21 1.75.68-3.64-2.7-2.57 3.68-.49z';

/**
 * Five boxed star tiles matching Rate Web and Sidepanel 5-star row geometry
 * (DOS/Rate#3797, #3830, #3847, #3855). Static inline SVG only (strict MV3 CSP).
 */
function buildFiveStarRowSvgHtml(tileFill: string, starFill: string): string {
  const tiles = STAR_TILE_X.map(
    (x) =>
      `<g transform="translate(${x},0)"><rect width="16" height="16" rx="2.6" fill="${tileFill}"/><path fill="${starFill}" d="${STAR_PATH_D}"/></g>`
  ).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 90 16" width="68" height="12" aria-hidden="true" focusable="false" style="display:block;flex-shrink:0;">${tiles}</svg>`;
}

const BUYER_STARS_TRACK_SVG = buildFiveStarRowSvgHtml('#374151', '#9ca3af');
const BUYER_STARS_FILL_SVG = buildFiveStarRowSvgHtml('#fbbf24', '#09090b');
const BUYER_STARS_EMPTY_SVG = buildFiveStarRowSvgHtml('#374151', '#6b7280');

const EXPERT_STARS_TRACK_SVG = buildFiveStarRowSvgHtml('#334155', '#94a3b8');
const EXPERT_STARS_FILL_SVG = buildFiveStarRowSvgHtml('#6366f1', '#ffffff');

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

function safeNonNegativeSafeInt(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    Object.is(value, -0) ||
    value < 0
  ) {
    return null;
  }
  return value;
}

function safeNonNegativeSafeNumber(value: unknown): number | null {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    Object.is(value, -0) ||
    value < 0 ||
    value > Number.MAX_SAFE_INTEGER
  ) {
    return null;
  }
  return value;
}

function sanitizeShortLocale(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return sliceCodePoints(
    stripLoneSurrogates(raw)
      .replace(/\p{Cc}+/gu, '')
      .trim(),
    32
  );
}

function formatPillPrice(
  amount: number | null | undefined,
  currency: string | null | undefined,
  locale = t('langCode')
): string {
  return formatSafeExtensionPrice(amount, {
    currency,
    fallbackText: t('priceUpdating'),
    locale,
  });
}

export interface TrustPillRadarBadge {
  cls: 'radar-deal' | 'radar-trap' | 'radar-spread';
  icon: string;
  text: string;
}

export interface TrustPillViewModel {
  theme: PillTheme;
  verdictLabel: string;
  radarBadge: TrustPillRadarBadge | null;
  buyerStars5: number | null;
  buyerFillPercent: number;
  buyerFormattedStars: string;
  authenticRatio: number | null;
  buyerRatingText: string;
  expertStars5: number | null;
  expertFillPercent: number;
  isAutomatedBenchmark: boolean;
  expertLabel: string;
  expertFormattedStars: string;
  expertChipText: string;
  cheaperSummary: string;
  detailsLabel: string;
  dismissAriaLabel: string;
  dismissTooltip: string;
  ariaLabel: string;
}

/**
 * Builds the pure view model for the floating Shadow DOM Trust Pill.
 * Returns `null` when the lookup is invalid or suppressed by
 * `shouldRenderTrustPill`.
 */
export function buildTrustPillViewModel(
  rawLookup: ExtensionLookupData | null | undefined,
  locale?: string
): TrustPillViewModel | null {
  if (!isPlainRecord(rawLookup) || !shouldRenderTrustPill(rawLookup)) {
    return null;
  }

  const rawMasterProduct = safeGetOwn(rawLookup, 'masterProduct');
  let safeMaster: Pick<
    NonNullable<ExtensionLookupData['masterProduct']>,
    | 'rating_score_5'
    | 'rating_score'
    | 'user_rating_weighted'
    | 'average_rating'
  > | null = null;
  let rawExpertRating: unknown = undefined;
  let isAutomatedBenchmark = false;
  if (isPlainRecord(rawMasterProduct)) {
    const cleanMaster = Object.create(null) as Record<string, unknown>;
    setOwnProperty(
      cleanMaster,
      'rating_score_5',
      safeGetOwn(rawMasterProduct, 'rating_score_5')
    );
    setOwnProperty(
      cleanMaster,
      'rating_score',
      safeGetOwn(rawMasterProduct, 'rating_score')
    );
    setOwnProperty(
      cleanMaster,
      'user_rating_weighted',
      safeGetOwn(rawMasterProduct, 'user_rating_weighted')
    );
    setOwnProperty(
      cleanMaster,
      'average_rating',
      safeGetOwn(rawMasterProduct, 'average_rating')
    );
    safeMaster = cleanMaster as unknown as NonNullable<typeof safeMaster>;
    rawExpertRating = safeGetOwn(rawMasterProduct, 'expert_rating');
    isAutomatedBenchmark =
      safeGetOwn(rawMasterProduct, 'expert_score_origin') ===
      'automated_benchmark';
  }

  const uiLocale = sanitizeShortLocale(locale) || t('langCode');
  const rawAssessment = safeGetOwn(rawLookup, 'priceAssessment');
  const assessment = isPlainRecord(rawAssessment)
    ? (rawAssessment as unknown as ExtensionLookupData['priceAssessment'])
    : null;
  const lookupCurrency = resolveLookupPriceCurrency(rawLookup);
  const isNonRetail = isNonRetailEntity(rawLookup);

  // The verdict in the extension's language (DOS/Rate#1326).
  const verdict =
    isNonRetail || !assessment
      ? { label: '', explanation: '' }
      : verdictTexts(assessment, lookupCurrency);

  // A bait price uses the warning theme, not the neutral one (#1298).
  const assessmentVerdict = assessment
    ? safeGetOwn(assessment, 'verdict')
    : undefined;
  const assessmentImplausiblyLow = assessment
    ? safeGetOwn(assessment, 'implausiblyLow') === true
    : false;
  const theme =
    isNonRetail || !assessment
      ? resolvePillTheme('fair_market_price', false)
      : resolvePillTheme(
          typeof assessmentVerdict === 'string'
            ? (assessmentVerdict as NonNullable<
                ExtensionLookupData['priceAssessment']
              >['verdict'])
            : 'fair_market_price',
          assessmentImplausiblyLow
        );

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

  let rawExpertStars: number | null = null;
  try {
    rawExpertStars = resolveExtensionExpertStars5(rawExpertRating);
  } catch {
    rawExpertStars = null;
  }
  const expertStars5 =
    typeof rawExpertStars === 'number' &&
    Number.isFinite(rawExpertStars) &&
    !Object.is(rawExpertStars, -0) &&
    rawExpertStars > 0 &&
    rawExpertStars <= 5
      ? rawExpertStars
      : null;

  // No share of genuine reviews when none was analysed (#1301).
  const rawReviewSummary = safeGetOwn(rawLookup, 'reviewSummary');
  const reviewSummary = isPlainRecord(rawReviewSummary)
    ? rawReviewSummary
    : null;
  const totalAnalyzed = safeNonNegativeSafeInt(
    reviewSummary ? safeGetOwn(reviewSummary, 'total_analyzed') : null
  );
  const rawAuthenticPct = safeNonNegativeSafeNumber(
    reviewSummary ? safeGetOwn(reviewSummary, 'authentic_pct') : null
  );
  const authenticPct =
    rawAuthenticPct !== null && rawAuthenticPct <= 100 ? rawAuthenticPct : null;
  const authenticRatio =
    totalAnalyzed !== null && totalAnalyzed > 0 ? authenticPct : null;

  const cheaperOfferCount = safeNonNegativeSafeInt(
    assessment ? safeGetOwn(assessment, 'cheaperOfferCount') : null
  );
  const maxSavingsAmount = safeNonNegativeSafeNumber(
    assessment ? safeGetOwn(assessment, 'maxSavingsAmount') : null
  );
  const marketMinPrice = safeNonNegativeSafeNumber(
    assessment ? safeGetOwn(assessment, 'marketMinPrice') : null
  );
  const hasCheaperOffers =
    !isNonRetail &&
    assessment !== null &&
    cheaperOfferCount !== null &&
    cheaperOfferCount > 0;
  const cheaperSummary =
    isNonRetail || !assessment
      ? t('pillPrompt')
      : hasCheaperOffers &&
          isValidExtensionPrice(maxSavingsAmount, lookupCurrency)
        ? t('pillCheaperAt', [
            formatSafeNumber(cheaperOfferCount, { min: 1 }, uiLocale),
            formatPillPrice(maxSavingsAmount, lookupCurrency, uiLocale),
          ])
        : isValidExtensionPrice(marketMinPrice, lookupCurrency)
          ? t('pillMarketLow', [
              formatPillPrice(marketMinPrice, lookupCurrency, uiLocale),
            ])
          : t('pillPrompt');

  let rawRadarSig: unknown = null;
  if (!isNonRetail) {
    rawRadarSig = safeGetOwn(rawLookup, 'radarSignal') ?? null;
  }
  let radarSig: {
    verdict?: unknown;
    genuineDeal?: { verdict?: unknown } | null;
    savingsPct?: number | null;
    fakeMarkupPct?: number | null;
    spreadPct?: number | null;
  } | null = null;
  if (isPlainRecord(rawRadarSig)) {
    const safeRadar: {
      verdict?: unknown;
      genuineDeal?: { verdict?: unknown } | null;
      savingsPct?: number | null;
      fakeMarkupPct?: number | null;
      spreadPct?: number | null;
    } = {};
    setOwnProperty(safeRadar, 'verdict', safeGetOwn(rawRadarSig, 'verdict'));
    const rawGenuineDeal = safeGetOwn(rawRadarSig, 'genuineDeal');
    if (isPlainRecord(rawGenuineDeal)) {
      const safeGenuine: { verdict?: unknown } = {};
      setOwnProperty(
        safeGenuine,
        'verdict',
        safeGetOwn(rawGenuineDeal, 'verdict')
      );
      setOwnProperty(safeRadar, 'genuineDeal', safeGenuine);
    } else {
      setOwnProperty(safeRadar, 'genuineDeal', null);
    }
    setOwnProperty(
      safeRadar,
      'savingsPct',
      safeNonNegativeSafeNumber(safeGetOwn(rawRadarSig, 'savingsPct'))
    );
    setOwnProperty(
      safeRadar,
      'fakeMarkupPct',
      safeNonNegativeSafeNumber(safeGetOwn(rawRadarSig, 'fakeMarkupPct'))
    );
    setOwnProperty(
      safeRadar,
      'spreadPct',
      safeNonNegativeSafeNumber(safeGetOwn(rawRadarSig, 'spreadPct'))
    );
    radarSig = safeRadar;
  }

  const radarSpreadPct = radarSig?.spreadPct ?? 0;
  const radarBadge: TrustPillRadarBadge | null = radarSig
    ? radarSig.verdict === 'genuine_deal'
      ? // Only a 3+ offer floor is the multi-platform floor; fewer offers
        // are just below the median (DOS/Rate#1145).
        radarSig.genuineDeal?.verdict === 'genuine_all_time_low'
        ? {
            cls: 'radar-deal',
            icon: '🔥',
            text: t('pillRadarDeal', [
              formatSafeNumber(
                radarSig.savingsPct,
                { min: 0, max: 100 },
                uiLocale
              ),
            ]),
          }
        : {
            cls: 'radar-deal',
            icon: '✅',
            text: t('pillRadarBelowMedian', [
              formatSafeNumber(
                radarSig.savingsPct,
                { min: 0, max: 100 },
                uiLocale
              ),
            ]),
          }
      : radarSig.verdict === 'fake_sale_trap'
        ? {
            cls: 'radar-trap',
            icon: '🚨',
            text: t('pillRadarTrap', [
              formatSafeNumber(
                radarSig.fakeMarkupPct,
                { min: 0, max: 10000 },
                uiLocale
              ),
            ]),
          }
        : radarSpreadPct >= 5
          ? {
              cls: 'radar-spread',
              icon: '📊',
              text: t('pillRadarSpread', [
                formatSafeNumber(
                  radarSpreadPct,
                  { min: 0, max: 10000 },
                  uiLocale
                ),
              ]),
            }
          : null
    : null;

  const buyerFillPercent =
    buyerStars5 !== null
      ? Math.max(0, Math.min(100, Math.round((buyerStars5 / 5) * 100)))
      : 0;
  const buyerFormattedStars =
    buyerStars5 !== null
      ? formatSafeNumber(buyerStars5, { min: 0, max: 5, decimals: 1 }, uiLocale)
      : '';
  const authenticSuffix =
    authenticRatio == null
      ? ''
      : ` ${t('pillAuthentic', [formatSafeNumber(authenticRatio, { min: 0, max: 100 }, uiLocale)])}`;
  const buyerRatingText =
    buyerStars5 !== null
      ? `${buyerFormattedStars}${authenticSuffix}`
      : `${t('pillBuyerUnrated')}${authenticSuffix}`;

  const expertFillPercent =
    expertStars5 !== null
      ? Math.max(0, Math.min(100, Math.round((expertStars5 / 5) * 100)))
      : 0;
  const expertLabel =
    expertStars5 !== null
      ? t(
          isAutomatedBenchmark
            ? 'pillAutomatedBenchmarkLabel'
            : 'pillExpertLabel'
        )
      : '';
  const expertFormattedStars =
    expertStars5 !== null
      ? formatSafeNumber(
          expertStars5,
          { min: 0, max: 5, decimals: 1 },
          uiLocale
        )
      : '';
  const expertChipText =
    expertStars5 !== null ? `${expertLabel} ${expertFormattedStars}` : '';

  const detailsLabel = t('pillDetails');
  const dismissAriaLabel = t('pillDismissAria');
  const dismissTooltip = t('pillDismissTooltip');
  const ariaScaleNotes = [
    buyerStars5 !== null ? t('reviewBuyerAria', [buyerFormattedStars]) : null,
    expertStars5 !== null
      ? t(
          isAutomatedBenchmark
            ? 'reviewAutomatedBenchmarkAria'
            : 'reviewExpertAria',
          [expertFormattedStars]
        )
      : null,
  ];
  const ariaLabel = buildPillAriaLabel(
    verdict.label,
    cheaperSummary,
    [radarBadge?.text, buyerRatingText, expertChipText || null],
    ariaScaleNotes
  );

  return {
    theme,
    verdictLabel: verdict.label,
    radarBadge,
    buyerStars5,
    buyerFillPercent,
    buyerFormattedStars,
    authenticRatio,
    buyerRatingText,
    expertStars5,
    expertFillPercent,
    isAutomatedBenchmark,
    expertLabel,
    expertFormattedStars,
    expertChipText,
    cheaperSummary,
    detailsLabel,
    dismissAriaLabel,
    dismissTooltip,
    ariaLabel,
  };
}

/**
 * Renders the full Shadow DOM markup (`<style>` + Trust Pill card) for a
 * lookup payload. Returns an empty string when the lookup should not render a
 * Trust Pill.
 */
export function renderTrustPillShadowHtml(
  rawLookup: ExtensionLookupData | null | undefined,
  locale?: string
): string {
  const view = buildTrustPillViewModel(rawLookup, locale);
  if (!view) return '';

  const radarChipHtml = view.radarBadge
    ? `<span class="radar-chip ${view.radarBadge.cls}"><span aria-hidden="true">${view.radarBadge.icon} </span>${escapeHtml(view.radarBadge.text)}</span>`
    : '';

  const buyerRatingHtml =
    view.buyerStars5 !== null
      ? `<span class="rating-tag" data-pill-buyer-rating="true" data-pill-buyer-state="rated" data-pill-buyer-stars="${view.buyerStars5.toFixed(1)}"><span class="stars-bar" aria-hidden="true">${BUYER_STARS_TRACK_SVG}<span class="stars-fill" data-pill-buyer-stars-fill="true" style="width:${view.buyerFillPercent}%;">${BUYER_STARS_FILL_SVG}</span></span><span class="rating-value">${escapeHtml(view.buyerRatingText)}</span></span>`
      : `<span class="rating-tag rating-tag-empty" data-pill-buyer-rating="true" data-pill-buyer-state="empty"><span class="stars-bar" data-pill-buyer-stars-empty="true" aria-hidden="true">${BUYER_STARS_EMPTY_SVG}</span><span class="rating-unrated">${escapeHtml(view.buyerRatingText)}</span></span>`;

  const expertChipHtml =
    view.expertStars5 !== null
      ? `<span class="expert-chip" data-pill-expert-rating="true" data-pill-expert-stars="${view.expertStars5.toFixed(1)}"${view.isAutomatedBenchmark ? ' data-score-origin="automated_benchmark"' : ''}><span class="expert-label">${escapeHtml(view.expertLabel)}</span> <span class="stars-bar" aria-hidden="true">${EXPERT_STARS_TRACK_SVG}<span class="stars-fill" data-pill-expert-stars-fill="true" style="width:${view.expertFillPercent}%;">${EXPERT_STARS_FILL_SVG}</span></span> <span class="expert-value">${escapeHtml(view.expertFormattedStars)}</span></span>`
      : '';

  return `
      <style>
        :host {
          all: initial;
          position: fixed;
          right: 20px;
          bottom: 24px;
          z-index: 2147483646;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        }
        .pill-card {
          display: flex;
          align-items: center;
          gap: 6px;
          box-sizing: border-box;
          background: #12151a;
          color: #f3f4f6;
          border: 1.5px solid ${view.theme.border};
          border-radius: 999px;
          padding: 6px 10px 6px 14px;
          box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
          transition: transform 0.16s ease, box-shadow 0.16s ease;
          max-width: min(540px, calc(100vw - 40px));
        }
        .pill-card:hover {
          transform: translateY(-2px);
          box-shadow: 0 16px 38px rgba(0, 0, 0, 0.7);
        }
        .pill-trigger {
          all: unset;
          display: flex;
          align-items: center;
          gap: 10px;
          min-width: 0;
          flex: 1;
          cursor: pointer;
          color: inherit;
          font: inherit;
          text-align: left;
          padding: 4px 2px;
          border-radius: 999px;
        }
        .pill-trigger:focus-visible {
          outline: 2px solid #f3f4f6;
          outline-offset: 2px;
        }
        .brand-dot {
          width: 10px;
          height: 10px;
          border-radius: 50%;
          background: ${view.theme.dot};
          box-shadow: 0 0 10px ${view.theme.dot};
          flex-shrink: 0;
        }
        .content {
          display: flex;
          flex-direction: column;
          gap: 3px;
          min-width: 0;
        }
        .top-row {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: 4px 8px;
          font-size: 13px;
          font-weight: 700;
        }
        .verdict-badge {
          background: ${view.theme.bg};
          color: #ffffff;
          padding: 2px 8px;
          border-radius: 999px;
          font-size: 13px;
        }
        .radar-chip {
          padding: 2px 7px;
          border-radius: 999px;
          font-size: 13px;
          font-weight: 700;
        }
        .radar-deal {
          background: rgba(45, 186, 105, 0.2);
          color: #34d399;
        }
        .radar-trap {
          background: rgba(216, 48, 48, 0.2);
          color: #fca5a5;
        }
        .radar-spread {
          background: rgba(56, 189, 248, 0.18);
          color: #38bdf8;
        }
        .rating-tag {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          color: #fbbf24;
          font-size: 12.5px;
          font-weight: 700;
          font-variant-numeric: tabular-nums;
        }
        .rating-tag-empty {
          color: #9ca3af;
          font-weight: 500;
        }
        .stars-bar {
          position: relative;
          display: inline-block;
          width: 68px;
          height: 12px;
          flex-shrink: 0;
          line-height: 0;
        }
        .stars-fill {
          position: absolute;
          top: 0;
          left: 0;
          bottom: 0;
          overflow: hidden;
        }
        .expert-chip {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          padding: 2px 7px;
          border-radius: 999px;
          background: rgba(99, 102, 241, 0.18);
          border: 1px solid rgba(129, 140, 248, 0.35);
          color: #c7d2fe;
          font-size: 12px;
          font-weight: 700;
          font-variant-numeric: tabular-nums;
        }
        .sub-row {
          font-size: 13px;
          color: #9ca3af;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .cta-btn {
          background: #d83030;
          color: #ffffff;
          border: none;
          border-radius: 999px;
          padding: 6px 11px;
          font-size: 13px;
          font-weight: 700;
          flex-shrink: 0;
        }
        .pill-dismiss-btn {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 26px;
          height: 26px;
          padding: 0;
          margin: 0;
          border: 1px solid #2a2f3a;
          border-radius: 999px;
          background: #1c2027;
          color: #d1d5db;
          font-size: 16px;
          line-height: 1;
          font-weight: 600;
          cursor: pointer;
          flex-shrink: 0;
          transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
        }
        .pill-dismiss-btn:hover {
          background: #272d38;
          color: #ffffff;
          border-color: #4b5563;
        }
        .pill-dismiss-btn:focus-visible {
          outline: 2px solid #f3f4f6;
          outline-offset: 2px;
        }
      </style>
      <div class="pill-card">
        <button type="button" class="pill-trigger" id="rate-pill-trigger" aria-label="${escapeHtml(view.ariaLabel)}">
          <span class="brand-dot" aria-hidden="true"></span>
          <span class="content">
            <span class="top-row">
              <span>Rate.vn</span>
              ${
                view.verdictLabel
                  ? `<span class="verdict-badge">${escapeHtml(view.verdictLabel)}</span>`
                  : ''
              }
              ${radarChipHtml}
              ${buyerRatingHtml}
              ${expertChipHtml}
            </span>
            <span class="sub-row">${escapeHtml(view.cheaperSummary)}</span>
          </span>
          <span class="cta-btn" aria-hidden="true">${escapeHtml(view.detailsLabel)}</span>
        </button>
        <button type="button" class="pill-dismiss-btn" id="rate-pill-dismiss" aria-label="${escapeHtml(view.dismissAriaLabel)}" title="${escapeHtml(view.dismissTooltip)}"><span aria-hidden="true">×</span></button>
      </div>
    `;
}
