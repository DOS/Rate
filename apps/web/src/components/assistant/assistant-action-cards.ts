import { isCanonicalTrayCategorySlug } from '@/components/compare/compare-tray';
import {
  MAX_VALID_VND_PRICE,
  isNonRetailCategoryOrEntity,
} from '@/lib/category-entity-slugs';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  isPlainRecord,
  parseSafeDecimalNumber,
  readSafeOwnProp,
  safeExternalHttpUrl,
  safeIsArray,
  sanitizeInlineText,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import { reviewRiskScoreOrNull } from '@/lib/merchant-risk-score';
import { resolveMarketplaceAverageRating5 } from '@/lib/rating-score-resolvers';
import { parseVerifiedObservedAtIso } from './assistant-citation-freshness';

export type AssistantActionLocale = 'vi' | 'en';

export type SupportedEcommercePlatformId =
  | 'shopee'
  | 'lazada'
  | 'tiki'
  | 'tiktok'
  | 'cellphones'
  | 'tgdd'
  | 'dienmayxanh'
  | 'topzone'
  | 'fptshop'
  | 'hoangha'
  | 'didongviet'
  | 'phongvu'
  | 'gearvn'
  | 'nguyenkim'
  | 'shopdunk'
  | 'hacom'
  | 'clickbuy'
  | 'viettelstore'
  | 'pico'
  | 'mediamart'
  | 'memoryzone'
  | 'anphatpc';

export interface SupportedPlatformEntry {
  readonly id: SupportedEcommercePlatformId;
  readonly domain: string;
  readonly displayName: string;
}

/**
 * Exact 22 Vietnamese e-commerce & retail platforms supported by Rate
 * (client-safe mirror of `server/rate/extension.ts`).
 */
export const SUPPORTED_ECOMMERCE_PLATFORMS: readonly SupportedPlatformEntry[] =
  [
    { id: 'shopee', domain: 'shopee.vn', displayName: 'Shopee VN' },
    { id: 'lazada', domain: 'lazada.vn', displayName: 'Lazada VN' },
    { id: 'tiki', domain: 'tiki.vn', displayName: 'Tiki' },
    { id: 'tiktok', domain: 'tiktok.com', displayName: 'TikTok Shop VN' },
    {
      id: 'cellphones',
      domain: 'cellphones.com.vn',
      displayName: 'CellphoneS',
    },
    {
      id: 'tgdd',
      domain: 'thegioididong.com',
      displayName: 'Thế Giới Di Động',
    },
    {
      id: 'dienmayxanh',
      domain: 'dienmayxanh.com',
      displayName: 'Điện Máy Xanh',
    },
    { id: 'topzone', domain: 'topzone.vn', displayName: 'TopZone' },
    { id: 'fptshop', domain: 'fptshop.com.vn', displayName: 'FPT Shop' },
    {
      id: 'hoangha',
      domain: 'hoanghamobile.com',
      displayName: 'Hoàng Hà Mobile',
    },
    {
      id: 'didongviet',
      domain: 'didongviet.vn',
      displayName: 'Di Động Việt',
    },
    { id: 'phongvu', domain: 'phongvu.vn', displayName: 'Phong Vũ' },
    { id: 'gearvn', domain: 'gearvn.com', displayName: 'GearVN' },
    { id: 'nguyenkim', domain: 'nguyenkim.com', displayName: 'Nguyễn Kim' },
    { id: 'shopdunk', domain: 'shopdunk.com', displayName: 'ShopDunk' },
    { id: 'hacom', domain: 'hacom.vn', displayName: 'HACOM' },
    { id: 'clickbuy', domain: 'clickbuy.com.vn', displayName: 'Clickbuy' },
    {
      id: 'viettelstore',
      domain: 'viettelstore.vn',
      displayName: 'Viettel Store',
    },
    { id: 'pico', domain: 'pico.vn', displayName: 'Pico' },
    { id: 'mediamart', domain: 'mediamart.vn', displayName: 'MediaMart' },
    {
      id: 'memoryzone',
      domain: 'memoryzone.com.vn',
      displayName: 'MemoryZone',
    },
    {
      id: 'anphatpc',
      domain: 'anphatpc.com.vn',
      displayName: 'An Phát Computer',
    },
  ] as const;

export type AssistantDealBadgeKind =
  'genuine_all_time_low' | 'best_market_deal' | 'inflated_fake_sale';

export type InspectVerdictCode =
  | 'genuine_deal'
  | 'fair_market_price'
  | 'above_market'
  | 'inflated_fake_sale'
  | 'insufficient_data'
  | 'accessory_skip';

export type AssistantBadgeTone = 'good' | 'warn' | 'bad' | 'info' | 'unknown';

export interface AssistantActionCardCopy {
  readonly compareLabel: string;
  readonly compareAddedLabel: string;
  readonly compareLimitLabel: string;
  readonly aiHuntLabel: string;
  readonly aiHuntWatchedLabel: string;
  readonly inspectLabel: string;
  readonly genuineAllTimeLowBadge: string;
  readonly bestMarketDealBadge: string;
  readonly fakeSaleBadge: string;
  readonly fairPriceBadge: string;
  readonly aboveMarketBadge: string;
  readonly insufficientDataBadge: string;
  readonly accessorySkipBadge: string;
  readonly lowestPriceLabel: string;
  readonly urlAuditChipLabel: string;
  readonly urlAuditLoadingLabel: string;
  readonly urlAuditErrorLabel: string;
  readonly urlAuditOpenFullLabel: string;
  readonly urlAuditDismissAria: string;
  readonly urlAuditTitle: string;
  readonly urlAuditMerchantTrustLabel: string;
  readonly urlAuditPriceLabel: string;
  readonly urlAuditMarketFloorLabel: string;
  readonly urlAuditMarketMedianLabel: string;
  readonly urlAuditNoMatchLabel: string;
  readonly urlAuditUnknownTrustLabel: string;
  readonly urlAuditHighRiskLabel: string;
  readonly urlAuditCautionLabel: string;
  readonly urlAuditTrustedLabel: string;
  readonly auditCardAriaLabel: string;
  readonly claimedDiscountPrefix: string;
  readonly bowTriggerLabel: string;
  readonly bowLoadingLabel: string;
  readonly bowErrorLabel: string;
  readonly bowVerdictBuyNow: string;
  readonly bowVerdictGoodPrice: string;
  readonly bowVerdictWait: string;
  readonly bowVerdictAvoid: string;
  readonly bowVerdictInsufficient: string;
  readonly bowConfidenceLabel: string;
  readonly bowConfidenceHigh: string;
  readonly bowConfidenceMedium: string;
  readonly bowConfidenceLow: string;
  readonly bowTargetPriceLabel: string;
  readonly bowWatchBtnLabel: string;
  readonly bowWatchingLabel: string;
  readonly bowWatchFailedLabel: string;
  readonly bowCardAriaLabel: string;
  readonly bowDismissAria: string;
}

const VI_COPY: AssistantActionCardCopy = {
  compareLabel: 'So sánh',
  compareAddedLabel: 'Đã thêm',
  compareLimitLabel: 'Đầy khay',
  aiHuntLabel: 'Săn giá AI',
  aiHuntWatchedLabel: 'Đang săn',
  inspectLabel: 'Kiểm tra link',
  genuineAllTimeLowBadge: 'Đáy lịch sử',
  bestMarketDealBadge: 'Deal thật',
  fakeSaleBadge: 'Giảm giá ảo',
  fairPriceBadge: 'Giá hợp lý',
  aboveMarketBadge: 'Cao hơn thị trường',
  insufficientDataBadge: 'Cần thêm dữ liệu',
  accessorySkipBadge: 'Phụ kiện',
  lowestPriceLabel: 'Giá thấp nhất',
  urlAuditChipLabel: 'Kiểm tra link',
  urlAuditLoadingLabel: 'Đang kiểm tra link...',
  urlAuditErrorLabel:
    'Chưa thể kiểm tra link này. Bạn có thể mở trang Kiểm tra đầy đủ.',
  urlAuditOpenFullLabel: 'Mở Kiểm tra đầy đủ',
  urlAuditDismissAria: 'Đóng bản kiểm tra nhanh',
  urlAuditTitle: 'Kiểm tra nhanh Rate',
  urlAuditMerchantTrustLabel: 'Uy tín shop',
  urlAuditPriceLabel: 'Giá ghi nhận',
  urlAuditMarketFloorLabel: 'Giá sàn thị trường',
  urlAuditMarketMedianLabel: 'Trung vị thị trường',
  urlAuditNoMatchLabel: 'Chưa có dữ liệu khớp trong kho Rate.',
  urlAuditUnknownTrustLabel: 'Chưa có điểm uy tín',
  urlAuditHighRiskLabel: 'Rủi ro cao',
  urlAuditCautionLabel: 'Cần lưu ý',
  urlAuditTrustedLabel: 'Đáng tin cậy',
  auditCardAriaLabel: 'Kết quả kiểm tra nhanh từ Rate',
  claimedDiscountPrefix: 'Giảm ảo ghi nhận',
  bowTriggerLabel: 'Mua hay chờ',
  bowLoadingLabel: 'Đang phân tích...',
  bowErrorLabel: 'Chưa thể phân tích thời điểm mua lúc này.',
  bowVerdictBuyNow: 'Mua ngay',
  bowVerdictGoodPrice: 'Giá tốt',
  bowVerdictWait: 'Chờ giảm',
  bowVerdictAvoid: 'Tránh giá ảo',
  bowVerdictInsufficient: 'Cần thêm dữ liệu',
  bowConfidenceLabel: 'Độ tin cậy',
  bowConfidenceHigh: 'Cao',
  bowConfidenceMedium: 'Trung bình',
  bowConfidenceLow: 'Thấp',
  bowTargetPriceLabel: 'Giá mục tiêu',
  bowWatchBtnLabel: 'Canh giá này',
  bowWatchingLabel: 'Đang canh giá',
  bowWatchFailedLabel:
    'Không thể lưu vào danh sách theo dõi. Vui lòng thử lại.',
  bowCardAriaLabel: 'Phân tích Mua hay chờ từ Rate',
  bowDismissAria: 'Ẩn phân tích Mua hay chờ',
};

const EN_COPY: AssistantActionCardCopy = {
  compareLabel: 'Compare',
  compareAddedLabel: 'Added',
  compareLimitLabel: 'Tray full',
  aiHuntLabel: 'AI Hunt',
  aiHuntWatchedLabel: 'Hunting',
  inspectLabel: 'Inspect',
  genuineAllTimeLowBadge: 'All-time low',
  bestMarketDealBadge: 'Genuine deal',
  fakeSaleBadge: 'Fake sale',
  fairPriceBadge: 'Fair price',
  aboveMarketBadge: 'Above market',
  insufficientDataBadge: 'Limited data',
  accessorySkipBadge: 'Accessory',
  lowestPriceLabel: 'Lowest verified',
  urlAuditChipLabel: 'Inspect link',
  urlAuditLoadingLabel: 'Auditing link...',
  urlAuditErrorLabel:
    'Unable to audit this link right now. Open full Inspect instead.',
  urlAuditOpenFullLabel: 'Open full Inspect',
  urlAuditDismissAria: 'Dismiss quick audit',
  urlAuditTitle: 'Rate quick audit',
  urlAuditMerchantTrustLabel: 'Merchant trust',
  urlAuditPriceLabel: 'Observed price',
  urlAuditMarketFloorLabel: 'Market floor',
  urlAuditMarketMedianLabel: 'Market median',
  urlAuditNoMatchLabel: 'No matching listing found in Rate yet.',
  urlAuditUnknownTrustLabel: 'Trust score unavailable',
  urlAuditHighRiskLabel: 'High risk',
  urlAuditCautionLabel: 'Use caution',
  urlAuditTrustedLabel: 'Trusted',
  auditCardAriaLabel: 'Rate quick link audit result',
  claimedDiscountPrefix: 'Claimed discount',
  bowTriggerLabel: 'Buy or wait',
  bowLoadingLabel: 'Checking timing...',
  bowErrorLabel: 'Unable to check buy timing right now.',
  bowVerdictBuyNow: 'Buy now',
  bowVerdictGoodPrice: 'Good price',
  bowVerdictWait: 'Wait for drop',
  bowVerdictAvoid: 'Avoid inflated',
  bowVerdictInsufficient: 'Limited data',
  bowConfidenceLabel: 'Confidence',
  bowConfidenceHigh: 'High',
  bowConfidenceMedium: 'Medium',
  bowConfidenceLow: 'Low',
  bowTargetPriceLabel: 'Target price',
  bowWatchBtnLabel: 'Watch target',
  bowWatchingLabel: 'Watching',
  bowWatchFailedLabel: 'Could not save to watchlist. Please try again.',
  bowCardAriaLabel: 'Rate Buy-or-Wait advice',
  bowDismissAria: 'Hide Buy-or-Wait advice',
};

export function normalizeAssistantActionLocale(
  locale: unknown
): AssistantActionLocale {
  if (typeof locale !== 'string') return 'vi';
  const base = locale.trim().toLowerCase().split(/[-_]/, 1)[0];
  return base === 'en' ? 'en' : 'vi';
}

export function getAssistantActionCardCopy(
  locale: unknown
): AssistantActionCardCopy {
  return normalizeAssistantActionLocale(locale) === 'en' ? EN_COPY : VI_COPY;
}

export interface AssistantActionCardData {
  readonly slug: string;
  readonly name: string;
  readonly categorySlug: string;
  readonly href: string;
  readonly canonicalUrl: string;
  readonly variantKey?: string;
  readonly buyerRating5: number | null;
  readonly reviewCount: number | null;
  readonly expertScore10: number | null;
  readonly isAutomatedBenchmark: boolean;
  readonly lowestPriceVnd: number | null;
  readonly currency: 'VND' | 'PCT';
  readonly dealBadge: AssistantDealBadgeKind | null;
  readonly observedAtIso: string | null;
  readonly inspectHref: string;
}

export interface DetectedInspectableUrl {
  readonly url: string;
  readonly platform: SupportedEcommercePlatformId;
  readonly displayName: string;
  readonly hostname: string;
  readonly inspectHref: string;
}

export interface InspectMiniAuditResult {
  readonly canonicalUrl: string;
  readonly inspectHref: string;
  readonly platform: SupportedEcommercePlatformId | null;
  readonly platformDisplayName: string | null;
  readonly matched: boolean;
  readonly title: string;
  readonly productHref: string | null;
  readonly verdict: InspectVerdictCode;
  readonly verdictTone: Exclude<AssistantBadgeTone, 'unknown'>;
  readonly verdictLabel: string;
  readonly observedPrice: number | null;
  readonly marketMinPrice: number | null;
  readonly marketMedianPrice: number | null;
  readonly currency: 'VND' | 'PCT';
  readonly claimedDiscountPct: number | null;
  readonly merchantName: string | null;
  readonly merchantTrustScore: number | null;
  readonly merchantRiskTone: AssistantBadgeTone;
  readonly merchantRiskLabel: string;
  readonly buyerRating5: number | null;
  readonly reviewCount: number | null;
  readonly expertScore10: number | null;
  readonly isAutomatedBenchmark: boolean;
  readonly observedAtIso: string | null;
}

const MAX_URL_SCAN_CHARS = 2_000;
const MAX_CANONICAL_URL_CHARS = 500;
const MAX_REVIEW_COUNT = 10_000_000;
const RATE_CANONICAL_ORIGIN = 'https://rate.vn';
const SAFE_SLUG_CHARS_RE = /^[a-z0-9][a-z0-9._-]{0,159}$/i;
const SAFE_VARIANT_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

function normalizeCatalogSlug(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  if (HAS_CONTROL_CHAR_RE.test(raw) || HAS_LONE_SURROGATE_RE.test(raw)) {
    return '';
  }
  const trimmed = raw.trim().toLowerCase();
  if (
    !trimmed ||
    !SAFE_SLUG_CHARS_RE.test(trimmed) ||
    trimmed.includes('..') ||
    trimmed.endsWith('.') ||
    UNSAFE_OBJECT_KEYS.has(trimmed)
  ) {
    return '';
  }
  return trimmed;
}
const HTTPS_CANDIDATE_RE = /https:\/\/[^\s<>()"'[\]`]+/gi;
const DISALLOWED_SCHEME_RE =
  /(?:^|[\s"'(<])(?:javascript|data|vbscript|file|ftp|blob):/i;
const VALID_VERDICT_CODES: ReadonlySet<InspectVerdictCode> = new Set([
  'genuine_deal',
  'fair_market_price',
  'above_market',
  'inflated_fake_sale',
  'insufficient_data',
  'accessory_skip',
]);

function normalizeDealBadge(raw: unknown): AssistantDealBadgeKind | null {
  if (typeof raw !== 'string') return null;
  const norm = raw.trim().toLowerCase();
  if (norm === 'genuine_all_time_low' || norm === 'all_time_low') {
    return 'genuine_all_time_low';
  }
  if (norm === 'best_market_deal' || norm === 'genuine_deal') {
    return 'best_market_deal';
  }
  if (norm === 'inflated_fake_sale' || norm === 'fake_sale') {
    return 'inflated_fake_sale';
  }
  return null;
}

function readBuyerRating5(record: Record<string, unknown>): number | null {
  for (const key of [
    'bayesian_rating_5',
    'buyerRating5',
    'buyerRating',
    'buyer_rating',
    'rating_score',
    'user_rating_weighted',
    'user_rating',
    'rating_5',
    'rating',
  ]) {
    const num = parseSafeDecimalNumber(readSafeOwnProp(record, key));
    if (num !== null && num > 0 && num <= 5) {
      return num;
    }
  }
  const avgRaw =
    readSafeOwnProp(record, 'average_rating') ??
    readSafeOwnProp(record, 'avg_rating');
  const avgNum = parseSafeDecimalNumber(avgRaw);
  if (avgNum !== null) {
    const safeAvg = resolveMarketplaceAverageRating5({
      average_rating: avgNum,
      total_reviews: readSafeOwnProp(record, 'total_reviews') as
        number | string | null | undefined,
      authentic_review_count: readSafeOwnProp(
        record,
        'authentic_review_count'
      ) as number | string | null | undefined,
    });
    if (safeAvg > 0 && safeAvg <= 5) {
      return safeAvg;
    }
  }
  return null;
}

function readReviewCount(record: Record<string, unknown>): number | null {
  for (const key of [
    'authentic_review_count',
    'reviewCount',
    'review_count',
    'reviews_count',
    'total_reviews',
  ]) {
    const num = parseSafeDecimalNumber(readSafeOwnProp(record, key));
    if (num !== null && num >= 0 && num <= MAX_REVIEW_COUNT) {
      return Math.round(num);
    }
  }
  return null;
}

function readExpertScore10(record: Record<string, unknown>): number | null {
  for (const key of [
    'expertScore10',
    'expert_score_10',
    'expert_rating_10',
    'expertRating10',
  ]) {
    const num = parseSafeDecimalNumber(readSafeOwnProp(record, key));
    if (num !== null && num > 0 && num <= 10) {
      return num;
    }
  }
  // Client-safe mirror of `scaleCompareExpertRating5` in `rate-domain.ts`
  // (avoids pulling the monolith into 'use client' bundles). Preserve raw
  // precision so `ExpertStarRating` performs the single final rounding.
  const rawExpert = parseSafeDecimalNumber(
    readSafeOwnProp(record, 'expert_rating')
  );
  if (rawExpert !== null && rawExpert > 0 && rawExpert <= 100) {
    const scaled10 =
      rawExpert > 10
        ? rawExpert / 10
        : rawExpert > 5
          ? rawExpert
          : rawExpert * 2;
    if (Number.isFinite(scaled10) && scaled10 > 0 && scaled10 <= 10) {
      return scaled10;
    }
  }
  return null;
}

function readIsAutomatedBenchmark(record: Record<string, unknown>): boolean {
  const origin =
    readSafeOwnProp(record, 'expertScoreOrigin') ??
    readSafeOwnProp(record, 'expert_score_origin');
  return typeof origin === 'string' && origin.trim() === 'automated_benchmark';
}

function readCurrency(record: Record<string, unknown>): 'VND' | 'PCT' {
  const raw = readSafeOwnProp(record, 'currency');
  return typeof raw === 'string' && raw.trim().toUpperCase() === 'PCT'
    ? 'PCT'
    : 'VND';
}

function readBoundedPrice(
  record: Record<string, unknown>,
  keys: readonly string[],
  currency: 'VND' | 'PCT'
): number | null {
  if (readSafeOwnProp(record, 'is_bait_price') === true) {
    return null;
  }
  const max = currency === 'PCT' ? 100 : MAX_VALID_VND_PRICE;
  for (const key of keys) {
    const num = parseSafeDecimalNumber(readSafeOwnProp(record, key));
    if (num !== null && num > 0 && num <= max) {
      return currency === 'PCT' ? Math.round(num * 100) / 100 : Math.round(num);
    }
  }
  return null;
}

function readDealBadge(
  record: Record<string, unknown>
): AssistantDealBadgeKind | null {
  for (const key of [
    'dealBadge',
    'deal_badge',
    'price_verdict',
    'priceVerdict',
    'verdict',
  ]) {
    const raw = readSafeOwnProp(record, key);
    const direct = normalizeDealBadge(raw);
    if (direct) return direct;
    if (isPlainRecord(raw)) {
      const nested = normalizeDealBadge(readSafeOwnProp(raw, 'verdict'));
      if (nested) return nested;
    }
  }
  if (readSafeOwnProp(record, 'is_fake_sale') === true) {
    return 'inflated_fake_sale';
  }
  if (readSafeOwnProp(record, 'is_genuine_deal') === true) {
    return 'best_market_deal';
  }
  return null;
}

function readObservedAt(record: Record<string, unknown>): string | null {
  for (const key of [
    'observed_at',
    'price_observed_at',
    'observedAt',
    'priceObservedAt',
  ]) {
    const valid = parseVerifiedObservedAtIso(readSafeOwnProp(record, key));
    if (valid) return valid;
  }
  return null;
}

function sanitizeInternalHref(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (HAS_CONTROL_CHAR_RE.test(raw) || HAS_LONE_SURROGATE_RE.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    trimmed.length > 360
  ) {
    return null;
  }
  return trimmed;
}

function sanitizeSafeHttpsUrl(raw: unknown): string | null {
  const safe = safeExternalHttpUrl(raw, MAX_CANONICAL_URL_CHARS);
  if (!safe) return null;
  try {
    const parsed = new URL(safe);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.port !== '' && parsed.port !== '443') return null;
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

function matchSupportedPlatform(
  hostname: string
): SupportedPlatformEntry | null {
  const host = hostname.toLowerCase().replace(/\.+$/, '');
  for (let i = 0; i < SUPPORTED_ECOMMERCE_PLATFORMS.length; i += 1) {
    const entry = SUPPORTED_ECOMMERCE_PLATFORMS[i]!;
    if (host === entry.domain || host.endsWith(`.${entry.domain}`)) {
      return entry;
    }
  }
  return null;
}

/**
 * Strictly detects and canonicalizes an HTTPS URL from Rate's 22 supported
 * Vietnamese e-commerce/retail platforms pasted into the assistant composer.
 * Rejects non-HTTPS schemes, credentials, private IPs, IPv6, custom ports,
 * control chars, lone surrogates, and non-marketplace domains.
 */
export function detectInspectableEcommerceUrl(
  input: unknown
): DetectedInspectableUrl | null {
  if (typeof input !== 'string') return null;
  if (
    input.length === 0 ||
    input.length > MAX_URL_SCAN_CHARS ||
    HAS_CONTROL_CHAR_RE.test(input) ||
    HAS_LONE_SURROGATE_RE.test(input)
  ) {
    return null;
  }
  const trimmed = input.trim();
  if (!trimmed || DISALLOWED_SCHEME_RE.test(trimmed)) {
    return null;
  }

  const candidates: string[] = [];
  if (trimmed.startsWith('https://') && !/\s/.test(trimmed)) {
    candidates.push(trimmed);
  } else {
    const matches = trimmed.match(HTTPS_CANDIDATE_RE);
    if (matches) {
      const limit = Math.min(matches.length, 4);
      for (let i = 0; i < limit; i += 1) {
        const cleaned = matches[i]!.replace(/[).,;:!?]+$/, '');
        if (cleaned) candidates.push(cleaned);
      }
    }
  }

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    const safeUrl = safeExternalHttpUrl(candidate, MAX_CANONICAL_URL_CHARS);
    if (!safeUrl) continue;
    let parsed: URL;
    try {
      parsed = new URL(safeUrl);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'https:') continue;
    if (parsed.username !== '' || parsed.password !== '') continue;
    if (parsed.port !== '' && parsed.port !== '443') continue;
    const platform = matchSupportedPlatform(parsed.hostname);
    if (!platform) continue;
    const canonicalUrl = `${parsed.origin}${parsed.pathname}`;
    if (canonicalUrl.length > MAX_CANONICAL_URL_CHARS) continue;
    return {
      url: canonicalUrl,
      platform: platform.id,
      displayName: platform.displayName,
      hostname: parsed.hostname.toLowerCase(),
      inspectHref: `/inspect?q=${encodeURIComponent(canonicalUrl)}`,
    };
  }

  return null;
}

/**
 * Safely extracts compact action-card display data from a cited catalog item
 * and optional structured metadata records (prototype-safe, bounded, 5-star scale).
 */
export function extractAssistantActionCardData(
  item: unknown,
  metaList?: readonly unknown[] | null
): AssistantActionCardData | null {
  if (!isPlainRecord(item)) return null;

  const slug = normalizeCatalogSlug(readSafeOwnProp(item, 'slug'));
  if (!slug) return null;

  const rawCategory = readSafeOwnProp(item, 'categorySlug');
  const categorySlug =
    typeof rawCategory === 'string' && isCanonicalTrayCategorySlug(rawCategory)
      ? rawCategory
      : normalizeCatalogSlug(rawCategory);
  if (!categorySlug) return null;

  const rawVariant = readSafeOwnProp(item, 'variantKey');
  const variantKey =
    typeof rawVariant === 'string' &&
    SAFE_VARIANT_KEY_RE.test(rawVariant.trim())
      ? rawVariant.trim().toLowerCase()
      : undefined;

  const fallbackHref = variantKey
    ? `/${categorySlug}/${slug}?v=${encodeURIComponent(variantKey)}`
    : `/${categorySlug}/${slug}`;
  const href =
    sanitizeInternalHref(readSafeOwnProp(item, 'href')) ?? fallbackHref;

  const name =
    sanitizeInlineText(readSafeOwnProp(item, 'name'), 140, true) || slug;

  // Match structured metadata entries strictly scoped to the same slug + variantKey.
  const matchedMeta: Record<string, unknown>[] = [];
  if (safeIsArray(metaList)) {
    const limit = Math.min(metaList.length, 32);
    for (let i = 0; i < limit; i += 1) {
      const entry = metaList[i];
      if (!isPlainRecord(entry)) continue;
      const entrySlugRaw = readSafeOwnProp(entry, 'slug');
      const entrySlug =
        typeof entrySlugRaw === 'string'
          ? entrySlugRaw.trim().toLowerCase()
          : '';
      if (entrySlug !== slug) continue;
      const entryVarRaw = readSafeOwnProp(entry, 'variantKey');
      const entryVar =
        typeof entryVarRaw === 'string' &&
        SAFE_VARIANT_KEY_RE.test(entryVarRaw.trim())
          ? entryVarRaw.trim().toLowerCase()
          : undefined;
      if (variantKey) {
        if (entryVar !== variantKey) continue;
      } else if (entryVar) {
        continue;
      }
      matchedMeta.push(entry);
    }
  }

  const sources: Record<string, unknown>[] = [item, ...matchedMeta];

  let currency: 'VND' | 'PCT' = categorySlug === 'bank-savings' ? 'PCT' : 'VND';
  let buyerRating5: number | null = null;
  let reviewCount: number | null = null;
  let expertScore10: number | null = null;
  let isAutomatedBenchmark = false;
  let lowestPriceVnd: number | null = null;
  let dealBadge: AssistantDealBadgeKind | null = null;
  let observedAtIso: string | null = null;
  let canonicalUrl: string | null = null;

  for (let i = 0; i < sources.length; i += 1) {
    const src = sources[i]!;
    if (readCurrency(src) === 'PCT') {
      currency = 'PCT';
    }
    if (buyerRating5 === null) buyerRating5 = readBuyerRating5(src);
    if (reviewCount === null) reviewCount = readReviewCount(src);
    if (expertScore10 === null) expertScore10 = readExpertScore10(src);
    if (!isAutomatedBenchmark && readIsAutomatedBenchmark(src)) {
      isAutomatedBenchmark = true;
    }
    if (dealBadge === null) dealBadge = readDealBadge(src);
    if (observedAtIso === null) observedAtIso = readObservedAt(src);
    if (canonicalUrl === null) {
      const candidateUrl = readSafeOwnProp(src, 'canonical_citation_url');
      canonicalUrl = sanitizeSafeHttpsUrl(candidateUrl);
    }
  }

  for (let i = 0; i < sources.length; i += 1) {
    const src = sources[i]!;
    if (lowestPriceVnd === null) {
      lowestPriceVnd = readBoundedPrice(
        src,
        [
          'verified_min_price_vnd',
          'lowestPriceVnd',
          'lowestPrice',
          'lowest_price',
          'min_price',
          'price_current',
          'price',
        ],
        currency
      );
    }
  }

  const safeCanonicalUrl = canonicalUrl ?? `${RATE_CANONICAL_ORIGIN}${href}`;

  return {
    slug,
    name,
    categorySlug,
    href,
    canonicalUrl: safeCanonicalUrl,
    ...(variantKey ? { variantKey } : {}),
    buyerRating5,
    reviewCount,
    expertScore10,
    isAutomatedBenchmark,
    lowestPriceVnd,
    currency,
    dealBadge,
    observedAtIso,
    inspectHref: `/inspect?q=${encodeURIComponent(safeCanonicalUrl)}`,
  };
}

function resolveVerdictDisplay(
  verdict: InspectVerdictCode,
  copy: AssistantActionCardCopy
): {
  readonly tone: Exclude<AssistantBadgeTone, 'unknown'>;
  readonly label: string;
} {
  switch (verdict) {
    case 'genuine_deal':
      return { tone: 'good', label: copy.bestMarketDealBadge };
    case 'inflated_fake_sale':
      return { tone: 'bad', label: copy.fakeSaleBadge };
    case 'above_market':
      return { tone: 'warn', label: copy.aboveMarketBadge };
    case 'fair_market_price':
      return { tone: 'info', label: copy.fairPriceBadge };
    case 'accessory_skip':
      return { tone: 'info', label: copy.accessorySkipBadge };
    case 'insufficient_data':
    default:
      return { tone: 'info', label: copy.insufficientDataBadge };
  }
}

function resolveMerchantRisk(
  merchantProfile: Record<string, unknown> | null,
  copy: AssistantActionCardCopy
): {
  readonly trustScore: number | null;
  readonly tone: AssistantBadgeTone;
  readonly label: string;
} {
  if (!merchantProfile) {
    return {
      trustScore: null,
      tone: 'unknown',
      label: copy.urlAuditUnknownTrustLabel,
    };
  }
  const rawTrust = parseSafeDecimalNumber(
    readSafeOwnProp(merchantProfile, 'trust_score')
  );
  const trustScore =
    rawTrust !== null && rawTrust >= 0 && rawTrust <= 100
      ? Math.round(rawTrust)
      : null;

  // Public `/api/v1/rate/inspect` payloads pass through `withPublicReviewRisk`,
  // which strips internal `dosafe_risk_known` and emits `dosafe_risk_score: null`
  // when unknown. Evaluate the worst-known risk across BOTH DOSafe and
  // evidence-backed review risk so e.g. DOSafe 5 + review risk 90 never
  // renders as a green "Trusted" badge.
  const dosafeKnown = readSafeOwnProp(merchantProfile, 'dosafe_risk_known');
  const rawDosafe =
    dosafeKnown !== false
      ? parseSafeDecimalNumber(
          readSafeOwnProp(merchantProfile, 'dosafe_risk_score')
        )
      : null;
  const dosafeRisk =
    rawDosafe !== null && rawDosafe >= 0 && rawDosafe <= 100
      ? Math.round(rawDosafe)
      : null;

  const rawBreakdown = readSafeOwnProp(
    merchantProfile,
    'review_risk_breakdown'
  );
  const reviewRisk = reviewRiskScoreOrNull({
    review_risk_score: readSafeOwnProp(merchantProfile, 'review_risk_score') as
      number | string | null | undefined,
    review_risk_breakdown: isPlainRecord(rawBreakdown)
      ? { total_reviews: readSafeOwnProp(rawBreakdown, 'total_reviews') }
      : null,
  });

  const knownRisks: number[] = [];
  if (dosafeRisk !== null) knownRisks.push(dosafeRisk);
  if (reviewRisk !== null) knownRisks.push(reviewRisk);

  if (knownRisks.length > 0) {
    const worstRisk = Math.max(...knownRisks);
    if (worstRisk >= 60) {
      return { trustScore, tone: 'bad', label: copy.urlAuditHighRiskLabel };
    }
    if (worstRisk >= 30) {
      return { trustScore, tone: 'warn', label: copy.urlAuditCautionLabel };
    }
    return { trustScore, tone: 'good', label: copy.urlAuditTrustedLabel };
  }

  if (trustScore !== null) {
    if (trustScore >= 75) {
      return { trustScore, tone: 'good', label: copy.urlAuditTrustedLabel };
    }
    if (trustScore >= 45) {
      return { trustScore, tone: 'warn', label: copy.urlAuditCautionLabel };
    }
    return { trustScore, tone: 'bad', label: copy.urlAuditHighRiskLabel };
  }

  return {
    trustScore: null,
    tone: 'unknown',
    label: copy.urlAuditUnknownTrustLabel,
  };
}

/**
 * Bounded, prototype-safe parser for `GET /api/v1/rate/inspect?q=...&locale=vi|en`
 * responses, producing a compact inline mini-audit summary for the assistant sidebar.
 */
export function parseInspectMiniAuditPayload(
  payload: unknown,
  targetUrl: unknown,
  locale?: unknown
): InspectMiniAuditResult | null {
  const detectedTarget = detectInspectableEcommerceUrl(targetUrl);
  const fallbackUrl = detectedTarget?.url ?? sanitizeSafeHttpsUrl(targetUrl);
  if (!fallbackUrl) return null;

  if (!isPlainRecord(payload) || readSafeOwnProp(payload, 'ok') !== true) {
    return null;
  }
  const data = readSafeOwnProp(payload, 'data');
  if (!isPlainRecord(data)) return null;

  const copy = getAssistantActionCardCopy(locale);
  const masterRaw = readSafeOwnProp(data, 'masterProduct');
  const offerRaw = readSafeOwnProp(data, 'matchedOffer');
  const merchantRaw = readSafeOwnProp(data, 'merchantProfile');
  const verdictRaw = readSafeOwnProp(data, 'priceVerdict');

  const master = isPlainRecord(masterRaw) ? masterRaw : null;
  const offer = isPlainRecord(offerRaw) ? offerRaw : null;
  const merchant = isPlainRecord(merchantRaw) ? merchantRaw : null;
  const priceVerdict = isPlainRecord(verdictRaw) ? verdictRaw : null;

  const canonicalUrl =
    sanitizeSafeHttpsUrl(readSafeOwnProp(data, 'canonicalUrl')) ?? fallbackUrl;
  const detectedCanonical = detectInspectableEcommerceUrl(canonicalUrl);

  const rawVerdictCode = priceVerdict
    ? readSafeOwnProp(priceVerdict, 'verdict')
    : undefined;
  const verdict: InspectVerdictCode =
    typeof rawVerdictCode === 'string' &&
    VALID_VERDICT_CODES.has(rawVerdictCode as InspectVerdictCode)
      ? (rawVerdictCode as InspectVerdictCode)
      : 'insufficient_data';
  const verdictDisplay = resolveVerdictDisplay(verdict, copy);

  const currency: 'VND' | 'PCT' =
    (priceVerdict && readCurrency(priceVerdict) === 'PCT') ||
    (offer && readCurrency(offer) === 'PCT')
      ? 'PCT'
      : 'VND';

  // Keep the inspected listing's observed price strictly separate from the
  // catalog market floor so an unpriced/sold-out URL never inherits another
  // retailer's price (even when the server's `resolveInspectObservedPrices`
  // falls back to `masterMinPrice` inside `priceVerdict.observedPrice`).
  const offerPrice = offer
    ? readBoundedPrice(offer, ['price_current', 'price'], currency)
    : null;
  const verdictObserved = priceVerdict
    ? readBoundedPrice(priceVerdict, ['observedPrice'], currency)
    : null;
  const masterMin = master
    ? readBoundedPrice(master, ['min_price'], currency)
    : null;
  const observedPrice =
    offerPrice !== null
      ? (verdictObserved ?? offerPrice)
      : verdictObserved !== null &&
          (masterMin === null || verdictObserved !== masterMin)
        ? verdictObserved
        : null;

  const marketMinPrice =
    (priceVerdict
      ? readBoundedPrice(priceVerdict, ['marketMinPrice'], currency)
      : null) ?? masterMin;

  const marketMedianPrice = priceVerdict
    ? readBoundedPrice(priceVerdict, ['marketMedianPrice'], currency)
    : null;

  const rawDiscount = priceVerdict
    ? parseSafeDecimalNumber(
        readSafeOwnProp(priceVerdict, 'claimedDiscountPct')
      )
    : null;
  const claimedDiscountPct =
    rawDiscount !== null && rawDiscount > 0 && rawDiscount <= 99
      ? Math.round(rawDiscount)
      : null;

  const merchantName = merchant
    ? sanitizeInlineText(
        readSafeOwnProp(merchant, 'display_name') ??
          readSafeOwnProp(merchant, 'name'),
        100,
        true
      ) || null
    : null;

  const merchantRisk = resolveMerchantRisk(merchant, copy);

  const title =
    (master
      ? sanitizeInlineText(
          readSafeOwnProp(master, 'display_name') ??
            readSafeOwnProp(master, 'name'),
          140,
          true
        )
      : '') ||
    (offer
      ? sanitizeInlineText(
          readSafeOwnProp(offer, 'title') ?? readSafeOwnProp(offer, 'name'),
          140,
          true
        )
      : '') ||
    merchantName ||
    detectedCanonical?.displayName ||
    sliceUtf16Safe(stripLoneSurrogates(canonicalUrl), 80);

  let productHref: string | null = null;
  if (master) {
    const rawMeta = readSafeOwnProp(master, 'metadata');
    const rawSpecs = readSafeOwnProp(master, 'specifications');
    const rawCat =
      readSafeOwnProp(master, 'category_slug') ??
      readSafeOwnProp(master, 'categorySlug') ??
      (isPlainRecord(rawMeta)
        ? readSafeOwnProp(rawMeta, 'category_slug')
        : undefined) ??
      (isPlainRecord(rawSpecs)
        ? readSafeOwnProp(rawSpecs, 'category_slug')
        : undefined);
    const slug = normalizeCatalogSlug(readSafeOwnProp(master, 'slug'));
    const cat =
      typeof rawCat === 'string' && isCanonicalTrayCategorySlug(rawCat)
        ? rawCat
        : '';
    if (slug && cat) {
      productHref = `/${cat}/${slug}`;
    }
  }

  const buyerRating5 = master ? readBuyerRating5(master) : null;
  const reviewCount = master ? readReviewCount(master) : null;
  const expertScore10 = master ? readExpertScore10(master) : null;
  const isAutomatedBenchmark = master
    ? readIsAutomatedBenchmark(master)
    : false;

  const observedAtIso =
    (offer ? readObservedAt(offer) : null) ??
    (master ? readObservedAt(master) : null);

  const matched = master !== null || offer !== null || merchant !== null;

  return {
    canonicalUrl,
    inspectHref: `/inspect?q=${encodeURIComponent(canonicalUrl)}`,
    platform: detectedCanonical?.platform ?? detectedTarget?.platform ?? null,
    platformDisplayName:
      detectedCanonical?.displayName ?? detectedTarget?.displayName ?? null,
    matched,
    title,
    productHref,
    verdict,
    verdictTone: verdictDisplay.tone,
    verdictLabel: verdictDisplay.label,
    observedPrice,
    marketMinPrice,
    marketMedianPrice,
    currency,
    claimedDiscountPct,
    merchantName,
    merchantTrustScore: merchantRisk.trustScore,
    merchantRiskTone: merchantRisk.tone,
    merchantRiskLabel: merchantRisk.label,
    buyerRating5,
    reviewCount,
    expertScore10,
    isAutomatedBenchmark,
    observedAtIso,
  };
}

export const ASSISTANT_BUY_OR_WAIT_TIMEOUT_MS = 10_000;
export const ASSISTANT_BUY_OR_WAIT_CACHE_TTL_MS = 120_000;
export const ASSISTANT_BUY_OR_WAIT_CACHE_MAX_ENTRIES = 64;

export type AssistantBuyOrWaitVerdict =
  'buy_now' | 'good_price' | 'wait_for_drop' | 'avoid_inflated';

export type AssistantBuyOrWaitConfidenceBand = 'high' | 'medium' | 'low';

export interface AssistantBuyOrWaitData {
  readonly slug: string;
  readonly locale: AssistantActionLocale;
  readonly currency: 'VND' | 'PCT';
  readonly verdict: AssistantBuyOrWaitVerdict;
  readonly insufficientData: boolean;
  readonly confidence: number;
  readonly confidenceBand: AssistantBuyOrWaitConfidenceBand;
  readonly suggestedTargetPriceVnd: number | null;
  readonly lowestInStockPriceVnd: number | null;
  readonly percentile90d: number | null;
  readonly reasons: readonly string[];
  readonly observedAtIso: string | null;
}

const VALID_BOW_VERDICTS: ReadonlySet<AssistantBuyOrWaitVerdict> = new Set([
  'buy_now',
  'good_price',
  'wait_for_drop',
  'avoid_inflated',
]);

const VALID_BOW_BANDS: ReadonlySet<AssistantBuyOrWaitConfidenceBand> = new Set([
  'high',
  'medium',
  'low',
]);

const NON_VND_RETAIL_CATEGORIES: ReadonlySet<string> = new Set([
  'bank-savings',
  'credit-cards',
]);

const RATE_RETAIL_URL_IN_TEXT_RE =
  /https:\/\/(?:www\.)?rate\.vn\/[^\s<>()"'[\]`]+|(?<![a-z0-9:/._-])\/(?:vi\/|en\/|cs\/)?[a-z0-9-]+\/[a-z0-9._-]+(?:\?[^\s<>()"'[\]`]+)?/gi;

export function isRetailBuyOrWaitCategorySlug(categorySlug: unknown): boolean {
  if (typeof categorySlug !== 'string') return false;
  const norm = categorySlug.trim().toLowerCase();
  if (!isCanonicalTrayCategorySlug(norm)) return false;
  if (isNonRetailCategoryOrEntity(norm)) return false;
  return !NON_VND_RETAIL_CATEGORIES.has(norm);
}

/**
 * Defensively extracts a Rate retail product slug from an internal Rate path
 * or canonical `https://rate.vn/<category>/<slug>` URL. Rejects non-Rate
 * hosts, non-HTTPS schemes, credentials, custom ports, traversal segments,
 * non-retail entity categories, control chars, and lone surrogates.
 */
export function extractRateRetailSlug(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  if (
    input.length === 0 ||
    input.length > MAX_CANONICAL_URL_CHARS ||
    HAS_CONTROL_CHAR_RE.test(input) ||
    HAS_LONE_SURROGATE_RE.test(input)
  ) {
    return null;
  }
  const trimmed = input.trim().replace(/[).,;:!?]+$/, '');
  if (!trimmed || DISALLOWED_SCHEME_RE.test(trimmed)) return null;

  let pathname = '';
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.includes('\\')) return null;
    pathname = trimmed.split(/[?#]/, 1)[0] ?? '';
  } else {
    const safeUrl = safeExternalHttpUrl(trimmed, MAX_CANONICAL_URL_CHARS);
    if (!safeUrl) return null;
    let parsed: URL;
    try {
      parsed = new URL(safeUrl);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username !== '' || parsed.password !== '') return null;
    if (parsed.port !== '' && parsed.port !== '443') return null;
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (host !== 'rate.vn' && host !== 'www.rate.vn') return null;
    pathname = parsed.pathname;
  }

  const rawSegments = pathname.split('/').filter(Boolean);
  const segments =
    rawSegments.length === 3 &&
    (rawSegments[0] === 'vi' ||
      rawSegments[0] === 'en' ||
      rawSegments[0] === 'cs')
      ? rawSegments.slice(1)
      : rawSegments;
  if (segments.length !== 2) return null;

  const category = segments[0]!.toLowerCase();
  if (!isRetailBuyOrWaitCategorySlug(category)) return null;

  let decodedSlug = segments[1]!;
  try {
    decodedSlug = decodeURIComponent(decodedSlug);
  } catch {
    return null;
  }
  const slug = normalizeCatalogSlug(decodedSlug);
  return slug || null;
}

export function extractRateRetailSlugFromCard(
  data: AssistantActionCardData | null | undefined
): string | null {
  if (!data || !isPlainRecord(data)) return null;
  if (readSafeOwnProp(data, 'currency') !== 'VND') return null;
  if (!isRetailBuyOrWaitCategorySlug(readSafeOwnProp(data, 'categorySlug'))) {
    return null;
  }
  const slug = normalizeCatalogSlug(readSafeOwnProp(data, 'slug'));
  return slug || null;
}

export function extractRateRetailSlugsFromText(
  text: unknown,
  maxCount = 6
): string[] {
  if (typeof text !== 'string' || !text) return [];
  const boundedText = sliceUtf16Safe(
    stripLoneSurrogates(text),
    MAX_URL_SCAN_CHARS
  );
  const cap =
    typeof maxCount === 'number' && Number.isFinite(maxCount) && maxCount > 0
      ? Math.min(Math.floor(maxCount), 12)
      : 6;
  const seen = new Set<string>();
  const out: string[] = [];
  const matches = boundedText.match(RATE_RETAIL_URL_IN_TEXT_RE);
  if (!matches) return out;
  for (let i = 0; i < matches.length && out.length < cap; i += 1) {
    const slug = extractRateRetailSlug(matches[i]!);
    if (slug && !seen.has(slug)) {
      seen.add(slug);
      out.push(slug);
    }
  }
  return out;
}

/**
 * Defensive, prototype-safe parser for `GET /api/v1/rate/buy-or-wait`
 * envelopes. Verifies `ok === true`, slug match (when provided), allowed
 * verdict and confidence band, bounded numeric fields, ASCII hyphens, and
 * valid observation timestamp.
 */
export function parseBuyOrWaitEnvelope(
  payload: unknown,
  expectedSlug?: unknown,
  fallbackLocale?: unknown
): AssistantBuyOrWaitData | null {
  if (!isPlainRecord(payload) || readSafeOwnProp(payload, 'ok') !== true) {
    return null;
  }
  const data = readSafeOwnProp(payload, 'data');
  if (!isPlainRecord(data)) return null;

  const slug = normalizeCatalogSlug(readSafeOwnProp(data, 'slug'));
  if (!slug) return null;
  if (expectedSlug !== undefined) {
    const normExpected = normalizeCatalogSlug(expectedSlug);
    if (!normExpected || slug !== normExpected) return null;
  }

  const rawLocale = readSafeOwnProp(data, 'locale');
  const locale: AssistantActionLocale =
    rawLocale === 'en' || rawLocale === 'vi'
      ? rawLocale
      : normalizeAssistantActionLocale(fallbackLocale);

  const rawCurrency = readSafeOwnProp(data, 'currency');
  if (rawCurrency !== 'VND' && rawCurrency !== 'PCT') return null;

  const rawVerdict = readSafeOwnProp(data, 'verdict');
  if (
    typeof rawVerdict !== 'string' ||
    !VALID_BOW_VERDICTS.has(rawVerdict as AssistantBuyOrWaitVerdict)
  ) {
    return null;
  }
  const verdict = rawVerdict as AssistantBuyOrWaitVerdict;

  const rawDataStatus = readSafeOwnProp(data, 'dataStatus');
  const insufficientData =
    readSafeOwnProp(data, 'insufficientData') === true ||
    rawDataStatus === 'insufficient_data';

  const rawConfidence = parseSafeDecimalNumber(
    readSafeOwnProp(data, 'confidence')
  );
  if (rawConfidence === null || rawConfidence < 0 || rawConfidence > 100) {
    return null;
  }
  const confidence = Math.round(rawConfidence);

  const rawBand = readSafeOwnProp(data, 'confidenceBand');
  if (
    typeof rawBand !== 'string' ||
    !VALID_BOW_BANDS.has(rawBand as AssistantBuyOrWaitConfidenceBand)
  ) {
    return null;
  }
  const confidenceBand = rawBand as AssistantBuyOrWaitConfidenceBand;

  const rawTarget = parseSafeDecimalNumber(
    readSafeOwnProp(data, 'suggestedTargetPriceVnd')
  );
  const suggestedTargetPriceVnd =
    rawCurrency === 'VND' &&
    rawTarget !== null &&
    rawTarget > 0 &&
    rawTarget <= MAX_VALID_VND_PRICE
      ? Math.round(rawTarget)
      : null;

  const rawSignals = readSafeOwnProp(data, 'signals');
  const signals = isPlainRecord(rawSignals) ? rawSignals : null;
  const rawLowest = signals
    ? parseSafeDecimalNumber(readSafeOwnProp(signals, 'lowestInStockPriceVnd'))
    : null;
  const lowestInStockPriceVnd =
    rawCurrency === 'VND' &&
    rawLowest !== null &&
    rawLowest > 0 &&
    rawLowest <= MAX_VALID_VND_PRICE
      ? Math.round(rawLowest)
      : null;

  const rawPct = signals
    ? parseSafeDecimalNumber(readSafeOwnProp(signals, 'percentile90d'))
    : null;
  const percentile90d =
    rawPct !== null && rawPct >= 0 && rawPct <= 100 ? Math.round(rawPct) : null;

  const reasons: string[] = [];
  const rawReasons = readSafeOwnProp(data, 'reasons');
  if (safeIsArray(rawReasons)) {
    const limit = Math.min(rawReasons.length, 4);
    for (let i = 0; i < limit && reasons.length < 3; i += 1) {
      const entry = rawReasons[i];
      if (typeof entry !== 'string') continue;
      const cleaned = sanitizeInlineText(
        entry.replace(/[\u2013\u2014]+/g, '-'),
        240,
        true
      );
      if (cleaned) reasons.push(cleaned);
    }
  }

  const observedAtIso = parseVerifiedObservedAtIso(
    readSafeOwnProp(data, 'observedAt')
  );

  return {
    slug,
    locale,
    currency: rawCurrency,
    verdict,
    insufficientData,
    confidence,
    confidenceBand,
    suggestedTargetPriceVnd,
    lowestInStockPriceVnd,
    percentile90d,
    reasons,
    observedAtIso,
  };
}

export function resolveBuyOrWaitVerdictPresentation(
  data: AssistantBuyOrWaitData,
  locale: unknown
): { readonly label: string; readonly tone: AssistantBadgeTone } {
  const copy = getAssistantActionCardCopy(locale);
  if (data.insufficientData) {
    return { label: copy.bowVerdictInsufficient, tone: 'unknown' };
  }
  switch (data.verdict) {
    case 'buy_now':
      return { label: copy.bowVerdictBuyNow, tone: 'good' };
    case 'good_price':
      return { label: copy.bowVerdictGoodPrice, tone: 'info' };
    case 'avoid_inflated':
      return { label: copy.bowVerdictAvoid, tone: 'bad' };
    case 'wait_for_drop':
    default:
      return { label: copy.bowVerdictWait, tone: 'warn' };
  }
}

export function resolveBuyOrWaitConfidenceBandLabel(
  band: AssistantBuyOrWaitConfidenceBand,
  locale: unknown
): string {
  const copy = getAssistantActionCardCopy(locale);
  switch (band) {
    case 'high':
      return copy.bowConfidenceHigh;
    case 'medium':
      return copy.bowConfidenceMedium;
    case 'low':
    default:
      return copy.bowConfidenceLow;
  }
}

const buyOrWaitCache = new Map<
  string,
  { readonly data: AssistantBuyOrWaitData; readonly expiresAt: number }
>();

export function buildBuyOrWaitCacheKey(
  slug: string,
  locale: AssistantActionLocale
): string {
  const cleanSlug = normalizeCatalogSlug(slug);
  const cleanLocale = normalizeAssistantActionLocale(locale);
  return `${cleanSlug}:${cleanLocale}`;
}

export function getCachedBuyOrWait(
  slug: string,
  locale: AssistantActionLocale,
  nowMs = Date.now()
): AssistantBuyOrWaitData | null {
  const key = buildBuyOrWaitCacheKey(slug, locale);
  if (key.startsWith(':')) return null;
  const entry = buyOrWaitCache.get(key);
  if (!entry) return null;
  if (nowMs >= entry.expiresAt) {
    buyOrWaitCache.delete(key);
    return null;
  }
  buyOrWaitCache.delete(key);
  buyOrWaitCache.set(key, entry);
  return entry.data;
}

export function setCachedBuyOrWait(
  slug: string,
  locale: AssistantActionLocale,
  data: AssistantBuyOrWaitData,
  nowMs = Date.now()
): void {
  const key = buildBuyOrWaitCacheKey(slug, locale);
  if (key.startsWith(':')) return;
  if (buyOrWaitCache.has(key)) {
    buyOrWaitCache.delete(key);
  } else if (buyOrWaitCache.size >= ASSISTANT_BUY_OR_WAIT_CACHE_MAX_ENTRIES) {
    const oldestKey = buyOrWaitCache.keys().next().value;
    if (oldestKey !== undefined) {
      buyOrWaitCache.delete(oldestKey);
    }
  }
  buyOrWaitCache.set(key, {
    data,
    expiresAt: nowMs + ASSISTANT_BUY_OR_WAIT_CACHE_TTL_MS,
  });
}

export function clearBuyOrWaitCacheForTests(): void {
  buyOrWaitCache.clear();
}
