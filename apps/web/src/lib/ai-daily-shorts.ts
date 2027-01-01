import {
  AI_DIGEST_COMPARISON_SCOPE,
  AI_DIGEST_MAX_LIMIT,
  AI_DIGEST_MIN_LIMIT,
  AI_DIGEST_SCHEMA_VERSION,
  sanitizeAiDigestText,
  toCanonicalRateUrl,
  type AiDigestComparisonScope,
  type AiDigestDealItem,
  type AiDigestLocale,
  type AiDigestPayload,
  type AiDigestSpreadItem,
} from './ai-digest';
import {
  isCanonicalCategorySlug,
  type CanonicalCategorySlug,
} from './canonical-category-slugs';
import {
  hasUnsafeOwnKey,
  isPlainRecord,
  normalizeZero,
  readSafeOwnProp,
  safeIsArray,
  setOwnProperty,
} from './client-guards';
import {
  formatListingPrice,
  formatPercent,
  normalizePriceCurrency,
  sanitizeCurrencyPriceValue,
} from './locale-format';
import { displayedScore5, formatStarsText } from './rating-display';
import type { DealRadarRatingSource } from '@/server/rate/deals';

export const AI_DAILY_SHORTS_FORMAT = 'shorts' as const;
export const AI_DAILY_SHORTS_SCHEMA_VERSION = AI_DIGEST_SCHEMA_VERSION;
export const AI_DAILY_SHORTS_MIN_DURATION_SEC = 30;
export const AI_DAILY_SHORTS_MAX_DURATION_SEC = 45;
export const AI_DAILY_SHORTS_MAX_HASHTAGS = 6;
export const AI_DAILY_SHORTS_MAX_TITLE_LENGTH = 120;
export const AI_DAILY_SHORTS_MAX_HOOK_LENGTH = 180;
export const AI_DAILY_SHORTS_MAX_BEAT_LENGTH = 220;
export const AI_DAILY_SHORTS_MAX_CTA_LENGTH = 160;
export const AI_DAILY_SHORTS_MAX_HASHTAG_LENGTH = 32;

const MAX_ITEM_SCAN = 250;
const EM_EN_DASH_RE = /[\u2013\u2014]/g;
const NON_TAG_CHAR_RE = /[^a-zA-Z0-9]/g;
const COMBINING_MARKS_RE = /\p{M}+/gu;
const PLACEHOLDER_BRAND_KEYS: ReadonlySet<string> = new Set([
  'khac',
  'other',
  'unknown',
  'none',
  'n/a',
  'na',
  'no brand',
  'nobrand',
  'oem',
  'generic',
]);
const VALID_RATING_SOURCES: ReadonlySet<DealRadarRatingSource> =
  new Set<DealRadarRatingSource>(['expert', 'buyer', 'marketplace', 'none']);

export type AiDailyShortVerdictType =
  'real_deal' | 'fake_sale_alert' | 'price_check';

export interface AiDailyShortBeat {
  timeRange: string;
  text: string;
}

export interface AiDailyShortScript {
  id: string;
  verdictType: AiDailyShortVerdictType;
  durationSec: number;
  title: string;
  hook: string;
  beats: AiDailyShortBeat[];
  cta: string;
  hashtags: string[];
  productSlug: string;
  canonicalUrl: string;
  observedAt: string | null;
}

export interface AiDailyShortsPack {
  schemaVersion: typeof AI_DAILY_SHORTS_SCHEMA_VERSION;
  format: typeof AI_DAILY_SHORTS_FORMAT;
  locale: AiDigestLocale;
  generatedAt: string | null;
  ratingScale: '5-star';
  comparisonScope: AiDigestComparisonScope;
  canonicalUrl: string;
  scripts: AiDailyShortScript[];
}

export interface BuildAiDailyShortsOptions {
  maxScripts?: number;
}

function safeReadProp(obj: unknown, key: string): unknown {
  try {
    return readSafeOwnProp(obj, key);
  } catch {
    return undefined;
  }
}

function safeReadPlainRecord(raw: unknown): Record<string, unknown> | null {
  try {
    if (!isPlainRecord(raw) || hasUnsafeOwnKey(raw)) {
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

function readFinitePositiveNumber(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return null;
  }
  return normalizeZero(raw);
}

function readPositiveInt(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return null;
  }
  const n = Math.trunc(raw);
  if (n <= 0) return null;
  return normalizeZero(Math.min(Number.MAX_SAFE_INTEGER, n));
}

function clampDurationSec(raw: number): number {
  if (!Number.isFinite(raw)) return AI_DAILY_SHORTS_MIN_DURATION_SEC;
  return normalizeZero(
    Math.min(
      AI_DAILY_SHORTS_MAX_DURATION_SEC,
      Math.max(AI_DAILY_SHORTS_MIN_DURATION_SEC, Math.trunc(raw))
    )
  );
}

function clampMaxScripts(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return AI_DIGEST_MAX_LIMIT;
  }
  return normalizeZero(
    Math.min(
      AI_DIGEST_MAX_LIMIT,
      Math.max(AI_DIGEST_MIN_LIMIT, Math.trunc(raw))
    )
  );
}

function normalizeIsoTimestamp(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = sanitizeAiDigestText(raw, 64);
  if (!cleaned) return null;
  const ms = Date.parse(cleaned);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function formatSafePrice(
  rawValue: unknown,
  currency: 'VND' | 'PCT',
  locale: AiDigestLocale,
  categorySlug: CanonicalCategorySlug | undefined
): string | null {
  const numeric = readFinitePositiveNumber(rawValue);
  if (numeric === null) return null;
  const safeVal = sanitizeCurrencyPriceValue(numeric, currency);
  if (safeVal === null || safeVal <= 0) return null;
  const text = sanitizeAiDigestText(
    formatListingPrice(safeVal, currency, locale, { categorySlug }),
    48
  );
  return text || null;
}

function formatSafePercent(
  rawValue: unknown,
  locale: AiDigestLocale
): string | null {
  const numeric = readFinitePositiveNumber(rawValue);
  if (numeric === null) return null;
  const text = sanitizeAiDigestText(formatPercent(numeric, locale), 24);
  return text || null;
}

/**
 * Re-derives a strict 5-star display string exclusively from bounded numeric
 * `ratingStars5` in `(0, 5]`, ignoring any untrusted pre-formatted text.
 */
function buildGroundedRatingSentence(
  record: Record<string, unknown>,
  locale: AiDigestLocale
): string | null {
  const rawSource = safeReadProp(record, 'ratingSource');
  const source: DealRadarRatingSource =
    typeof rawSource === 'string' &&
    VALID_RATING_SOURCES.has(rawSource as DealRadarRatingSource)
      ? (rawSource as DealRadarRatingSource)
      : 'none';
  if (source === 'none') return null;

  const candidateNumber =
    source === 'expert'
      ? (safeReadProp(record, 'expertRatingStars5') ??
        safeReadProp(record, 'ratingStars5'))
      : safeReadProp(record, 'ratingStars5');
  const rawStars = readFinitePositiveNumber(candidateNumber);
  if (rawStars === null || rawStars > 5) return null;

  const roundedStars = displayedScore5(rawStars);
  if (roundedStars <= 0 || roundedStars > 5) return null;
  const starsText = sanitizeAiDigestText(
    formatStarsText(roundedStars, locale, 1),
    16
  );
  if (!starsText) return null;

  if (locale === 'en') {
    if (source === 'expert') return `Expert rating: ${starsText}.`;
    if (source === 'buyer') return `Buyer rating: ${starsText}.`;
    return `Marketplace rating: ${starsText}.`;
  }
  if (source === 'expert') return `Đánh giá chuyên gia: ${starsText}.`;
  if (source === 'buyer') return `Đánh giá người mua: ${starsText}.`;
  return `Đánh giá trên sàn: ${starsText}.`;
}

function foldVietnameseToAscii(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(COMBINING_MARKS_RE, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

function isPlaceholderBrand(brand: string): boolean {
  const folded = foldVietnameseToAscii(brand).trim().toLowerCase();
  return !folded || PLACEHOLDER_BRAND_KEYS.has(folded);
}

function toHashtagToken(raw: string): string | null {
  const cleaned = foldVietnameseToAscii(
    sanitizeAiDigestText(raw, AI_DAILY_SHORTS_MAX_HASHTAG_LENGTH * 2)
  )
    .replace(NON_TAG_CHAR_RE, '')
    .slice(0, AI_DAILY_SHORTS_MAX_HASHTAG_LENGTH - 1);
  if (!cleaned) return null;
  return `#${cleaned}`;
}

function buildHashtags(
  verdictType: AiDailyShortVerdictType,
  locale: AiDigestLocale,
  categorySlug: CanonicalCategorySlug | undefined,
  brand: string
): string[] {
  const base =
    locale === 'en'
      ? verdictType === 'fake_sale_alert'
        ? ['#Rate', '#FakeSaleAlert', '#PriceCheck']
        : verdictType === 'real_deal'
          ? ['#Rate', '#RealDeal', '#PriceCheck']
          : ['#Rate', '#PriceSpread', '#PriceCheck']
      : verdictType === 'fake_sale_alert'
        ? ['#Rate', '#CanhBaoSaleAo', '#CheckGia']
        : verdictType === 'real_deal'
          ? ['#Rate', '#DealThat', '#CheckGia']
          : ['#Rate', '#SoSanhGia', '#CheckGia'];

  const out: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (rawTag: string | null) => {
    if (!rawTag || out.length >= AI_DAILY_SHORTS_MAX_HASHTAGS) return;
    const key = rawTag.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(rawTag);
  };

  for (const tag of base) {
    pushUnique(toHashtagToken(tag));
  }
  if (categorySlug) {
    const parts = categorySlug.split('-');
    const pascal = parts
      .map((part) => {
        const first = part.charAt(0);
        return first
          ? `${first.toUpperCase()}${part.slice(1).toLowerCase()}`
          : '';
      })
      .join('');
    pushUnique(toHashtagToken(pascal));
  }
  if (brand && !isPlaceholderBrand(brand)) {
    pushUnique(toHashtagToken(brand));
  }
  return out;
}

function sanitizeShortText(raw: string, maxLen: number): string {
  return sanitizeAiDigestText(raw, maxLen).replace(EM_EN_DASH_RE, '-');
}

function shortenLabel(raw: string, maxLen: number): string {
  const clean = sanitizeShortText(raw, maxLen);
  if (raw.trim().length <= maxLen) return clean;
  const lastSpace = clean.lastIndexOf(' ');
  return lastSpace > Math.floor(maxLen / 2) ? clean.slice(0, lastSpace) : clean;
}

function makeBeat(timeRange: string, text: string): AiDailyShortBeat {
  const beat = Object.create(null) as AiDailyShortBeat;
  setOwnProperty(beat, 'timeRange', sanitizeShortText(timeRange, 16));
  setOwnProperty(
    beat,
    'text',
    sanitizeShortText(text, AI_DAILY_SHORTS_MAX_BEAT_LENGTH)
  );
  return beat;
}

function createScriptRecord(input: {
  id: string;
  verdictType: AiDailyShortVerdictType;
  durationSec: number;
  title: string;
  hook: string;
  beats: AiDailyShortBeat[];
  cta: string;
  hashtags: string[];
  productSlug: string;
  canonicalUrl: string;
  observedAt: string | null;
}): AiDailyShortScript {
  const script = Object.create(null) as AiDailyShortScript;
  setOwnProperty(script, 'id', sanitizeShortText(input.id, 180));
  setOwnProperty(script, 'verdictType', input.verdictType);
  setOwnProperty(script, 'durationSec', clampDurationSec(input.durationSec));
  setOwnProperty(
    script,
    'title',
    sanitizeShortText(input.title, AI_DAILY_SHORTS_MAX_TITLE_LENGTH)
  );
  setOwnProperty(
    script,
    'hook',
    sanitizeShortText(input.hook, AI_DAILY_SHORTS_MAX_HOOK_LENGTH)
  );
  setOwnProperty(script, 'beats', input.beats);
  setOwnProperty(
    script,
    'cta',
    sanitizeShortText(input.cta, AI_DAILY_SHORTS_MAX_CTA_LENGTH)
  );
  setOwnProperty(script, 'hashtags', input.hashtags);
  setOwnProperty(
    script,
    'productSlug',
    sanitizeShortText(input.productSlug, 160)
  );
  setOwnProperty(
    script,
    'canonicalUrl',
    toCanonicalRateUrl(input.canonicalUrl, '/deals')
  );
  setOwnProperty(script, 'observedAt', input.observedAt);
  return script;
}

function buildDealScript(
  rawItem: unknown,
  locale: AiDigestLocale,
  verdictType: 'real_deal' | 'fake_sale_alert'
): AiDailyShortScript | null {
  const record = safeReadPlainRecord(rawItem);
  if (!record) return null;

  const productSlug = sanitizeAiDigestText(
    safeReadProp(record, 'productSlug'),
    160
  );
  if (!productSlug) return null;

  const rawCategory = safeReadProp(record, 'categorySlug');
  const categorySlug =
    typeof rawCategory === 'string' && isCanonicalCategorySlug(rawCategory)
      ? rawCategory
      : undefined;
  const productName =
    sanitizeAiDigestText(safeReadProp(record, 'productName'), 100) ||
    productSlug;
  const ctaProductName = shortenLabel(productName, 75);
  const brand = sanitizeAiDigestText(safeReadProp(record, 'brand'), 40);
  const platform = sanitizeAiDigestText(
    safeReadProp(record, 'platform'),
    24
  ).toLowerCase();
  const merchantName =
    sanitizeAiDigestText(safeReadProp(record, 'merchantName'), 40) || platform;
  const isOfficialMall = safeReadProp(record, 'isOfficialMall') === true;
  const rawCurrency = safeReadProp(record, 'currency');
  const currency = normalizePriceCurrency(
    typeof rawCurrency === 'string' ? rawCurrency : undefined
  );
  const priceText = formatSafePrice(
    safeReadProp(record, 'priceCurrent'),
    currency,
    locale,
    categorySlug
  );
  const originalText = formatSafePrice(
    safeReadProp(record, 'priceOriginal'),
    currency,
    locale,
    categorySlug
  );
  const medianText = formatSafePrice(
    safeReadProp(record, 'marketMedianPrice'),
    currency,
    locale,
    categorySlug
  );
  const savingsPctText = formatSafePercent(
    safeReadProp(record, 'savingsVsMedianPct'),
    locale
  );
  const claimedPctText = formatSafePercent(
    safeReadProp(record, 'claimedDiscountPct'),
    locale
  );
  const markupPctText = formatSafePercent(
    safeReadProp(record, 'fakeMarkupPct'),
    locale
  );
  const offerCount = readPositiveInt(safeReadProp(record, 'marketOfferCount'));
  const verdict = safeReadProp(record, 'verdict');
  const ratingSentence = buildGroundedRatingSentence(record, locale);
  const fallbackPath = categorySlug
    ? `/${categorySlug}/${productSlug}`
    : '/deals';
  const canonicalUrl = toCanonicalRateUrl(
    safeReadProp(record, 'canonicalUrl'),
    fallbackPath
  );
  const observedAt = normalizeIsoTimestamp(safeReadProp(record, 'observedAt'));
  const rawId = sanitizeAiDigestText(safeReadProp(record, 'id'), 160);
  const id = rawId
    ? `short:${verdictType}:${rawId}`
    : `short:${verdictType}:${productSlug}`;
  const isEn = locale === 'en';
  const sellerLabel = platform ? `${merchantName} (${platform})` : merchantName;
  const hashtags = buildHashtags(verdictType, locale, categorySlug, brand);

  if (verdictType === 'fake_sale_alert') {
    const title = isEn
      ? `Fake sale alert: ${shortenLabel(productName, 90)}`
      : `Cảnh báo sale ảo: ${shortenLabel(productName, 90)}`;
    const hook = claimedPctText
      ? isEn
        ? `Stop before buying ${ctaProductName} at a claimed ${claimedPctText} off. Rate checked current market offers.`
        : `Khoan mua ${ctaProductName} ghi giảm ${claimedPctText}. Rate đã kiểm tra giá thị trường hiện tại.`
      : isEn
        ? `Before clicking buy on ${ctaProductName}, check what Rate found in current market offers.`
        : `Trước khi chốt đơn ${ctaProductName}, xem nhanh dữ liệu thị trường hiện tại từ Rate.`;

    const priceBeatParts: string[] = [];
    if (priceText) {
      priceBeatParts.push(
        isEn
          ? `${sellerLabel} lists ${priceText}`
          : `${sellerLabel} đang bán ${priceText}`
      );
    }
    if (originalText) {
      priceBeatParts.push(
        isEn
          ? `marked down from ${originalText}`
          : `ghi giá gốc ${originalText}`
      );
    }
    if (medianText) {
      priceBeatParts.push(
        isEn
          ? `while market median is ${medianText}`
          : `trong khi trung vị thị trường là ${medianText}`
      );
    }
    if (markupPctText) {
      priceBeatParts.push(
        isEn
          ? `(original price is ${markupPctText} above median)`
          : `(giá gốc cao hơn trung vị ${markupPctText})`
      );
    }
    const priceBeat =
      priceBeatParts.length > 0
        ? `${priceBeatParts.join(', ')}.`
        : isEn
          ? `Rate flagged an inflated reference price on ${sellerLabel}.`
          : `Rate phát hiện giá gốc niêm yết bất thường tại ${sellerLabel}.`;

    const contextParts: string[] = [];
    if (offerCount !== null) {
      contextParts.push(
        isEn
          ? `Compared across ${offerCount} current offers.`
          : `So sánh trên ${offerCount} tin bán hiện tại.`
      );
    }
    if (isOfficialMall) {
      contextParts.push(
        isEn ? 'Seller is Official Mall.' : 'Cửa hàng thuộc Official Mall.'
      );
    }
    if (ratingSentence) {
      contextParts.push(ratingSentence);
    }
    const contextBeat =
      contextParts.length > 0
        ? contextParts.join(' ')
        : isEn
          ? 'Always verify the reference price against current market offers.'
          : 'Luôn đối chiếu giá gốc với mặt bằng giá hiện tại.';

    const cta = isEn
      ? `Check real market prices for ${ctaProductName} on Rate before you buy.`
      : `Kiểm tra giá thị trường thực của ${ctaProductName} trên Rate trước khi mua.`;

    const beats: AiDailyShortBeat[] = [
      makeBeat('0-5s', hook),
      makeBeat('5-16s', priceBeat),
      makeBeat('16-28s', contextBeat),
      makeBeat('28-38s', cta),
    ];

    return createScriptRecord({
      id,
      verdictType,
      durationSec: 38,
      title,
      hook,
      beats,
      cta,
      hashtags,
      productSlug,
      canonicalUrl,
      observedAt,
    });
  }

  const isLowestCurrent = verdict === 'lowest_current_price';
  const title = isEn
    ? isLowestCurrent
      ? `Lowest current price: ${shortenLabel(productName, 90)}`
      : `Real deal check: ${shortenLabel(productName, 90)}`
    : isLowestCurrent
      ? `Giá thấp nhất hiện tại: ${shortenLabel(productName, 90)}`
      : `Deal giảm thật: ${shortenLabel(productName, 90)}`;

  const hook = savingsPctText
    ? isEn
      ? isLowestCurrent
        ? `${ctaProductName} is at the lowest current market price, ${savingsPctText} below median.`
        : `${ctaProductName} is ${savingsPctText} below current market median.`
      : isLowestCurrent
        ? `${ctaProductName} đang có giá thấp nhất hiện tại, thấp hơn ${savingsPctText} so với trung vị.`
        : `${ctaProductName} đang thấp hơn ${savingsPctText} so với giá trung vị hiện tại.`
    : isEn
      ? `Real deal spotted on ${ctaProductName} in current market offers.`
      : `Phát hiện giá tốt cho ${ctaProductName} trên dữ liệu thị trường hiện tại.`;

  const priceBeatParts: string[] = [];
  if (priceText) {
    priceBeatParts.push(
      isEn
        ? `${priceText} at ${sellerLabel}`
        : `${priceText} tại ${sellerLabel}`
    );
  } else {
    priceBeatParts.push(
      isEn ? `Listed at ${sellerLabel}` : `Đang bán tại ${sellerLabel}`
    );
  }
  if (medianText) {
    priceBeatParts.push(
      isEn
        ? `vs current median ${medianText}`
        : `so với trung vị hiện tại ${medianText}`
    );
  }
  if (savingsPctText) {
    priceBeatParts.push(
      isEn ? `(-${savingsPctText})` : `(tiết kiệm ${savingsPctText})`
    );
  }
  const priceBeat = `${priceBeatParts.join(' ')}.`;

  const trustParts: string[] = [];
  if (offerCount !== null) {
    trustParts.push(
      isEn
        ? `Checked across ${offerCount} current offers.`
        : `Đối chiếu từ ${offerCount} tin bán hiện tại.`
    );
  }
  if (isOfficialMall) {
    trustParts.push(
      isEn ? 'Official Mall verified.' : 'Gian hàng Official Mall.'
    );
  }
  if (ratingSentence) {
    trustParts.push(ratingSentence);
  }
  const trustBeat =
    trustParts.length > 0
      ? trustParts.join(' ')
      : isEn
        ? 'Snapshot reflects current market offers only.'
        : 'Dữ liệu phản ánh các tin bán hiện tại trên thị trường.';

  const cta = isEn
    ? `Open ${ctaProductName} on Rate to compare live offers and ratings.`
    : `Mở ${ctaProductName} trên Rate để so sánh giá bán và đánh giá mới nhất.`;

  const beats: AiDailyShortBeat[] = [
    makeBeat('0-5s', hook),
    makeBeat('5-15s', priceBeat),
    makeBeat('15-26s', trustBeat),
    makeBeat('26-35s', cta),
  ];

  return createScriptRecord({
    id,
    verdictType,
    durationSec: 35,
    title,
    hook,
    beats,
    cta,
    hashtags,
    productSlug,
    canonicalUrl,
    observedAt,
  });
}

function buildSpreadScript(
  rawItem: unknown,
  locale: AiDigestLocale
): AiDailyShortScript | null {
  const record = safeReadPlainRecord(rawItem);
  if (!record) return null;

  const productSlug = sanitizeAiDigestText(
    safeReadProp(record, 'productSlug'),
    160
  );
  if (!productSlug) return null;

  const rawCategory = safeReadProp(record, 'categorySlug');
  const categorySlug =
    typeof rawCategory === 'string' && isCanonicalCategorySlug(rawCategory)
      ? rawCategory
      : undefined;
  const productName =
    sanitizeAiDigestText(safeReadProp(record, 'productName'), 100) ||
    productSlug;
  const ctaProductName = shortenLabel(productName, 75);
  const brand = sanitizeAiDigestText(safeReadProp(record, 'brand'), 40);
  const rawCurrency = safeReadProp(record, 'currency');
  const currency = normalizePriceCurrency(
    typeof rawCurrency === 'string' ? rawCurrency : undefined
  );
  const minPriceText = formatSafePrice(
    safeReadProp(record, 'minPrice'),
    currency,
    locale,
    categorySlug
  );
  const maxPriceText = formatSafePrice(
    safeReadProp(record, 'maxPrice'),
    currency,
    locale,
    categorySlug
  );
  const medianPriceText = formatSafePrice(
    safeReadProp(record, 'medianPrice'),
    currency,
    locale,
    categorySlug
  );
  const spreadPctText = formatSafePercent(
    safeReadProp(record, 'spreadPct'),
    locale
  );
  const platformCount = readPositiveInt(safeReadProp(record, 'platformCount'));
  const offerCount = readPositiveInt(safeReadProp(record, 'offerCount'));
  const cheapestPlatform = sanitizeAiDigestText(
    safeReadProp(record, 'cheapestPlatform'),
    40
  ).toLowerCase();
  const priciestPlatform = sanitizeAiDigestText(
    safeReadProp(record, 'priciestPlatform'),
    40
  ).toLowerCase();
  const fallbackPath = categorySlug
    ? `/${categorySlug}/${productSlug}`
    : '/deals';
  const canonicalUrl = toCanonicalRateUrl(
    safeReadProp(record, 'canonicalUrl'),
    fallbackPath
  );
  const observedAt = normalizeIsoTimestamp(safeReadProp(record, 'observedAt'));
  const rawId = sanitizeAiDigestText(safeReadProp(record, 'id'), 160);
  const id = rawId
    ? `short:price_check:${rawId}`
    : `short:price_check:${productSlug}`;
  const isEn = locale === 'en';
  const hashtags = buildHashtags('price_check', locale, categorySlug, brand);

  const title = isEn
    ? `Price check: ${shortenLabel(productName, 90)}`
    : `So sánh giá: ${shortenLabel(productName, 90)}`;

  const hook =
    spreadPctText && platformCount !== null
      ? isEn
        ? `Same ${ctaProductName}, ${spreadPctText} price gap across ${platformCount} platforms.`
        : `Cùng là ${ctaProductName} nhưng giá chênh ${spreadPctText} qua ${platformCount} sàn.`
      : isEn
        ? `Why you should price-check ${ctaProductName} across platforms first.`
        : `Lý do nên so sánh giá ${ctaProductName} giữa các sàn trước khi mua.`;

  const rangeParts: string[] = [];
  if (minPriceText) {
    rangeParts.push(
      cheapestPlatform
        ? isEn
          ? `Lowest: ${minPriceText} on ${cheapestPlatform}`
          : `Thấp nhất: ${minPriceText} tại ${cheapestPlatform}`
        : isEn
          ? `Lowest: ${minPriceText}`
          : `Thấp nhất: ${minPriceText}`
    );
  }
  if (maxPriceText) {
    rangeParts.push(
      priciestPlatform
        ? isEn
          ? `Highest: ${maxPriceText} on ${priciestPlatform}`
          : `Cao nhất: ${maxPriceText} tại ${priciestPlatform}`
        : isEn
          ? `Highest: ${maxPriceText}`
          : `Cao nhất: ${maxPriceText}`
    );
  }
  if (medianPriceText) {
    rangeParts.push(
      isEn ? `Median: ${medianPriceText}` : `Trung vị: ${medianPriceText}`
    );
  }
  const rangeBeat =
    rangeParts.length > 0
      ? `${rangeParts.join('. ')}.`
      : offerCount !== null
        ? isEn
          ? `Rate tracked ${offerCount} current offers for ${productName}.`
          : `Rate đang theo dõi ${offerCount} tin bán hiện tại của ${productName}.`
        : isEn
          ? `Rate compares current listings side by side.`
          : `Rate đối chiếu các tin bán hiện tại cạnh nhau.`;

  const cta = isEn
    ? `Compare live offers for ${ctaProductName} on Rate before picking a store.`
    : `So sánh giá bán thực tế của ${ctaProductName} trên Rate trước khi chọn nơi mua.`;

  const beats: AiDailyShortBeat[] = [
    makeBeat('0-5s', hook),
    makeBeat('5-22s', rangeBeat),
    makeBeat('22-32s', cta),
  ];

  return createScriptRecord({
    id,
    verdictType: 'price_check',
    durationSec: 32,
    title,
    hook,
    beats,
    cta,
    hashtags,
    productSlug,
    canonicalUrl,
    observedAt,
  });
}

function collectDenseOwnItems(rawList: unknown, maxScan: number): unknown[] {
  if (!safeIsArray(rawList)) return [];
  const out: unknown[] = [];
  const bound = Math.min(rawList.length, maxScan);
  for (let i = 0; i < bound; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(rawList, i)) continue;
    out.push(rawList[i]);
  }
  return out;
}

/**
 * Deterministically transforms an `AiDigestPayload` into a ready-to-publish
 * daily short-form video/post script pack (`format: "shorts"`).
 *
 * All copy enforces Rate hard rules: brand name `Rate` (never `rate.vn` in
 * prose), strictly 5-star ratings (`★`, never `/10`), ASCII `-` hyphens only,
 * bounded string lengths, and 100% grounding in live payload fields.
 */
export function buildAiDailyShortsPack(
  payload: AiDigestPayload,
  options: BuildAiDailyShortsOptions = {}
): AiDailyShortsPack {
  const safePayload = safeReadPlainRecord(payload);
  const safeOptions = safeReadPlainRecord(options);

  const rawLocale = safePayload ? safeReadProp(safePayload, 'locale') : 'vi';
  const locale: AiDigestLocale = rawLocale === 'en' ? 'en' : 'vi';

  const rawLimit = safePayload ? safeReadProp(safePayload, 'limit') : undefined;
  const payloadLimit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit)
      ? rawLimit
      : AI_DIGEST_MAX_LIMIT;
  const maxScripts = clampMaxScripts(
    safeOptions && safeReadProp(safeOptions, 'maxScripts') !== undefined
      ? safeReadProp(safeOptions, 'maxScripts')
      : payloadLimit
  );

  const generatedAt = safePayload
    ? normalizeIsoTimestamp(safeReadProp(safePayload, 'generatedAt'))
    : null;
  const rawCategory = safePayload
    ? safeReadProp(safePayload, 'category')
    : null;
  const fallbackCanonical =
    typeof rawCategory === 'string' && isCanonicalCategorySlug(rawCategory)
      ? `/deals?cat=${encodeURIComponent(rawCategory)}`
      : '/deals';
  const canonicalUrl = toCanonicalRateUrl(
    safePayload ? safeReadProp(safePayload, 'canonicalUrl') : undefined,
    fallbackCanonical
  );

  const traps = safePayload
    ? collectDenseOwnItems(
        safeReadProp(safePayload, 'fakeSaleTraps'),
        MAX_ITEM_SCAN
      )
    : [];
  const deals = safePayload
    ? collectDenseOwnItems(
        safeReadProp(safePayload, 'genuineDeals'),
        MAX_ITEM_SCAN
      )
    : [];
  const spreads = safePayload
    ? collectDenseOwnItems(
        safeReadProp(safePayload, 'priceSpreadLeaders'),
        MAX_ITEM_SCAN
      )
    : [];

  const scripts: AiDailyShortScript[] = [];
  const maxLen = Math.max(traps.length, deals.length, spreads.length);

  for (let i = 0; i < maxLen && scripts.length < maxScripts; i += 1) {
    if (i < traps.length && scripts.length < maxScripts) {
      const built = buildDealScript(
        traps[i] as AiDigestDealItem,
        locale,
        'fake_sale_alert'
      );
      if (built) scripts.push(built);
    }
    if (i < deals.length && scripts.length < maxScripts) {
      const built = buildDealScript(
        deals[i] as AiDigestDealItem,
        locale,
        'real_deal'
      );
      if (built) scripts.push(built);
    }
    if (i < spreads.length && scripts.length < maxScripts) {
      const built = buildSpreadScript(spreads[i] as AiDigestSpreadItem, locale);
      if (built) scripts.push(built);
    }
  }

  const pack = Object.create(null) as AiDailyShortsPack;
  setOwnProperty(pack, 'schemaVersion', AI_DAILY_SHORTS_SCHEMA_VERSION);
  setOwnProperty(pack, 'format', AI_DAILY_SHORTS_FORMAT);
  setOwnProperty(pack, 'locale', locale);
  setOwnProperty(pack, 'generatedAt', generatedAt);
  setOwnProperty(pack, 'ratingScale', '5-star');
  setOwnProperty(pack, 'comparisonScope', AI_DIGEST_COMPARISON_SCOPE);
  setOwnProperty(pack, 'canonicalUrl', canonicalUrl);
  setOwnProperty(pack, 'scripts', scripts);
  return pack;
}
