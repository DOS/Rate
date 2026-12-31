import '@/app/style/responsive-table.css';
import type { Metadata } from 'next';
import { startRenderTiming } from '@/lib/render-timing';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { discountVerdictCopy } from '@/lib/discount-verdict-copy';
import { formatSoldCount, hasSoldCount } from '@/lib/sold-count';
import { analyzerCopy } from '@/lib/analyzer-copy';
import { buildAffiliateOutboundLink } from '@/lib/affiliate-outbound';
import { IntentLink } from '@/components/elementary/IntentLink';
import StoreBadge, { StoreLogoIcon } from '@/components/elementary/StoreBadge';
import MerchantAvatar from '@/components/merchants/MerchantAvatar';
import { sanitizeMerchantLogoUrl } from '@/lib/merchant-logo';
import {
  RateDataUnavailableError,
  isCanonicalCategorySlug,
  resolveMerchantReviewProductTitle,
  resolveProductImageUrl,
} from '@/lib/rate-api';
import {
  isBuildOrUnconfiguredRateEnv,
  isMissingSchemaTableError,
  shouldRethrowRuntimeRateDataError,
  toRuntimeRateDataUnavailableError,
} from '@/lib/isr-guards';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  MAX_VALID_VND_PRICE,
} from '@/lib/rate-domain-core';
import { deviceImageSrcSet } from '@/lib/device-images';
import {
  getCachedMerchantProfileById,
  getCachedMerchantProfileOfferAudit,
  getCachedPopulatedCategorySlugs,
  getCachedPopulatedCategorySlugsStrict,
  getCrossPlatformDealRadar,
  getCrossPlatformDealRadarWithStatus,
} from '@/server/rate';
import {
  getItemSlugsFor,
  getItemSlugsForResult,
} from '@/server/rate/item-directory';
import { getMerchantBusinessClaimStatus } from '@/server/rate/business-claim';
import { isValidPublicBusinessSlug } from '@/lib/business-directory';
import { cleanVariantKey } from '@/lib/item-page';
import {
  EMPTY_MERCHANT_BAIT_SIGNAL,
  evaluateListingSeoBaitFallback,
  mergeMerchantBaitSignals,
} from '@/lib/merchant-bait-signals';
import MerchantBaitReportButton from '@/components/merchants/MerchantBaitReportButton';
import {
  EMPTY_RADAR_SIGNAL,
  buildRadarIndex,
  getRadarSignal,
  resolveRadarProductHref,
  selectMerchantRadar,
} from '@/lib/deal-radar';
import RadarBadge from '@/components/radar/RadarBadge';
import ScrollReadingProgress from '@/components/elementary/ScrollReadingProgress';
import PageShell from '../../components/page-shell';
import CompareTrayBar from '@/components/compare/CompareTrayBar';
import MerchantShareAuditButton from '@/components/merchants/MerchantShareAuditButton';
import type { MerchantShareAuditLabelsTuple } from '@/components/merchants/merchant-audit-export';
import { MerchantIcon } from '@/components/merchants/MerchantIcon';
import MerchantListingsOverflow from '@/components/merchants/MerchantListingsOverflow';
import MerchantStarDistribution from '@/components/merchants/MerchantStarDistribution';
import MerchantReviewFilterTabs from '@/components/merchants/MerchantReviewFilterTabs';
import { computeReviewTabCounts } from '@/components/merchants/merchant-review-filters';
import {
  computeStarDistribution,
  getLinkedVerifiedBusinessForMerchant,
  getSellerRepliesForReviewIds,
  getSimilarMerchantsForProfile,
  normalizeReviewStarBucket,
} from './merchant-v5-data';
import { RouteUiIcon } from '@/components/elementary/RouteUiIcon';
import { SpriteIcon } from '@/components/elementary/IconSprite';
import { isPendingReview, sanitizeSellerReply } from '@/lib/review-display';
import {
  evaluateMerchantTrustBadge,
  resolveMerchantProfileTrustSummary,
  summarizeMerchantProfileOfferAudit,
} from '@/lib/merchant-trust-badge';
import {
  hasReviewRiskEvidence,
  knownDosafeRiskScore,
  merchantRiskTone,
  reviewRiskScoreOrNull,
  type MerchantRiskTone,
} from '@/lib/merchant-risk-tone';
import {
  formatMerchantPricingRiskSummaryText,
  resolveMerchantPricingRisk,
} from '@/lib/merchant-pricing-risk';
import {
  isOfferCurrent,
  isOfferNonNew,
  isOfferUnavailable,
} from '@/lib/product-market-stats';
import ContentText from '@/components/elementary/ContentText';
import { contentLang } from '@/lib/content-lang';
import JsonLd from '@/components/seo/JsonLd';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import {
  MAX_TITLE_LENGTH,
  SITE_URL,
  buildMerchantDetailJsonLd,
  defaultOpenGraph,
  defaultTwitterCard,
  fitTitle,
  fitDescription,
  shortenName,
  type SummaryItemListInputItem,
} from '@/lib/seo';
import {
  formatDecimal,
  formatListingPrice,
  formatNumber,
  formatPercent,
  formatPlainPercent,
  formatPriceVnd,
  hasListingUnitSuffix,
  sanitizeCurrencyPriceValue,
  toFormatLocale,
} from '@/lib/locale-format';
import { localizedDealProductName } from '@/lib/product-display-title';
import { resolveListingPriceCurrency } from '@/lib/rate-domain-core';
import ProductImage from '@/components/elementary/ProductImage';
import StarRating from '@/components/elementary/StarRating';
import styles from './merchant-profile.module.css';

type MerchantBadgeVariant = 's' | 'g' | 'w' | 'd' | 'i' | 'b' | 'o';

// Cached after the first request, refreshed every 30 minutes or when the
// worker revalidates its cache tags (DOS/Rate#491).
export const revalidate = 1800;

// Nothing is prerendered at build; each id renders on its first request.
export function generateStaticParams(): { id: string }[] {
  return [];
}

type PageParams = Promise<{ locale: string; id: string }>;

export const MERCHANT_LISTINGS_PAGE_SIZE = 10;

export function parseMerchantListingsPage(
  rawPage: string | string[] | undefined,
  totalPages: number
): number {
  const maxPage = Math.max(1, Math.floor(totalPages));
  const candidate = Array.isArray(rawPage) ? rawPage[0] : rawPage;
  if (typeof candidate !== 'string') return 1;
  const trimmed = candidate.trim();
  if (!/^[1-9]\d{0,4}$/.test(trimmed)) return 1;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return 1;
  return Math.min(maxPage, parsed);
}

function extractStoreHost(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
      return null;
    return parsed.hostname.replace(/^www\./i, '') || null;
  } catch {
    return null;
  }
}

function parseFiniteNumber(value: unknown): number | null {
  if (
    value == null ||
    (typeof value !== 'number' && typeof value !== 'string')
  ) {
    return null;
  }
  if (typeof value === 'string') {
    if (/\p{Cc}/u.test(value)) return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 32 || /^[+-]?0[xbo]/i.test(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return null;
    return parsed === 0 ? 0 : parsed;
  }
  if (!Number.isFinite(value)) return null;
  return value === 0 ? 0 : value;
}

export function sanitizeMerchantPagePriceVnd(
  value: unknown,
  currency?: string | null
): number | null {
  const raw = parseFiniteNumber(value);
  if (raw == null || raw <= 0 || raw > MAX_VALID_VND_PRICE) return null;
  const normalized = sanitizeCurrencyPriceValue(raw, currency);
  return normalized > 0 && normalized <= MAX_VALID_VND_PRICE
    ? normalized
    : null;
}

export function formatMerchantPagePriceVnd(
  value: unknown,
  locale?: string | null,
  currency?: string | null
): string {
  const safe = sanitizeMerchantPagePriceVnd(value, currency);
  if (safe == null) return '-';
  return currency
    ? formatListingPrice(safe, currency, locale)
    : formatPriceVnd(safe, locale);
}

export function MerchantProfilePriceBlock({
  priceCurrent,
  priceOriginal,
  currency,
  unavailable = false,
  locale,
}: {
  readonly priceCurrent: unknown;
  readonly priceOriginal?: unknown;
  readonly currency?: string | null;
  readonly unavailable?: boolean;
  readonly locale?: string | null;
}) {
  const safeCurrentPrice = sanitizeMerchantPagePriceVnd(priceCurrent, currency);
  const safeOrigPrice = sanitizeMerchantPagePriceVnd(priceOriginal, currency);
  const priceDisplay = formatMerchantPagePriceVnd(
    safeCurrentPrice,
    locale,
    currency
  );
  const origPriceDisplay =
    safeCurrentPrice != null &&
    safeOrigPrice != null &&
    safeOrigPrice > safeCurrentPrice
      ? currency
        ? formatListingPrice(safeOrigPrice, currency, locale)
        : formatPriceVnd(safeOrigPrice, locale)
      : null;

  return (
    <>
      <div
        className={styles.pv}
        data-m={unavailable || safeCurrentPrice == null ? '1' : undefined}
        data-testid="merchant-profile-recorded-price"
      >
        {priceDisplay}
      </div>
      {origPriceDisplay && !unavailable && (
        <div className={styles.po}>{origPriceDisplay}</div>
      )}
    </>
  );
}

function normalizeMerchantTrustScore(value: unknown): number | null {
  const raw = parseFiniteNumber(value);
  if (raw == null) return null;
  return Math.min(100, Math.max(0, Math.round(raw)));
}

export function resolveMerchantDosafeRiskScore(merchant: {
  dosafe_risk_score?: number | string | null;
  dosafe_risk_known?: boolean;
}): number | null {
  if (
    merchant.dosafe_risk_known === false ||
    parseFiniteNumber(merchant.dosafe_risk_score) == null
  ) {
    return null;
  }
  const known = knownDosafeRiskScore(merchant);
  if (known == null) return null;
  const clamped = Math.min(100, Math.max(0, Math.round(known)));
  return clamped === 0 ? 0 : clamped;
}

export function resolveMerchantReviewRiskScore(merchant: {
  review_risk_score?: unknown;
  review_risk_breakdown?: { total_reviews?: unknown } | null;
}): number | null {
  if (!hasReviewRiskEvidence(merchant.review_risk_breakdown)) return null;
  const brk = merchant.review_risk_breakdown;
  if (
    brk &&
    typeof brk === 'object' &&
    'total_reviews' in brk &&
    brk.total_reviews !== undefined
  ) {
    const count = parseFiniteNumber(brk.total_reviews);
    if (count == null || count <= 0) return null;
  }
  const raw = parseFiniteNumber(merchant.review_risk_score);
  if (raw == null) return null;
  return reviewRiskScoreOrNull({
    review_risk_score: raw,
    review_risk_breakdown: merchant.review_risk_breakdown,
  });
}

const SAFE_ROUTE_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const SAFE_HASH_FRAGMENT_RE = /^#[a-zA-Z0-9_-]{1,80}$/;
const MERCHANT_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_INTERNAL_HREF_LEN = 2_048;
const INTERNAL_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const UNSAFE_ENCODED_PATH_RE =
  /\.%2e|%2e\.|%2e%2e|%2f|%5c|%25(?:2e|2f|5c)|%0[0-9a-f]|%1[0-9a-f]|%7f/i;
const LOCALE_PREFIX_PATH_RE = /^\/(?:vi|en|cs)(?:\/|$)/i;
const IPV4_HOST_RE = /^\d+(?:\.\d+){1,3}$/;
const PRIVATE_HOST_SUFFIX_RE =
  /\.(?:localhost|local|internal|lan|home\.arpa|invalid|test)$/i;
const PRODUCT_ROUTE_HREF_RE = new RegExp(
  `^(?:\\/(?:vi|en|cs))?\\/(${ALL_CANONICAL_CATEGORY_SLUGS.join('|')})\\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,119})(?:\\?([^#]*))?(?:#.*)?$`,
  'i'
);

export function resolveSafeMerchantInternalHref(
  rawHref: string | null | undefined
): string | null {
  if (
    typeof rawHref !== 'string' ||
    rawHref.length === 0 ||
    rawHref.length > MAX_INTERNAL_HREF_LEN ||
    INTERNAL_LONE_SURROGATE_RE.test(rawHref) ||
    /[\s\p{Cc}\\]/u.test(rawHref)
  ) {
    return null;
  }
  if (
    !rawHref.startsWith('/') ||
    rawHref.startsWith('//') ||
    rawHref.includes('..') ||
    UNSAFE_ENCODED_PATH_RE.test(rawHref)
  ) {
    return null;
  }
  try {
    const parsed = new URL(rawHref, 'https://rate.vn');
    const rawPathname = rawHref.split(/[?#]/, 1)[0] ?? '';
    if (
      parsed.origin !== 'https://rate.vn' ||
      parsed.username ||
      parsed.password ||
      !parsed.pathname.startsWith('/') ||
      parsed.pathname.startsWith('//') ||
      parsed.pathname !== rawPathname ||
      LOCALE_PREFIX_PATH_RE.test(parsed.pathname)
    ) {
      return null;
    }
    return rawHref;
  } catch {
    return null;
  }
}

export function resolveMerchantBusinessHref(
  slug: string | null | undefined
): string | null {
  if (typeof slug !== 'string' || /\p{Cc}/u.test(slug)) return null;
  const trimmed = slug.trim();
  const clean = trimmed.toLowerCase();
  if (
    !isValidPublicBusinessSlug(clean) ||
    trimmed in Object.prototype ||
    clean in Object.prototype ||
    /^(?:0+|null|undefined|nan|none|na|infinity|-infinity|true|false|__proto__|constructor|prototype|to(?:locale)?string|valueof|hasownproperty|isprototypeof|propertyisenumerable)$/i.test(
      clean
    )
  ) {
    return null;
  }
  return `/businesses/${clean}`;
}

export function resolveSimilarMerchantHref(
  id: string | null | undefined
): string | null {
  if (typeof id !== 'string' || /\p{Cc}/u.test(id)) return null;
  const clean = id.trim().toLowerCase();
  if (!MERCHANT_UUID_RE.test(clean)) return null;
  return `/merchants/${clean}`;
}

export function resolveSafeOutboundHref(
  rawHref: string | null | undefined
): string | null {
  if (
    typeof rawHref !== 'string' ||
    rawHref.length === 0 ||
    rawHref.length > MAX_INTERNAL_HREF_LEN ||
    INTERNAL_LONE_SURROGATE_RE.test(rawHref) ||
    /[\s\p{Cc}\\]/u.test(rawHref) ||
    !/^https?:\/\//i.test(rawHref)
  ) {
    return null;
  }
  const authority =
    rawHref.slice(rawHref.indexOf('://') + 3).split(/[/?#]/, 1)[0] ?? '';
  if (!authority || authority.includes('@')) return null;
  try {
    const parsed = new URL(rawHref);
    const host = parsed.hostname.toLowerCase();
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.username ||
      parsed.password ||
      Boolean(parsed.port) ||
      !host ||
      host.startsWith('[') ||
      host.endsWith('.') ||
      host.includes('..') ||
      !host.includes('.') ||
      host === 'localhost' ||
      IPV4_HOST_RE.test(host) ||
      PRIVATE_HOST_SUFFIX_RE.test(host)
    ) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function isSafeRouteSlug(slug: string): boolean {
  return (
    SAFE_ROUTE_SLUG_RE.test(slug) &&
    !slug.endsWith('.') &&
    !slug.includes('..') &&
    !(slug in Object.prototype) &&
    !(slug.toLowerCase() in Object.prototype) &&
    !/^(?:0+|null|undefined|nan|none|na|infinity|-infinity|true|false|__proto__|constructor|prototype)$/i.test(
      slug
    )
  );
}

export function resolveCanonicalItemSlug(
  slug: string | null | undefined,
  itemSlugBySlug?: Readonly<Record<string, string>> | null
): string | null {
  if (typeof slug !== 'string' || /\p{Cc}/u.test(slug)) return null;
  const cleaned = slug.trim();
  if (!isSafeRouteSlug(cleaned)) return null;
  if (itemSlugBySlug && typeof itemSlugBySlug === 'object') {
    let exactValid: string | null = null;
    if (Object.hasOwn(itemSlugBySlug, cleaned)) {
      const mapped = itemSlugBySlug[cleaned];
      if (typeof mapped === 'string' && !/\p{Cc}/u.test(mapped)) {
        const cleanMapped = mapped.trim();
        if (isSafeRouteSlug(cleanMapped)) {
          if (cleanMapped !== cleaned) return cleanMapped;
          exactValid = cleanMapped;
        }
      }
    }
    const lower = cleaned.toLowerCase();
    if (lower !== cleaned && Object.hasOwn(itemSlugBySlug, lower)) {
      const mapped = itemSlugBySlug[lower];
      if (typeof mapped === 'string' && !/\p{Cc}/u.test(mapped)) {
        const cleanLowerMapped = mapped.trim();
        if (isSafeRouteSlug(cleanLowerMapped) && cleanLowerMapped !== lower) {
          return cleanLowerMapped;
        }
      }
    }
    if (exactValid) return exactValid;
  }
  return cleaned;
}

export function resolveMerchantProductHref({
  categorySlug,
  productSlug,
  itemSlug,
  variantKey,
  fallbackHref,
  hash,
  itemSlugBySlug,
}: {
  readonly categorySlug?: string | null;
  readonly productSlug?: string | null;
  readonly itemSlug?: string | null;
  readonly variantKey?: string | null;
  readonly fallbackHref?: string | null;
  readonly hash?: string | null;
  readonly itemSlugBySlug?: Readonly<Record<string, string>> | null;
}): string | null {
  const cleanFallback =
    typeof fallbackHref === 'string' &&
    !/[\s\p{Cc}\\]/u.test(fallbackHref) &&
    !fallbackHref.includes('..') &&
    !/%2e%2e|%5c/i.test(fallbackHref)
      ? fallbackHref.trim()
      : '';
  const parsedFallback = cleanFallback
    ? PRODUCT_ROUTE_HREF_RE.exec(cleanFallback)
    : null;
  const resolvedItemSlug = resolveCanonicalItemSlug(itemSlug, itemSlugBySlug);
  const resolvedProductSlug =
    resolveCanonicalItemSlug(productSlug, itemSlugBySlug) ??
    resolveCanonicalItemSlug(parsedFallback?.[2], itemSlugBySlug);
  const canonicalSlug = resolvedItemSlug ?? resolvedProductSlug;
  if (!canonicalSlug) {
    return null;
  }
  const fallbackVariant = parsedFallback?.[3]
    ? cleanVariantKey(new URLSearchParams(parsedFallback[3]).get('v'))
    : null;
  const candidateVariant =
    variantKey === null
      ? null
      : (cleanVariantKey(variantKey) ?? fallbackVariant);
  const isItemTarget = Boolean(
    resolvedItemSlug ||
    (typeof productSlug === 'string' &&
      canonicalSlug.toLowerCase() !== productSlug.trim().toLowerCase()) ||
    (parsedFallback?.[2] &&
      canonicalSlug.toLowerCase() === parsedFallback[2].trim().toLowerCase() &&
      Boolean(fallbackVariant))
  );
  const safeVariantQuery =
    isItemTarget &&
    candidateVariant &&
    candidateVariant !== 'unknown' &&
    candidateVariant !== 'standard' &&
    candidateVariant !== 'default'
      ? `?v=${encodeURIComponent(candidateVariant)}`
      : '';
  let safeHash = '';
  if (typeof hash === 'string' && !/\p{Cc}/u.test(hash) && hash.trim()) {
    const candidateHash = hash.trim().startsWith('#')
      ? hash.trim()
      : `#${hash.trim()}`;
    if (SAFE_HASH_FRAGMENT_RE.test(candidateHash)) {
      safeHash = candidateHash;
    }
  }
  const rawCategory =
    typeof categorySlug === 'string' && !/\p{Cc}/u.test(categorySlug)
      ? categorySlug.trim().toLowerCase()
      : '';
  const fallbackCategory = parsedFallback?.[1]?.toLowerCase() ?? '';
  const resolvedFallbackSlug = resolveCanonicalItemSlug(
    parsedFallback?.[2],
    itemSlugBySlug
  );
  const fallbackMatchesResolvedSlug = Boolean(
    isCanonicalCategorySlug(fallbackCategory) &&
    resolvedFallbackSlug &&
    resolvedFallbackSlug.toLowerCase() === canonicalSlug.toLowerCase()
  );
  const canonicalCategory = fallbackMatchesResolvedSlug
    ? fallbackCategory
    : isCanonicalCategorySlug(rawCategory)
      ? rawCategory
      : isCanonicalCategorySlug(fallbackCategory)
        ? fallbackCategory
        : 'smartphones';
  return `/${canonicalCategory}/${canonicalSlug}${safeVariantQuery}${safeHash}`;
}

export function collectMerchantPageProductSlugs(
  merchant: {
    listings?: ReadonlyArray<{
      master_product?: { slug?: string | null } | null;
    }>;
    recent_reviews?: ReadonlyArray<{ master_slug?: string | null }>;
  },
  genuineDeals: ReadonlyArray<{
    productSlug?: string | null;
    productHref?: string | null;
  }> = [],
  fakeSaleTraps: ReadonlyArray<{
    productSlug?: string | null;
    productHref?: string | null;
  }> = []
): string[] {
  const slugs = new Set<string>();
  const add = (raw: string | null | undefined): boolean => {
    if (typeof raw !== 'string' || /\p{Cc}/u.test(raw)) return false;
    const cleaned = raw.trim();
    if (!isSafeRouteSlug(cleaned)) return false;
    slugs.add(cleaned);
    const lower = cleaned.toLowerCase();
    if (lower !== cleaned) slugs.add(lower);
    return true;
  };
  for (const item of merchant.listings ?? []) {
    add(item?.master_product?.slug);
  }
  for (const rev of merchant.recent_reviews ?? []) {
    add(rev?.master_slug);
  }
  for (const entry of [...genuineDeals, ...fakeSaleTraps]) {
    if (add(entry?.productSlug)) continue;
    if (
      typeof entry?.productHref === 'string' &&
      !/[\s\p{Cc}\\]/u.test(entry.productHref)
    ) {
      const m = PRODUCT_ROUTE_HREF_RE.exec(entry.productHref.trim());
      if (m?.[2]) add(m[2]);
    }
  }
  return Array.from(slugs);
}

function buildMerchantMetaDescription(
  t: Awaited<ReturnType<typeof getTranslations<'merchants'>>>,
  merchant: { name: string; product_count: number },
  dosafeScore: number | null,
  reviewRiskScore: number | null,
  locale: string
): string {
  const hasReviews = reviewRiskScore != null;
  return fitDescription(
    dosafeScore == null
      ? hasReviews
        ? t('profileMetaDescNoDosafe', {
            name: merchant.name,
            seeding: reviewRiskScore,
            count: merchant.product_count,
          })
        : t('profileMetaDescNoData', {
            name: merchant.name,
            count: merchant.product_count,
          })
      : hasReviews
        ? t('profileMetaDesc', {
            name: merchant.name,
            dosafe: dosafeScore,
            seeding: reviewRiskScore,
            count: merchant.product_count,
          })
        : t('profileMetaDescNoReviews', {
            name: merchant.name,
            dosafe: dosafeScore,
            count: merchant.product_count,
          }),
    locale
  );
}

export async function generateMetadata({
  params,
}: {
  params: PageParams;
}): Promise<Metadata> {
  const { locale: rawLocale, id } = await params;
  const locale = normalizeRateLocale(rawLocale);
  const t = await getTranslations({ locale, namespace: 'merchants' });
  const merchant = await getCachedMerchantProfileById(id, {
    window: { offset: 0, limit: MERCHANT_LISTINGS_PAGE_SIZE },
  });
  if (!merchant) {
    return {
      title: t('notFoundTitle'),
      robots: { index: false, follow: false },
    };
  }
  const canonicalUrl = `https://rate.vn/merchants/${merchant.id}`;
  const metaTrustScore = normalizeMerchantTrustScore(merchant.trust_score);
  // No trust number for a store with no data (DOS/Rate#1484).
  const fullTitle =
    metaTrustScore == null
      ? t('profileMetaTitleNoScore', {
          name: merchant.name,
          platform: merchant.platform.toUpperCase(),
        })
      : t('profileMetaTitle', {
          name: merchant.name,
          platform: merchant.platform.toUpperCase(),
          score: metaTrustScore,
        });
  const shortTitle =
    metaTrustScore == null
      ? t('profileMetaTitleShortNoScore', { name: merchant.name })
      : t('profileMetaTitleShort', {
          name: merchant.name,
          score: metaTrustScore,
        });
  // No review risk number without analysed reviews (DOS/Rate#1249), and no
  // DOSafe number without a DOSafe score (DOS/Rate#1479).
  const dosafeScore = resolveMerchantDosafeRiskScore(merchant);
  const reviewRiskScore = resolveMerchantReviewRiskScore(merchant);
  const description = buildMerchantMetaDescription(
    t,
    merchant,
    dosafeScore,
    reviewRiskScore,
    locale
  );

  const openGraph = {
    ...defaultOpenGraph(locale),
    title: fullTitle,
    description,
    url: canonicalUrl,
  };

  return {
    // The store name first; the platform, the site name, then the score
    // give way to fit a search result (DOS/Rate#782). The share card keeps
    // the full title.
    title: fitTitle(
      [
        fullTitle,
        `${shortTitle} | Rate`,
        shortTitle,
        `${merchant.name} | Rate`,
        shortenName(merchant.name, MAX_TITLE_LENGTH, locale),
      ],
      undefined,
      locale
    ),
    description,
    alternates: {
      canonical: canonicalUrl,
    },
    openGraph,
    twitter: {
      ...defaultTwitterCard(openGraph.images[0]),
      title: fullTitle,
      description,
    },
  };
}

const ANALYZER_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const ANALYZER_CONTROL_CHAR_RE = /\p{Cc}/gu;

function sanitizeServerAnalyzerText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(ANALYZER_LONE_SURROGATE_RE, '')
    .replace(ANALYZER_CONTROL_CHAR_RE, '');
}

function renderServerAnalyzerReason(
  text: string,
  locale: string,
  tAnalyzer: Awaited<ReturnType<typeof getTranslations<'analyzerCopy'>>>
) {
  const copy = analyzerCopy(typeof text === 'string' ? text : '');
  if ('key' in copy) {
    try {
      return sanitizeServerAnalyzerText(tAnalyzer(copy.key, copy.values));
    } catch {
      return '';
    }
  }
  const clean = sanitizeServerAnalyzerText(copy.text);
  if (locale === 'vi' || !copy.lang) return clean;
  let originalNotice = '';
  try {
    originalNotice = sanitizeServerAnalyzerText(
      tAnalyzer('originalVietnamese')
    );
  } catch {
    originalNotice = '';
  }
  return (
    <>
      <span lang="vi">{clean}</span>
      {originalNotice ? (
        <>
          {' '}
          <span className="text-fg-secondary text-[13px]">
            ({originalNotice})
          </span>
        </>
      ) : null}
    </>
  );
}

export default async function MerchantProfilePage({
  params,
}: {
  params: PageParams;
}) {
  const { locale, id } = await params;
  setRequestLocale(locale);
  const [t, tHome, tVerdict, tAnalyzer, tBait] = await Promise.all([
    getTranslations({ locale, namespace: 'merchants' }),
    getTranslations({ locale, namespace: 'homePage' }),
    getTranslations({ locale, namespace: 'priceVerdict' }),
    getTranslations({ locale, namespace: 'analyzerCopy' }),
    getTranslations({ locale, namespace: 'baitReport' }),
  ]);
  // One log line of read timings per cache-miss render, as the product
  // page writes (DOS/Rate#1344). The key is the merchant id from the URL,
  // cut short: any string reaches this page.
  const timing = startRenderTiming('merchant', id.slice(0, 64));
  const [merchant, fullOfferAudit, dealRadarResult, populatedCategorySlugs] =
    await Promise.all([
      timing.time(
        'merchant',
        getCachedMerchantProfileById(id, {
          window: { offset: 0, limit: MERCHANT_LISTINGS_PAGE_SIZE },
        })
      ),
      typeof getCachedMerchantProfileOfferAudit === 'function'
        ? timing.time(
            'offerAudit',
            getCachedMerchantProfileOfferAudit(id).catch((err) => {
              if (
                !isMissingSchemaTableError(err) &&
                shouldRethrowRuntimeRateDataError(err)
              ) {
                throw toRuntimeRateDataUnavailableError(
                  'merchant profile offer audit',
                  err
                );
              }
              return null;
            })
          )
        : Promise.resolve(null),
      timing.time(
        'dealRadar',
        typeof getCrossPlatformDealRadarWithStatus === 'function'
          ? getCrossPlatformDealRadarWithStatus({
              categorySlug: 'all',
              limit: 50,
            })
          : getCrossPlatformDealRadar({ categorySlug: 'all', limit: 50 }).then(
              (radar) => ({
                radar,
                categoryMapDegraded: false,
                itemLinksDegraded: false,
                degraded: false,
              })
            )
      ),
      timing.time(
        'populatedCategories',
        typeof getCachedPopulatedCategorySlugsStrict === 'function'
          ? getCachedPopulatedCategorySlugsStrict()
          : getCachedPopulatedCategorySlugs()
      ),
    ]);

  if (!merchant) {
    timing.done();
    notFound();
  }

  const dealRadarDegraded = Boolean(
    dealRadarResult?.degraded ||
    dealRadarResult?.categoryMapDegraded ||
    dealRadarResult?.itemLinksDegraded
  );
  if (dealRadarDegraded && !isBuildOrUnconfiguredRateEnv()) {
    timing.done();
    throw new RateDataUnavailableError('merchant profile deal radar', {
      message: 'deal radar degraded during ISR revalidation',
    });
  }
  const dealRadar = dealRadarResult.radar;

  const radarIndex = buildRadarIndex(dealRadar);
  const merchantRadar = selectMerchantRadar(dealRadar, merchant);
  const merchantGenuineDeals = merchantRadar.genuineDeals;
  const merchantFakeTraps = merchantRadar.fakeSaleTraps;
  // RATE_ITEM_MODEL on: resolve variant slugs to canonical Item URLs so
  // radar, review and listing links avoid legacy 308 hops (DOS/Rate#1821).
  const productSlugs = collectMerchantPageProductSlugs(
    merchant,
    merchantGenuineDeals,
    merchantFakeTraps
  );
  const displayedReviews = merchant.recent_reviews.slice(0, 10);
  const missingReplyReviewIds = displayedReviews
    .filter((rev) => !sanitizeSellerReply(rev.seller_reply))
    .map((rev) => rev.id);
  const [
    itemSlugsResult,
    claimStatus,
    linkedBusiness,
    similarMerchants,
    sellerReplyByReviewId,
  ] = await Promise.all([
    productSlugs.length > 0
      ? timing.time(
          'itemSlugs',
          typeof getItemSlugsForResult === 'function'
            ? getItemSlugsForResult(productSlugs)
            : getItemSlugsFor(productSlugs).then((slugs) => ({
                slugs,
                degraded: false,
              }))
        )
      : Promise.resolve({ slugs: null, degraded: false }),
    timing.time('businessClaim', getMerchantBusinessClaimStatus(merchant.id)),
    timing.time(
      'linkedBusiness',
      getLinkedVerifiedBusinessForMerchant(merchant.id)
    ),
    timing.time('similarMerchants', getSimilarMerchantsForProfile(merchant, 3)),
    missingReplyReviewIds.length > 0
      ? timing.time(
          'sellerReplies',
          getSellerRepliesForReviewIds(merchant.id, missingReplyReviewIds)
        )
      : Promise.resolve<Readonly<Record<string, string>>>({}),
  ]);
  timing.done();

  if (itemSlugsResult.degraded && !isBuildOrUnconfiguredRateEnv()) {
    throw new RateDataUnavailableError('merchant profile item slugs', {
      message: 'item slug lookup degraded during ISR revalidation',
    });
  }
  const itemSlugBySlug = itemSlugsResult.slugs;

  const brk = merchant.review_risk_breakdown;
  const baitSignal = mergeMerchantBaitSignals(
    merchant.bait_price_signal ?? EMPTY_MERCHANT_BAIT_SIGNAL,
    evaluateListingSeoBaitFallback(merchant.listings)
  );
  // No ratio without analysed reviews: 0 of 0 is not "100% authentic".
  const authenticPct =
    brk.total_reviews > 0
      ? Math.round((brk.authentic_count / brk.total_reviews) * 1000) / 10
      : null;
  const goodBarPct =
    brk.total_reviews > 0
      ? Math.round((brk.authentic_count / brk.total_reviews) * 100)
      : 0;
  const warnBarPct =
    brk.total_reviews > 0
      ? Math.round((brk.coin_spam_count / brk.total_reviews) * 100)
      : 0;
  const badBarPct =
    brk.total_reviews > 0
      ? Math.max(0, Math.min(100 - goodBarPct - warnBarPct, 100))
      : 0;

  // Same cut-offs as the home merchant cards (DOS/Rate#1140). A seller with
  // no DOSafe score has no tone: neither clean nor an alert (DOS/Rate#1479).
  const dosafeScore = resolveMerchantDosafeRiskScore(merchant);
  const scamTone: MerchantRiskTone | 'unknown' =
    dosafeScore == null ? 'unknown' : merchantRiskTone(dosafeScore);
  const pricingRisk = resolveMerchantPricingRisk(merchant);
  const pricingRiskScore = pricingRisk?.score ?? null;
  const pricingRiskReason = formatMerchantPricingRiskSummaryText(
    pricingRisk,
    locale
  );
  const pricingTone: MerchantRiskTone | 'unknown' =
    pricingRiskScore == null ? 'unknown' : merchantRiskTone(pricingRiskScore);
  const pricingBadgeVariant: MerchantBadgeVariant =
    pricingTone === 'unknown'
      ? 's'
      : pricingTone === 'good'
        ? 'g'
        : pricingTone === 'warn'
          ? 'w'
          : 'd';
  const reviewRiskScore = resolveMerchantReviewRiskScore(merchant);
  const reviewTone: MerchantRiskTone | 'unknown' =
    reviewRiskScore == null ? 'unknown' : merchantRiskTone(reviewRiskScore);

  // A store with neither a DOSafe score nor analysed reviews has no trust
  // score: a neutral "no data" tag, never "high trust" (DOS/Rate#1484).
  // Verified-safe labels require passing evaluateMerchantTrustBadge checks
  // (verified DOSafe provenance + pricing risk <= 20 + no active traps).
  const trustScore = normalizeMerchantTrustScore(merchant.trust_score);
  const offerAudit = fullOfferAudit
    ? (() => {
        const knownFakeCount = Math.max(
          fullOfferAudit.fakeDiscountCount,
          merchantFakeTraps.length
        );
        return {
          activeOfferCount: fullOfferAudit.activeOfferCount,
          activeFakeDiscountCount:
            knownFakeCount > 0
              ? knownFakeCount
              : fullOfferAudit.hasUnauditedDiscount
                ? null
                : 0,
        };
      })()
    : summarizeMerchantProfileOfferAudit({
        listings: merchant.listings,
        isCurrentOffer: isOfferCurrent,
        isNonNewOffer: isOfferNonNew,
        radarFakeTrapCount: merchantFakeTraps.length,
      });
  const trustBadge = evaluateMerchantTrustBadge({
    dosafe_risk_score: dosafeScore,
    dosafe_risk_known: dosafeScore !== null,
    review_risk_score: reviewRiskScore,
    review_risk_breakdown: brk,
    pricing_risk_score: pricingRiskScore,
    bait_price_signal: baitSignal,
    risk_score: merchant.risk_score,
    trust_score: trustScore,
    is_official: merchant.is_official,
    offerCount: offerAudit.activeOfferCount,
    product_count: offerAudit.activeOfferCount,
    activeFakeDiscountCount: offerAudit.activeFakeDiscountCount,
  });
  const trustSummary = resolveMerchantProfileTrustSummary({
    trustScore,
    trustBadge,
    pricingRiskScore,
  });
  const trustLevelLabel = t(trustSummary.levelKey);
  const trustBadgeVariant: MerchantBadgeVariant = trustSummary.badgeVariant;

  const scamBadgeVariant: MerchantBadgeVariant =
    scamTone === 'unknown'
      ? 's'
      : scamTone === 'good'
        ? 'g'
        : scamTone === 'warn'
          ? 'w'
          : 'd';

  const reviewBadgeVariant: MerchantBadgeVariant =
    reviewTone === 'unknown'
      ? 's'
      : reviewTone === 'good'
        ? 'g'
        : reviewTone === 'warn'
          ? 'w'
          : 'd';

  const isClaimedBusiness = Boolean(claimStatus?.claimed);
  const resolveSellerReply = (rev: {
    readonly id: string;
    readonly seller_reply?: string | null;
  }): string | null =>
    sanitizeSellerReply(rev.seller_reply) ??
    (Object.hasOwn(sellerReplyByReviewId, rev.id)
      ? (sellerReplyByReviewId[rev.id] ?? null)
      : null);
  // Compute distribution over all fetched reviews (matching section heading).
  const starDistribution = computeStarDistribution(merchant.recent_reviews);
  const reviewTabCounts = computeReviewTabCounts(
    displayedReviews.map((rev) => ({
      ratingStar: normalizeReviewStarBucket(rev.rating_star) ?? 0,
      hasSellerReply: Boolean(resolveSellerReply(rev)),
    }))
  );
  const safeStoreUrl = resolveSafeOutboundHref(merchant.url);
  const storeOutboundRaw = safeStoreUrl
    ? buildAffiliateOutboundLink(safeStoreUrl, {
        placement: 'merchant_profile',
      })
    : null;
  const storeOutboundHref = resolveSafeOutboundHref(storeOutboundRaw?.href);
  const storeOutbound =
    storeOutboundRaw && storeOutboundHref
      ? { ...storeOutboundRaw, href: storeOutboundHref }
      : null;
  const linkedBusinessHref = resolveMerchantBusinessHref(linkedBusiness?.slug);
  const storeHost = extractStoreHost(merchant.url);
  const cleanLocation = merchant.location?.trim() || null;
  const cleanShopId = merchant.platform_shop_id?.trim() || null;

  // First 10 listings render in ISR SSR HTML; overflow pages load on demand so
  // revalidate = 1800 stays 100% ISR-cached (no searchParams opt-out).
  const totalListings = merchant.listings.length;
  const pagedListings = merchant.listings.slice(0, MERCHANT_LISTINGS_PAGE_SIZE);

  // Top 3 best-priced listings for the persistent right sidebar.
  const sidebarTopDeals: Array<{
    key: string;
    title: string;
    href: string | null;
    price: string;
    rating: number | null;
  }> = [];
  const seenDealKeys = new Set<string>();
  for (const g of merchantGenuineDeals) {
    if (sidebarTopDeals.length >= 3) break;
    const price = formatMerchantPagePriceVnd(g.priceCurrent, locale);
    if (price === '-') continue;
    const href = resolveSafeMerchantInternalHref(resolveRadarProductHref(g));
    const dedupeKey = g.productSlug || g.id;
    seenDealKeys.add(dedupeKey);
    const matchingListing = merchant.listings.find(
      (l) => l.master_product?.slug === g.productSlug
    );
    sidebarTopDeals.push({
      key: g.id,
      title: localizedDealProductName(g, locale),
      href,
      price,
      rating:
        matchingListing && matchingListing.rating_star > 0
          ? matchingListing.rating_star
          : null,
    });
  }
  if (sidebarTopDeals.length < 3) {
    const pricedInStock = pagedListings
      .filter((item) => {
        if (isOfferUnavailable(item)) return false;
        const currency = resolveListingPriceCurrency({
          currency: item.currency,
          categorySlug: item.master_product?.category_slug,
        });
        const safe = sanitizeMerchantPagePriceVnd(item.price_current, currency);
        if (safe == null) return false;
        const slug = item.master_product?.slug;
        return !slug || !seenDealKeys.has(slug);
      })
      .sort((a, b) => {
        const curA = resolveListingPriceCurrency({
          currency: a.currency,
          categorySlug: a.master_product?.category_slug,
        });
        const curB = resolveListingPriceCurrency({
          currency: b.currency,
          categorySlug: b.master_product?.category_slug,
        });
        const pa =
          sanitizeMerchantPagePriceVnd(a.price_current, curA) ?? Infinity;
        const pb =
          sanitizeMerchantPagePriceVnd(b.price_current, curB) ?? Infinity;
        return pa - pb;
      });
    for (const item of pricedInStock) {
      if (sidebarTopDeals.length >= 3) break;
      const slug = item.master_product?.slug;
      if (slug) seenDealKeys.add(slug);
      const href = item.master_product
        ? resolveSafeMerchantInternalHref(
            resolveMerchantProductHref({
              categorySlug: item.master_product.category_slug,
              productSlug: item.master_product.slug,
              itemSlugBySlug,
            })
          )
        : null;
      const title = item.master_product
        ? (item.master_product.display_names?.[toFormatLocale(locale)] ??
          item.master_product.name)
        : item.title;
      sidebarTopDeals.push({
        key: item.id,
        title,
        href,
        price: formatMerchantPagePriceVnd(
          item.price_current,
          locale,
          resolveListingPriceCurrency({
            currency: item.currency,
            categorySlug: item.master_product?.category_slug,
          })
        ),
        rating: item.rating_star > 0 ? item.rating_star : null,
      });
    }
  }

  const merchantDescription = buildMerchantMetaDescription(
    t,
    merchant,
    dosafeScore,
    reviewRiskScore,
    locale
  );
  const merchantLogoUrl = sanitizeMerchantLogoUrl(merchant.logo_url);
  const merchantJsonLdListings: SummaryItemListInputItem[] = [];
  for (const item of merchant.listings) {
    if (!item.master_product) continue;
    const productHref = resolveSafeMerchantInternalHref(
      resolveMerchantProductHref({
        categorySlug: item.master_product.category_slug,
        productSlug: item.master_product.slug,
        itemSlugBySlug,
      })
    );
    if (!productHref) continue;
    const productName =
      item.master_product.display_names?.[toFormatLocale(locale)] ||
      item.master_product.name ||
      item.title;
    merchantJsonLdListings.push({
      name: productName,
      url: `${SITE_URL}${productHref}`,
    });
  }
  const merchantJsonLd = buildMerchantDetailJsonLd({
    id: merchant.id,
    locale,
    name: merchant.name,
    description: merchantDescription,
    externalUrl: merchant.url,
    logoUrl: merchantLogoUrl,
    homeLabel: t('breadcrumbHome'),
    merchantsLabel: t('breadcrumbMerchantsShort'),
    ratingStar: merchant.rating_star,
    totalReviews: brk.total_reviews,
    recentReviews: merchant.recent_reviews,
    listings: merchantJsonLdListings,
  });

  const flaggedReviewsCount = Math.max(
    0,
    brk.total_reviews - brk.authentic_count
  );
  const shareAuditLabels: MerchantShareAuditLabelsTuple = [
    t('shareBtnTitle'),
    t('shareCopyMd'),
    t('shareCopiedMd'),
    t('shareCopyUrlTitle'),
    t('shareCopyUrl'),
    t('shareCopiedUrl'),
  ];

  return (
    <PageShell locale={locale} populatedCategorySlugs={populatedCategorySlugs}>
      <ScrollReadingProgress />
      <JsonLd data={merchantJsonLd} />

      <section className={styles.sec}>
        <div className={styles.mp}>
          {/* Breadcrumb */}
          <nav aria-label={t('breadcrumbAriaLabel')} data-testid="breadcrumb">
            <ol className="m-[0px]!">
              <li>
                <IntentLink
                  href="/"
                  data-slot="link"
                  className="inline-flex min-h-[44px] items-center sm:min-h-[24px] lg:min-h-0"
                >
                  {t('breadcrumbHome')}
                </IntentLink>
              </li>
              <li aria-hidden="true">/</li>
              <li>
                <IntentLink
                  href="/merchants"
                  data-slot="link"
                  className="inline-flex min-h-[44px] items-center sm:min-h-[24px] lg:min-h-0"
                >
                  {t('breadcrumbMerchantsShort')}
                </IntentLink>
              </li>
              <li aria-hidden="true">/</li>
              <li aria-current="page">
                <ContentText text={merchant.name} locale={locale} />
              </li>
            </ol>
          </nav>

          <div className={styles.grid}>
            {/* LEFT COLUMN: Trustpilot Business Item v5.3 */}
            <div>
              {/* 1. Business Hero Card */}
              <div
                className={`rate-scoreboard-dark rate-surface-dark ${styles.hero}`}
              >
                <div>
                  {merchantLogoUrl ? (
                    <MerchantAvatar
                      name={merchant.name}
                      platform={merchant.platform}
                      logoUrl={merchantLogoUrl}
                      size="xl"
                      loading="eager"
                      fetchPriority="high"
                    />
                  ) : (
                    <StoreLogoIcon platform={merchant.platform} size="xl" />
                  )}
                  <div>
                    <div>
                      <StoreBadge
                        platform={merchant.platform}
                        locale={locale}
                        size="sm"
                        showSeller={false}
                      />
                      {isClaimedBusiness ? (
                        <span data-slot="badge" data-v="g">
                          <SpriteIcon
                            name="patchCheckFill"
                            aria-hidden="true"
                          />
                          {t('verifiedBusinessBadge')}
                        </span>
                      ) : merchant.is_official ? (
                        <span data-slot="badge" data-v="g">
                          <SpriteIcon
                            name="patchCheckFill"
                            aria-hidden="true"
                          />
                          {t('officialMallLabel')}
                        </span>
                      ) : (
                        <span data-slot="badge" data-v="o">
                          {t('unclaimedBusinessBadge')}
                        </span>
                      )}
                      {isClaimedBusiness && merchant.is_official && (
                        <span data-slot="badge" data-v="o">
                          {t('officialMallLabel')}
                        </span>
                      )}
                    </div>
                    <h1 className="mt-[0px]!">
                      <ContentText text={merchant.name} locale={locale} />
                    </h1>
                    <div>
                      <span>
                        <StarRating
                          value={merchant.rating_star}
                          count={
                            brk.total_reviews > 0
                              ? brk.total_reviews
                              : undefined
                          }
                          size="sm"
                          emptyLabel={t('notUpdatedYet')}
                        />
                      </span>
                      {merchant.follower_count > 0 && (
                        <span>
                          <RouteUiIcon
                            name="peopleFill"
                            aria-hidden="true"
                            className="text-ink-info"
                          />
                          <strong>
                            {formatNumber(merchant.follower_count, locale)}
                          </strong>{' '}
                          {t('followers')}
                        </span>
                      )}
                      <span>
                        <MerchantIcon name="box" />
                        <strong>
                          {t('modelsCountUnit', {
                            count: merchant.product_count,
                          })}
                        </strong>
                      </span>
                    </div>
                  </div>
                </div>
                <nav aria-label={t('jumpNavAria')}>
                  <a href="#mer-reviews" data-slot="link">
                    {merchant.recent_reviews.length > 0
                      ? t('jumpNavReviews', {
                          count: merchant.recent_reviews.length,
                        })
                      : t('jumpNavReviewsEmpty')}
                  </a>
                  <a href="#mer-info" data-slot="link">
                    {t('jumpNavInfo')}
                  </a>
                  <a href="#mer-products" data-slot="link">
                    {t('jumpNavProducts', { count: totalListings })}
                  </a>
                </nav>
              </div>

              {/* 2. Business Reviews Section (PRIMARY) */}
              <div id="mer-reviews" data-slot="card">
                <header>
                  <div>
                    <h2 className="text-fg-primary!">
                      <SpriteIcon
                        name="graphUpArrow"
                        aria-hidden="true"
                        className="text-ink-primary"
                      />
                      {t('reviewsSectionTitle', {
                        count: merchant.recent_reviews.length,
                      })}
                    </h2>
                    <p className="text-fg-secondary!">
                      {t('reviewsSectionSubtitle')}
                    </p>
                  </div>
                  <span
                    data-slot="badge"
                    data-v={reviewBadgeVariant}
                    data-testid="merchant-review-risk-badge"
                    data-tone={reviewTone}
                  >
                    {reviewRiskScore == null
                      ? t('reviewRiskNoData')
                      : t('reviewRiskBadge', { score: reviewRiskScore })}
                  </span>
                </header>

                <div className={styles.revSubRow}>
                  <p
                    className="text-fg-secondary!"
                    data-testid="merchant-review-summary"
                  >
                    {authenticPct == null ? (
                      t('layer2NoReviews')
                    ) : (
                      <>
                        {t('layer2DescPrefix')}{' '}
                        <strong>{brk.total_reviews}</strong>{' '}
                        {t('layer2DescMid')}{' '}
                        <strong>{formatPercent(authenticPct, locale)}</strong>
                        ).
                      </>
                    )}
                  </p>
                  <MerchantBaitReportButton
                    merchantId={merchant.id}
                    merchantName={merchant.name}
                    buttonLabel={tBait('baitReportButton')}
                    locale={locale}
                  />
                </div>

                {baitSignal.hasAnyBaitWarning && (
                  <div
                    role="note"
                    data-testid="merchant-bait-price-warning"
                    className={styles.baitBox}
                  >
                    <div>
                      <span data-slot="badge" data-v="w">
                        {t('baitPriceWarningTitle')}
                      </span>
                    </div>
                    {(baitSignal.hasSeoBaitOutOfStock ||
                      baitSignal.hasHighBaitPriceRatio) && (
                      <p>
                        {baitSignal.hasSeoBaitOutOfStock &&
                        baitSignal.baitPriceCount > 0
                          ? t('baitPriceWarningBoth', {
                              seoCount: baitSignal.seoBaitOosCount,
                              baitCount: baitSignal.baitPriceCount,
                            })
                          : baitSignal.hasSeoBaitOutOfStock
                            ? t('baitPriceWarningSeoOos', {
                                seoCount: baitSignal.seoBaitOosCount,
                              })
                            : t('baitPriceWarningLowRatio', {
                                pct: baitSignal.baitPriceRatioPct,
                              })}
                      </p>
                    )}
                    {baitSignal.hasCommunityBaitWarning && (
                      <p data-testid="merchant-community-bait-summary">
                        {t('baitPriceWarningCommunity', {
                          count: baitSignal.communityReporters90d,
                          oosCount: baitSignal.communityMessagedOosCount,
                          higherCount: baitSignal.communityQuotedHigherCount,
                          switchCount: baitSignal.communityBaitSwitchCount,
                        })}
                      </p>
                    )}
                  </div>
                )}

                {(merchant.recent_reviews.length === 0 ||
                  starDistribution.total > 0) && (
                  <MerchantStarDistribution
                    distribution={starDistribution}
                    locale={locale}
                    labels={{
                      ariaLabel: t('starDistAriaLabel'),
                      emptyLabel: t('starDistEmpty'),
                      notRatedLabel: t('notUpdatedYet'),
                      formatRowAria: (star, count, pct) =>
                        t('starDistRowAria', { star, count, pct }),
                    }}
                  />
                )}

                {brk.total_reviews > 0 && (
                  <>
                    <div className={styles.authBar} aria-hidden="true">
                      {goodBarPct > 0 && (
                        <span data-t="g" style={{ width: `${goodBarPct}%` }} />
                      )}
                      {warnBarPct > 0 && (
                        <span data-t="w" style={{ width: `${warnBarPct}%` }} />
                      )}
                      {badBarPct > 0 && (
                        <span data-t="b" style={{ width: `${badBarPct}%` }} />
                      )}
                    </div>
                    <div className={styles.authStats}>
                      <span>
                        <strong data-t="g">{brk.authentic_count}</strong>{' '}
                        {t('statAuthentic')}
                      </span>
                      {brk.coin_spam_count > 0 && (
                        <span>
                          <strong data-t="w">{brk.coin_spam_count}</strong>{' '}
                          {t('statCoinSpam')}
                        </span>
                      )}
                      {brk.seeding_fake_count > 0 && (
                        <span>
                          <strong data-t="b">{brk.seeding_fake_count}</strong>{' '}
                          {t('statSeedingFake')}
                        </span>
                      )}
                    </div>
                  </>
                )}

                {displayedReviews.length === 0 ? (
                  <div className={styles.emptyLine}>{t('noReviewsYet')}</div>
                ) : (
                  <>
                    <MerchantReviewFilterTabs
                      listId="mer-rev-list"
                      counts={[
                        reviewTabCounts.all,
                        reviewTabCounts['5'],
                        reviewTabCounts['4'],
                        reviewTabCounts['3'],
                        reviewTabCounts['2'],
                        reviewTabCounts['1'],
                        reviewTabCounts.reply,
                      ]}
                      labels={[
                        t('reviewFilterAria'),
                        t('reviewFilterAll'),
                        t('reviewFilterWithReply'),
                        t('reviewFilterEmpty'),
                        t('reviewFilterReset'),
                      ]}
                    />
                    <div
                      id="mer-rev-list"
                      role="tabpanel"
                      aria-labelledby="mer-rev-list-t-all"
                      data-testid="merchant-review-tabpanel"
                      className={styles.revList}
                    >
                      {displayedReviews.map((rev) => {
                        const isAuthentic = rev.include_in_rating;
                        const revProductTitle =
                          resolveMerchantReviewProductTitle(rev, locale);
                        const revProductHref = rev.master_slug
                          ? resolveSafeMerchantInternalHref(
                              resolveMerchantProductHref({
                                categorySlug: rev.master_category_slug,
                                productSlug: rev.master_slug,
                                hash: '#jreviews-section',
                                itemSlugBySlug,
                              })
                            )
                          : null;
                        const flagBadge: {
                          label: string;
                          variant: MerchantBadgeVariant;
                        } = isPendingReview(rev)
                          ? {
                              label: t('flagPendingAnalysis'),
                              variant: 'i',
                            }
                          : rev.flag_category === 'low_value_coin_spam'
                            ? {
                                label: t('flagCoinSpam'),
                                variant: 'w',
                              }
                            : rev.flag_category === 'seeding_fake'
                              ? {
                                  label: t('flagSeedingFake'),
                                  variant: 'd',
                                }
                              : {
                                  label: t('flagAuthenticWeight', {
                                    weight: formatDecimal(
                                      rev.helpfulness_weight,
                                      locale,
                                      2
                                    ),
                                  }),
                                  variant: 'g',
                                };
                        const pros = Array.isArray(rev.writer_pros)
                          ? rev.writer_pros.filter(Boolean)
                          : [];
                        const cons = Array.isArray(rev.writer_cons)
                          ? rev.writer_cons.filter(Boolean)
                          : [];
                        const sellerReply = resolveSellerReply(rev);
                        const starBucket =
                          normalizeReviewStarBucket(rev.rating_star) ?? 0;

                        return (
                          <article
                            key={rev.id}
                            data-rs={starBucket}
                            data-rr={sellerReply ? '1' : undefined}
                            data-m={isAuthentic ? undefined : '1'}
                          >
                            <header>
                              <div>
                                <div>
                                  <ContentText
                                    text={rev.author_name}
                                    locale={locale}
                                  />
                                </div>
                                {revProductHref ? (
                                  <IntentLink
                                    href={revProductHref}
                                    data-slot="link"
                                  >
                                    <ContentText
                                      text={revProductTitle}
                                      locale={locale}
                                    />
                                  </IntentLink>
                                ) : (
                                  <div>
                                    <ContentText
                                      text={revProductTitle}
                                      locale={locale}
                                    />
                                  </div>
                                )}
                              </div>
                              <StarRating value={rev.rating_star} size="sm" />
                            </header>

                            <p lang={contentLang(rev.comment, locale)}>
                              {rev.comment || t('noCommentBody')}
                            </p>

                            {(pros.length > 0 || cons.length > 0) && (
                              <div className={styles.pcGrid}>
                                {pros.length > 0 && (
                                  <div>
                                    <strong className="text-[12px] text-ink-success">
                                      {t('prosLabel')}
                                    </strong>
                                    <ul>
                                      {pros.slice(0, 4).map((p, i) => (
                                        <li
                                          key={i}
                                          lang={contentLang(p, locale)}
                                        >
                                          {p}
                                        </li>
                                      ))}
                                    </ul>
                                  </div>
                                )}
                                {cons.length > 0 && (
                                  <div>
                                    <strong className="text-[12px] text-ink-danger">
                                      {t('consLabel')}
                                    </strong>
                                    <ul>
                                      {cons.slice(0, 4).map((c, i) => (
                                        <li
                                          key={i}
                                          lang={contentLang(c, locale)}
                                        >
                                          {c}
                                        </li>
                                      ))}
                                    </ul>
                                  </div>
                                )}
                              </div>
                            )}

                            {sellerReply && (
                              <div className={styles.bizReply}>
                                <div lang={contentLang(merchant.name, locale)}>
                                  {t('sellerReplyTitle', {
                                    name: merchant.name,
                                  })}
                                </div>
                                <div lang={contentLang(sellerReply, locale)}>
                                  {sellerReply}
                                </div>
                              </div>
                            )}

                            <footer>
                              <span
                                data-slot="badge"
                                data-v={flagBadge.variant}
                              >
                                {flagBadge.label}
                              </span>
                              {rev.reason && (
                                <span>
                                  {renderServerAnalyzerReason(
                                    rev.reason,
                                    locale,
                                    tAnalyzer
                                  )}
                                </span>
                              )}
                            </footer>
                          </article>
                        );
                      })}
                    </div>
                  </>
                )}
              </div>

              {/* 3. Business Info, DOSafe Safety & Deal Radar Section */}
              <div id="mer-info" data-slot="card">
                <header>
                  <div>
                    <h2 className="text-fg-primary!">
                      <MerchantIcon name="shield" />
                      {t('businessInfoTitle')}
                    </h2>
                    <p className="text-fg-secondary!">{t('layer1Desc')}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-[8px]">
                    <span
                      data-slot="badge"
                      data-v={scamBadgeVariant}
                      data-testid="merchant-scam-badge"
                      data-tone={scamTone}
                      className={
                        scamTone === 'bad' ? 'bg-status-bad-bg' : undefined
                      }
                    >
                      {dosafeScore == null
                        ? t('scamRiskBadgeNoData')
                        : t('scamRiskBadge', { score: dosafeScore })}
                    </span>
                    {pricingRiskScore != null && (
                      <span
                        data-slot="badge"
                        data-v={pricingBadgeVariant}
                        data-testid="merchant-pricing-badge"
                        data-tone={pricingTone}
                        className={
                          pricingTone === 'bad' ? 'bg-status-bad-bg' : undefined
                        }
                      >
                        {t('pricingRiskBadge', { score: pricingRiskScore })}
                      </span>
                    )}
                  </div>
                </header>

                <dl className={styles.infoGrid}>
                  <div>
                    <dt>{t('scamStatusLabel')}</dt>
                    <dd
                      className={
                        scamTone === 'unknown'
                          ? 'text-fg-secondary'
                          : scamTone === 'good'
                            ? 'text-ink-success'
                            : scamTone === 'warn'
                              ? 'text-ink-warning'
                              : 'text-ink-danger'
                      }
                      data-testid="merchant-scam-status"
                    >
                      {scamTone === 'unknown'
                        ? t('scamStatusNoData')
                        : scamTone === 'good'
                          ? t('scamStatusClean')
                          : scamTone === 'warn'
                            ? t('scamStatusCaution')
                            : t('scamStatusAlert')}
                    </dd>
                  </div>
                  {pricingRiskScore != null && (
                    <div>
                      <dt>{t('pricingStatusLabel')}</dt>
                      <dd
                        className={
                          pricingTone === 'good'
                            ? 'text-ink-success'
                            : pricingTone === 'warn'
                              ? 'text-ink-warning'
                              : 'text-ink-danger'
                        }
                        data-testid="merchant-pricing-status"
                      >
                        {pricingRiskReason
                          ? `${pricingRiskScore}/100 - ${pricingRiskReason}`
                          : pricingTone === 'good'
                            ? `${pricingRiskScore}/100 - ${t('pricingStatusClean')}`
                            : `${pricingRiskScore}/100`}
                      </dd>
                    </div>
                  )}
                  <div>
                    <dt>{t('entityVerificationLabel')}</dt>
                    <dd>
                      {merchant.is_official
                        ? t('entityOfficial')
                        : t('standardShopLabel')}
                    </dd>
                  </div>
                  <div>
                    <dt>{t('businessClaimLabel')}</dt>
                    <dd>
                      {isClaimedBusiness
                        ? t('verifiedBusinessBadge')
                        : t('unclaimedBusinessBadge')}
                    </dd>
                  </div>
                  <div>
                    <dt>{t('piiProtectionLabel')}</dt>
                    <dd className="text-fg-secondary">
                      {t('piiProtectionValue')}
                    </dd>
                  </div>
                  {cleanShopId && (
                    <div>
                      <dt>{t('shopIdLabel')}</dt>
                      <dd>
                        <code>{cleanShopId}</code>
                      </dd>
                    </div>
                  )}
                  {cleanLocation && (
                    <div>
                      <dt>{t('locationLabel')}</dt>
                      <dd>
                        <ContentText text={cleanLocation} locale={locale} />
                      </dd>
                    </div>
                  )}
                </dl>

                {/* Deal Radar & Fake-Sale Audit Strip */}
                <div
                  className={styles.radarBox}
                  data-testid="merchant-profile-deal-radar"
                >
                  <header>
                    <div>
                      <span data-slot="badge" data-v="w">
                        {t('profileRadarBadge')}
                      </span>
                      <span data-slot="badge" data-v="g">
                        {t('profileRadarGenuineCount', {
                          count: merchantGenuineDeals.length,
                        })}
                      </span>
                      <span
                        data-slot="badge"
                        data-v={merchantFakeTraps.length > 0 ? 'd' : 's'}
                      >
                        {merchantFakeTraps.length > 0
                          ? t('profileRadarFakeCount', {
                              count: merchantFakeTraps.length,
                            })
                          : t('profileRadarZeroFake')}
                      </span>
                    </div>
                    <IntentLink
                      href="/deals"
                      data-slot="button"
                      data-v="op"
                      className="min-h-[44px] sm:min-h-9"
                    >
                      {t('openRadar10PlatformsBtn')}
                    </IntentLink>
                  </header>

                  {merchantGenuineDeals.length > 0 ||
                  merchantFakeTraps.length > 0 ? (
                    <div className={styles.radarGrid}>
                      {merchantGenuineDeals.slice(0, 4).map((g) => {
                        const gMinPrice = sanitizeMerchantPagePriceVnd(
                          g.marketMinPrice
                        );
                        const gMedianPrice = sanitizeMerchantPagePriceVnd(
                          g.marketMedianPrice
                        );
                        const dealProductHref = resolveSafeMerchantInternalHref(
                          resolveRadarProductHref(g)
                        );
                        return (
                          <div key={g.id} data-t="g">
                            <div>
                              {dealProductHref ? (
                                <IntentLink
                                  href={dealProductHref}
                                  data-slot="link"
                                >
                                  <MerchantIcon name="arrowDown" />
                                  {localizedDealProductName(g, locale)}
                                </IntentLink>
                              ) : (
                                <span>
                                  <MerchantIcon name="arrowDown" />
                                  {localizedDealProductName(g, locale)}
                                </span>
                              )}
                              {gMinPrice != null && gMedianPrice != null && (
                                <div>
                                  {t('low60dAndMedian', {
                                    min: formatNumber(gMinPrice, locale),
                                    median: formatNumber(gMedianPrice, locale),
                                  })}
                                </div>
                              )}
                            </div>
                            <div>
                              <div>
                                {formatMerchantPagePriceVnd(
                                  g.priceCurrent,
                                  locale
                                )}
                              </div>
                              <span data-slot="badge" data-v="g">
                                {t('vsMedianBadge', {
                                  pct: formatPlainPercent(
                                    g.savingsVsMedianPct,
                                    locale
                                  ),
                                })}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                      {merchantFakeTraps.slice(0, 4).map((tItem) => {
                        const trapCurrency =
                          tItem.currency ??
                          resolveListingPriceCurrency({
                            categorySlug: tItem.categorySlug,
                          });
                        const trapOrigPrice = sanitizeMerchantPagePriceVnd(
                          tItem.priceOriginal,
                          trapCurrency
                        );
                        const trapMedianPrice = sanitizeMerchantPagePriceVnd(
                          tItem.marketMedianPrice,
                          trapCurrency
                        );
                        const trapHasUnit = hasListingUnitSuffix(
                          trapCurrency,
                          tItem.categorySlug
                        );
                        const trapProductHref = resolveSafeMerchantInternalHref(
                          resolveRadarProductHref(tItem)
                        );
                        return (
                          <div key={tItem.id} data-t="b">
                            <div>
                              {trapProductHref ? (
                                <IntentLink
                                  href={trapProductHref}
                                  data-slot="link"
                                >
                                  <MerchantIcon name="alert" />
                                  {localizedDealProductName(tItem, locale)}
                                </IntentLink>
                              ) : (
                                <span>
                                  <MerchantIcon name="alert" />
                                  {localizedDealProductName(tItem, locale)}
                                </span>
                              )}
                              {trapOrigPrice != null && (
                                <div>
                                  {t('inflatedOriginalPrice', {
                                    price: formatNumber(trapOrigPrice, locale),
                                  })}
                                </div>
                              )}
                              {trapMedianPrice != null && (
                                <div>
                                  {trapHasUnit
                                    ? tHome('medianPriceInlineCurrency', {
                                        price: formatListingPrice(
                                          trapMedianPrice,
                                          trapCurrency,
                                          locale,
                                          { categorySlug: tItem.categorySlug }
                                        ),
                                      })
                                    : tHome('medianPriceInline', {
                                        price: formatNumber(
                                          trapMedianPrice,
                                          locale
                                        ),
                                      })}
                                </div>
                              )}
                            </div>
                            <div>
                              <div>
                                {formatMerchantPagePriceVnd(
                                  tItem.priceCurrent,
                                  locale
                                )}
                              </div>
                              <span data-slot="badge" data-v="d">
                                {t('fakeMarkupBadge', {
                                  pct: formatPlainPercent(
                                    tItem.fakeMarkupPct,
                                    locale
                                  ),
                                })}
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <p>{t('profileRadarCleanNote')}</p>
                  )}
                </div>
              </div>

              {/* 4. Secondary Section: Paginated Products Sold Here */}
              <div id="mer-products" data-slot="card">
                <header>
                  <div>
                    <h2 className="text-fg-primary!">
                      {t('listingsSectionTitle', { count: totalListings })}
                    </h2>
                    <p className="text-fg-secondary!">
                      {t.rich('listingsSectionSubtitle', {
                        name: merchant.name,
                        value: (chunks) => (
                          <span lang={contentLang(merchant.name, locale)}>
                            {chunks}
                          </span>
                        ),
                      })}
                    </p>
                  </div>
                </header>

                {totalListings === 0 ? (
                  <div className={styles.emptyLine}>{t('noListingsYet')}</div>
                ) : (
                  <>
                    <div className={styles.tblWrap}>
                      <table className={styles.tbl}>
                        <caption className="sr-only">
                          {t('listingsSectionTitle', { count: totalListings })}
                        </caption>
                        <thead>
                          <tr>
                            <th scope="col">{t('colListedProduct')}</th>
                            <th scope="col">{t('colMasterProduct')}</th>
                            <th scope="col">{t('colRecordedPrice')}</th>
                            <th scope="col">{t('colPromoAudit')}</th>
                            <th scope="col">{t('colAuditAndSource')}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {pagedListings.map((item) => {
                            const safeCurrentPrice =
                              sanitizeMerchantPagePriceVnd(item.price_current);
                            const unavailable = isOfferUnavailable(item);
                            const da =
                              unavailable || safeCurrentPrice == null
                                ? null
                                : item.discount_analysis;
                            const safeHistoricalMinPrice =
                              sanitizeMerchantPagePriceVnd(
                                da?.historical_min_price
                              );
                            const verdictVariant: MerchantBadgeVariant =
                              da?.verdict === 'fake_discount'
                                ? 'd'
                                : da?.verdict === 'suspicious_discount'
                                  ? 'w'
                                  : da?.verdict === 'genuine_deal'
                                    ? 'g'
                                    : 's';
                            const resolvedImg = resolveProductImageUrl(
                              item.master_product?.slug,
                              item.image
                            );
                            const masterProductHref = item.master_product
                              ? resolveSafeMerchantInternalHref(
                                  resolveMerchantProductHref({
                                    categorySlug:
                                      item.master_product.category_slug,
                                    productSlug: item.master_product.slug,
                                    itemSlugBySlug,
                                  })
                                )
                              : null;
                            const masterReviewsHref = item.master_product
                              ? resolveSafeMerchantInternalHref(
                                  resolveMerchantProductHref({
                                    categorySlug:
                                      item.master_product.category_slug,
                                    productSlug: item.master_product.slug,
                                    hash: '#jreviews-section',
                                    itemSlugBySlug,
                                  })
                                )
                              : null;
                            const listingRadarSignal = item.master_product
                              ? (() => {
                                  const direct = getRadarSignal(
                                    radarIndex,
                                    item.master_product.slug
                                  );
                                  if (
                                    direct.verdict !== 'none' ||
                                    direct.spreadPct > 0
                                  ) {
                                    return direct;
                                  }
                                  const canonicalSlug =
                                    resolveCanonicalItemSlug(
                                      item.master_product.slug,
                                      itemSlugBySlug
                                    );
                                  return canonicalSlug &&
                                    canonicalSlug !== item.master_product.slug
                                    ? getRadarSignal(radarIndex, canonicalSlug)
                                    : direct;
                                })()
                              : EMPTY_RADAR_SIGNAL;
                            const safeListingUrl = resolveSafeOutboundHref(
                              item.url
                            );
                            const listingOutboundRaw = safeListingUrl
                              ? buildAffiliateOutboundLink(safeListingUrl, {
                                  placement: 'merchant_listing',
                                })
                              : null;
                            const listingOutboundHref = resolveSafeOutboundHref(
                              listingOutboundRaw?.href
                            );

                            return (
                              <tr key={item.id}>
                                <td
                                  data-label={t('colListedProduct')}
                                  className="overflow-hidden lg:overflow-visible"
                                >
                                  <div className={styles.item}>
                                    <ProductImage
                                      loading="lazy"
                                      decoding="async"
                                      srcSet={
                                        resolvedImg
                                          ? (deviceImageSrcSet(resolvedImg) ??
                                            undefined)
                                          : undefined
                                      }
                                      sizes="52px"
                                      src={resolvedImg}
                                      resizeWidth={128}
                                      alt={item.title}
                                      lang={contentLang(item.title, locale)}
                                      className={styles.img}
                                      fallback={
                                        <span
                                          className={styles.imgFb}
                                          aria-hidden="true"
                                        />
                                      }
                                    />
                                    <div>
                                      <div
                                        lang={contentLang(item.title, locale)}
                                      >
                                        {item.title}
                                      </div>
                                      <div>
                                        {hasSoldCount(item.historical_sold) && (
                                          <>
                                            {t('soldLabel')}{' '}
                                            {formatSoldCount(
                                              item.historical_sold,
                                              item.historical_sold_display,
                                              locale
                                            )}{' '}
                                            •{' '}
                                          </>
                                        )}
                                        <StarRating
                                          value={item.rating_star}
                                          count={item.rating_count}
                                          variant="single"
                                          size="sm"
                                        />
                                      </div>
                                    </div>
                                  </div>
                                </td>
                                <td
                                  data-label={t('colMasterProduct')}
                                  className="overflow-hidden lg:overflow-visible"
                                >
                                  {item.master_product && masterProductHref ? (
                                    <div>
                                      <div className={styles.m}>
                                        <IntentLink
                                          href={masterProductHref}
                                          data-slot="link"
                                          className={styles.lnk}
                                        >
                                          {item.master_product.display_names?.[
                                            toFormatLocale(locale)
                                          ] ?? item.master_product.name}
                                        </IntentLink>
                                        {(listingRadarSignal.verdict !==
                                          'none' ||
                                          listingRadarSignal.spreadPct >=
                                            10) && (
                                          <RadarBadge
                                            signal={listingRadarSignal}
                                          />
                                        )}
                                      </div>
                                      <div>
                                        {t('lowestMarketPriceLabel')}{' '}
                                        <strong>
                                          {formatMerchantPagePriceVnd(
                                            item.master_product
                                              .market_min_price,
                                            locale,
                                            resolveListingPriceCurrency({
                                              currency: item.currency,
                                              categorySlug:
                                                item.master_product
                                                  .category_slug,
                                            })
                                          )}
                                        </strong>
                                      </div>
                                    </div>
                                  ) : (
                                    <span>{t('unclusteredLabel')}</span>
                                  )}
                                </td>
                                <td
                                  data-label={t('colRecordedPrice')}
                                  className="overflow-hidden lg:overflow-visible"
                                >
                                  <MerchantProfilePriceBlock
                                    priceCurrent={item.price_current}
                                    priceOriginal={item.price_original}
                                    currency={resolveListingPriceCurrency({
                                      currency: item.currency,
                                      categorySlug:
                                        item.master_product?.category_slug,
                                    })}
                                    unavailable={unavailable}
                                    locale={locale}
                                  />
                                  {unavailable && (
                                    <span
                                      data-slot="badge"
                                      data-v="s"
                                      title={t('listingUnavailableTitle')}
                                    >
                                      {item.availability === 'discontinued'
                                        ? t('listingDiscontinuedBadge')
                                        : t('listingUnavailableBadge')}
                                    </span>
                                  )}
                                </td>
                                <td
                                  data-label={t('colPromoAudit')}
                                  className="overflow-hidden lg:overflow-visible"
                                >
                                  {unavailable ? (
                                    <span data-slot="badge" data-v="s">
                                      {t('listingUnavailableAudit')}
                                    </span>
                                  ) : da ? (
                                    <div>
                                      <span
                                        data-slot="badge"
                                        data-v={verdictVariant}
                                        title={
                                          discountVerdictCopy(
                                            tVerdict,
                                            da,
                                            locale
                                          ).explanation
                                        }
                                      >
                                        {
                                          discountVerdictCopy(
                                            tVerdict,
                                            da,
                                            locale
                                          ).label
                                        }
                                      </span>
                                      {safeHistoricalMinPrice != null && (
                                        <div className={styles.obs}>
                                          {t('historicalLowObs', {
                                            price: formatNumber(
                                              safeHistoricalMinPrice,
                                              locale
                                            ),
                                            count: da.observation_count,
                                          })}
                                        </div>
                                      )}
                                    </div>
                                  ) : (
                                    <span data-slot="badge" data-v="s">
                                      {t('collectingHistoryBadge')}
                                    </span>
                                  )}
                                </td>
                                <td
                                  data-label={t('colAuditAndSource')}
                                  className="overflow-hidden lg:overflow-visible"
                                >
                                  <div className={styles.acts}>
                                    {masterReviewsHref && (
                                      <IntentLink
                                        href={masterReviewsHref}
                                        data-slot="button"
                                        data-v="op"
                                      >
                                        {t('viewReviewsAndPricesBtn')}
                                      </IntentLink>
                                    )}
                                    {listingOutboundRaw &&
                                      listingOutboundHref && (
                                        <a
                                          href={listingOutboundHref}
                                          target="_blank"
                                          rel={
                                            listingOutboundRaw.isAffiliate
                                              ? 'noopener noreferrer sponsored'
                                              : 'noopener noreferrer'
                                          }
                                          data-slot="button"
                                          data-v="o"
                                        >
                                          {t('verifySourceBtn')}
                                        </a>
                                      )}
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>

                    {totalListings > MERCHANT_LISTINGS_PAGE_SIZE && (
                      <MerchantListingsOverflow
                        merchantId={merchant.id}
                        locale={locale}
                        totalListings={totalListings}
                        pageSize={MERCHANT_LISTINGS_PAGE_SIZE}
                        navAriaLabel={t('paginationNavAria')}
                        prevLabel={t('paginationPrev')}
                        nextLabel={t('paginationNext')}
                        verifySourceLabel={t('verifySourceBtn')}
                        summaryTemplate={t('paginationSummary', {
                          page: '{page}',
                          totalPages: '{totalPages}',
                          total: '{total}',
                        })}
                        loadErrorLabel={t('paginationLoadError')}
                        retryLabel={t('paginationRetry')}
                      />
                    )}
                  </>
                )}
              </div>
            </div>

            {/* RIGHT PERSISTENT STICKY SIDEBAR */}
            <aside>
              {/* Card 1: DOSafe Trust Shield & Business Scorebox */}
              <div data-slot="card" data-testid="merchant-sidebar-trust-shield">
                <header>
                  <span data-tone={scamTone}>
                    <MerchantIcon name="shield" />
                    {t('sidebarScoreboxTitle')}
                  </span>
                  <span data-slot="badge" data-v={scamBadgeVariant}>
                    {scamTone === 'unknown'
                      ? t('trustNoData')
                      : scamTone === 'good'
                        ? t('dosafeZero')
                        : t('dosafeAlert')}
                  </span>
                </header>
                <div className={styles.sScoreRow}>
                  <StarRating
                    value={merchant.rating_star}
                    size="md"
                    emptyLabel={t('notUpdatedYet')}
                  />
                  {trustScore != null && (
                    <div data-testid="merchant-trust-score">
                      {trustScore}
                      <span>/100</span>
                    </div>
                  )}
                </div>
                <div>
                  <span
                    data-slot="badge"
                    data-v={trustBadgeVariant}
                    data-testid="merchant-trust-label"
                  >
                    {trustLevelLabel}
                  </span>
                </div>
                <div className={styles.shieldRow}>
                  {t('sidebarTrustShieldDesc')}
                </div>
                {authenticPct != null && (
                  <p>
                    {t('sidebarAuthenticSummary', {
                      count: brk.authentic_count,
                      pct: formatPercent(authenticPct, locale),
                    })}
                  </p>
                )}
                <div className={styles.sBtns}>
                  {storeOutbound && (
                    <a
                      href={storeOutbound.href}
                      target="_blank"
                      rel={
                        storeOutbound.isAffiliate
                          ? 'noopener noreferrer sponsored'
                          : 'noopener noreferrer'
                      }
                      data-slot="button"
                      data-v="o"
                    >
                      {t('verifySourceOnPlatform', {
                        platform: merchant.platform.toUpperCase(),
                      })}
                    </a>
                  )}
                  <MerchantShareAuditButton
                    merchantName={merchant.name}
                    platform={merchant.platform}
                    platformShopId={merchant.platform_shop_id}
                    isOfficial={merchant.is_official}
                    trustScore={trustScore}
                    trustLevelLabel={trustLevelLabel}
                    dosafeRiskScore={dosafeScore}
                    pricingRiskScore={pricingRiskScore}
                    pricingRiskReason={pricingRiskReason}
                    reviewSeedingRiskScore={reviewRiskScore}
                    authenticReviews={brk.authentic_count}
                    totalReviews={brk.total_reviews}
                    flaggedReviews={flaggedReviewsCount}
                    productCount={merchant.product_count}
                    genuineDealCount={merchantGenuineDeals.length}
                    fakeSaleTrapCount={merchantFakeTraps.length}
                    locale={locale}
                    labels={shareAuditLabels}
                  />
                </div>
              </div>

              {/* Card 2: Official Store & Contact */}
              <div data-slot="card">
                <header>
                  <span>{t('sidebarOfficialTitle')}</span>
                </header>
                <div className={styles.sr}>
                  <span>{t('sidebarPlatformLabel')}</span>
                  <StoreBadge
                    platform={merchant.platform}
                    locale={locale}
                    size="sm"
                    showSeller={false}
                  />
                </div>
                {(storeHost || cleanShopId) && (
                  <div className={styles.sr}>
                    <span>{t('sidebarStoreUrlLabel')}</span>
                    {storeOutbound && storeHost ? (
                      <a
                        href={storeOutbound.href}
                        data-slot="link"
                        target="_blank"
                        rel={
                          storeOutbound.isAffiliate
                            ? 'noopener noreferrer sponsored'
                            : 'noopener noreferrer'
                        }
                      >
                        {storeHost} ↗
                      </a>
                    ) : (
                      <code>{cleanShopId}</code>
                    )}
                  </div>
                )}
                <div className={styles.sr}>
                  <span>{t('sidebarActiveListingsLabel')}</span>
                  <strong>{formatNumber(totalListings, locale)}</strong>
                </div>
                {merchantGenuineDeals.length > 0 && (
                  <div className={styles.sr}>
                    <span>{t('sidebarBestDealsLabel')}</span>
                    <strong data-g="1">
                      {formatNumber(merchantGenuineDeals.length, locale)}
                    </strong>
                  </div>
                )}
                {merchant.follower_count > 0 && (
                  <div className={styles.sr}>
                    <span>{t('followers')}</span>
                    <strong>
                      {formatNumber(merchant.follower_count, locale)}
                    </strong>
                  </div>
                )}
                {cleanLocation && (
                  <div className={styles.sr}>
                    <span>{t('locationLabel')}</span>
                    <span data-l="1">
                      <ContentText text={cleanLocation} locale={locale} />
                    </span>
                  </div>
                )}
              </div>

              {/* Card 3: Verified Business Profile Link & B2B Claim */}
              <div
                data-slot="card"
                className={styles.claim}
                data-testid="merchant-claim-business-card"
              >
                {linkedBusiness && (
                  <div className={styles.bizMeta}>
                    <header>
                      <div>
                        <ContentText
                          text={linkedBusiness.name}
                          locale={locale}
                        />
                      </div>
                      <span data-slot="badge" data-v="g">
                        {t('verifiedBusinessBadge')}
                      </span>
                    </header>
                    {linkedBusiness.primaryDomain && (
                      <div>{linkedBusiness.primaryDomain}</div>
                    )}
                    {linkedBusinessHref && (
                      <IntentLink
                        href={linkedBusinessHref}
                        data-slot="button"
                        data-v="op"
                        data-testid="merchant-verified-business-link"
                      >
                        {t('viewVerifiedBusinessCta')}
                      </IntentLink>
                    )}
                  </div>
                )}
                {isClaimedBusiness ? (
                  <>
                    <header>
                      <span>{t('claimedTitle')}</span>
                      <span data-slot="badge" data-v="g">
                        {t('verifiedBusinessBadge')}
                      </span>
                    </header>
                    <p className="text-fg-secondary!">{t('claimedDesc')}</p>
                    <IntentLink
                      href="/contact-us"
                      data-slot="button"
                      data-v="o"
                    >
                      {t('claimedCta')}
                    </IntentLink>
                  </>
                ) : (
                  <>
                    <header>
                      <span>{t('claimTitle')}</span>
                      <span data-slot="badge" data-v="b">
                        {t('claimBadgeB2b')}
                      </span>
                    </header>
                    <p className="text-fg-secondary!">{t('claimDesc')}</p>
                    <ul>
                      <li>✓ {t('claimBenefit1')}</li>
                      <li>✓ {t('claimBenefit2')}</li>
                      <li>✓ {t('claimBenefit3')}</li>
                    </ul>
                    <IntentLink
                      href="/contact-us"
                      data-slot="button"
                      data-v="op"
                    >
                      {t('claimCta')}
                    </IntentLink>
                  </>
                )}
              </div>

              {/* Card 4: Similar Merchants */}
              {similarMerchants.length > 0 && (
                <div data-slot="card" data-testid="merchant-sidebar-similar">
                  <header>
                    <span>{t('sidebarSimilarTitle')}</span>
                  </header>
                  {similarMerchants.map((sim) => {
                    const simHref = resolveSimilarMerchantHref(sim.id);
                    return (
                      <div key={sim.id} className={styles.sr}>
                        <div>
                          {simHref ? (
                            <IntentLink href={simHref} data-slot="link">
                              <ContentText text={sim.name} locale={locale} />
                            </IntentLink>
                          ) : (
                            <div>
                              <ContentText text={sim.name} locale={locale} />
                            </div>
                          )}
                          <StarRating
                            value={sim.ratingStar}
                            count={
                              sim.reviewCount > 0 ? sim.reviewCount : undefined
                            }
                            variant="single"
                            size="sm"
                          />
                        </div>
                        <span data-p="1">{sim.platform}</span>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Card 5: Top Deals at This Store */}
              {sidebarTopDeals.length > 0 && (
                <div data-slot="card" data-testid="merchant-sidebar-top-deals">
                  <header>
                    <span>{t('sidebarTopDealsTitle')}</span>
                  </header>
                  {sidebarTopDeals.map((deal) => (
                    <div key={deal.key} className={styles.sr}>
                      <div>
                        {deal.href ? (
                          <IntentLink href={deal.href} data-slot="link">
                            <ContentText text={deal.title} locale={locale} />
                          </IntentLink>
                        ) : (
                          <div>
                            <ContentText text={deal.title} locale={locale} />
                          </div>
                        )}
                        {deal.rating != null && (
                          <StarRating
                            value={deal.rating}
                            variant="single"
                            size="sm"
                          />
                        )}
                      </div>
                      <strong data-g="1">{deal.price}</strong>
                    </div>
                  ))}
                </div>
              )}
            </aside>
          </div>
        </div>
      </section>

      <CompareTrayBar />
    </PageShell>
  );
}
