import type { Metadata } from 'next';
import { startRenderTiming } from '@/lib/render-timing';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { discountVerdictCopy } from '@/lib/discount-verdict-copy';
import { formatSoldCount, hasSoldCount } from '@/lib/sold-count';
import AnalyzerText from '@/components/reviews/AnalyzerText';
import { Link } from '@/lib/navigation';
import { buildAffiliateOutboundLink } from '@/lib/affiliate-outbound';
import { IntentLink } from '@/components/elementary/IntentLink';
import StoreBadge, { StoreLogoIcon } from '@/components/elementary/StoreBadge';
import {
  isCanonicalCategorySlug,
  resolveMerchantReviewProductTitle,
  resolveProductImageUrl,
} from '@/lib/rate-api';
import {
  ALL_CANONICAL_CATEGORY_SLUGS,
  MAX_VALID_VND_PRICE,
  sizedStoreImageUrl,
} from '@/lib/rate-domain-core';
import { deviceImageSrcSet } from '@/lib/device-images';
import {
  getCachedMerchantProfileById,
  getCachedPopulatedCategorySlugs,
  getCrossPlatformDealRadar,
} from '@/server/rate';
import { getItemSlugsFor } from '@/server/rate/item-directory';
import { getMerchantBusinessClaimStatus } from '@/server/rate/business-claim';
import { cleanVariantKey } from '@/lib/item-page';
import {
  EMPTY_MERCHANT_BAIT_SIGNAL,
  evaluateListingSeoBaitFallback,
  mergeMerchantBaitSignals,
} from '@/lib/merchant-bait-signals';
import { MerchantBaitReportTrigger } from '@/components/merchants/BaitPriceReportModal';
import {
  EMPTY_RADAR_SIGNAL,
  buildRadarIndex,
  getRadarSignal,
  resolveRadarProductHref,
  selectMerchantRadar,
} from '@/lib/deal-radar';
import RadarBadge from '@/components/radar/RadarBadge';
import PageShell from '../../components/page-shell';
import CompareTrayBar from '@/components/compare/CompareTrayBar';
import MerchantShareAuditButton from '@/components/merchants/MerchantShareAuditButton';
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
import {
  BsArrowDownCircle,
  BsBoxSeam,
  BsCheckCircleFill,
  BsExclamationTriangle,
  BsPeopleFill,
  BsShieldCheck,
} from 'react-icons/bs';
import { SpriteIcon } from '@/components/elementary/IconSprite';
import { isPendingReview, sanitizeSellerReply } from '@/lib/review-display';
import {
  hasReviewRiskEvidence,
  knownDosafeRiskScore,
  merchantRiskTone,
  reviewRiskScoreOrNull,
  type MerchantRiskTone,
} from '@/lib/merchant-risk-tone';
import { isOfferUnavailable } from '@/lib/product-market-stats';
import ContentText from '@/components/elementary/ContentText';
import { contentLang } from '@/lib/content-lang';
import ClientMessages from '@/components/providers/ClientMessages';
import JsonLd from '@/components/seo/JsonLd';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import {
  MAX_TITLE_LENGTH,
  buildMerchantDetailJsonLd,
  defaultOpenGraph,
  fitTitle,
  fitDescription,
  shortenName,
} from '@/lib/seo';
import {
  formatDecimal,
  formatListingPrice,
  formatNumber,
  formatPercent,
  formatPlainPercent,
  formatPriceVnd,
  sanitizeCurrencyPriceValue,
  toFormatLocale,
} from '@/lib/locale-format';
import { localizedDealProductName } from '@/lib/product-display-title';
import { resolveListingPriceCurrency } from '@/lib/rate-domain-core';
import ProductImage from '@/components/elementary/ProductImage';
import StarRating from '@/components/elementary/StarRating';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import styles from './merchant-profile.module.css';

// Cached after the first request, refreshed every 5 minutes or when the
// worker revalidates its cache tags (DOS/Rate#491).
export const revalidate = 300;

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
        className={
          unavailable || safeCurrentPrice == null
            ? styles.priceValMuted
            : styles.priceVal
        }
        data-testid="merchant-profile-recorded-price"
      >
        {priceDisplay}
      </div>
      {origPriceDisplay && !unavailable && (
        <div className={styles.priceOrig}>{origPriceDisplay}</div>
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
const PRODUCT_ROUTE_HREF_RE = new RegExp(
  `^(?:\\/(?:vi|en|cs))?\\/(${ALL_CANONICAL_CATEGORY_SLUGS.join('|')})\\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,119})(?:\\?([^#]*))?(?:#.*)?$`,
  'i'
);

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
  const { locale, id } = await params;
  const t = await getTranslations({ locale, namespace: 'merchants' });
  const merchant = await getCachedMerchantProfileById(id);
  if (!merchant) {
    return {
      title: t('notFoundTitle'),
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

  return {
    // The store name first; the platform, the site name, then the score
    // give way to fit a search result (DOS/Rate#782). The share card keeps
    // the full title.
    title: fitTitle(
      [
        fullTitle,
        `${shortTitle} | Rate.vn`,
        shortTitle,
        `${merchant.name} | Rate.vn`,
        shortenName(merchant.name, MAX_TITLE_LENGTH, locale),
      ],
      undefined,
      locale
    ),
    description,
    alternates: {
      canonical: canonicalUrl,
    },
    openGraph: {
      ...defaultOpenGraph(normalizeRateLocale(locale)),
      title: fullTitle,
      description,
      url: canonicalUrl,
    },
  };
}

export default async function MerchantProfilePage({
  params,
}: {
  params: PageParams;
}) {
  const { locale, id } = await params;
  setRequestLocale(locale);
  const t = await getTranslations({ locale, namespace: 'merchants' });
  const tVerdict = await getTranslations({
    locale,
    namespace: 'priceVerdict',
  });
  // One log line of read timings per cache-miss render, as the product
  // page writes (DOS/Rate#1344). The key is the merchant id from the URL,
  // cut short: any string reaches this page.
  const timing = startRenderTiming('merchant', id.slice(0, 64));
  const [merchant, dealRadar, populatedCategorySlugs] = await Promise.all([
    timing.time('merchant', getCachedMerchantProfileById(id)),
    timing.time(
      'dealRadar',
      getCrossPlatformDealRadar({ categorySlug: 'all', limit: 50 })
    ),
    timing.time('populatedCategories', getCachedPopulatedCategorySlugs()),
  ]);

  if (!merchant) {
    timing.done();
    notFound();
  }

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
    itemSlugBySlug,
    claimStatus,
    linkedBusiness,
    similarMerchants,
    sellerReplyByReviewId,
  ] = await Promise.all([
    productSlugs.length > 0
      ? timing.time('itemSlugs', getItemSlugsFor(productSlugs))
      : Promise.resolve(null),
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

  // A store with neither a DOSafe score nor analysed reviews has no trust
  // score: a neutral "no data" tag, never "high trust" (DOS/Rate#1484).
  const trustScore = normalizeMerchantTrustScore(merchant.trust_score);
  const trustLevelLabel =
    trustScore == null
      ? t('trustNoData')
      : trustScore >= 80
        ? t('trustHigh')
        : trustScore > 50
          ? t('trustModerate')
          : t('trustRisk');

  const trustBadgeVariant: NonNullable<BadgeProps['variant']> =
    trustScore == null
      ? 'secondary'
      : trustScore >= 80
        ? 'success'
        : trustScore > 50
          ? 'warning'
          : 'danger';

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
  const reviewRiskScore = resolveMerchantReviewRiskScore(merchant);
  const reviewTone: MerchantRiskTone | 'unknown' =
    reviewRiskScore == null ? 'unknown' : merchantRiskTone(reviewRiskScore);

  const scamBadgeVariant: NonNullable<BadgeProps['variant']> =
    scamTone === 'unknown'
      ? 'secondary'
      : scamTone === 'good'
        ? 'success'
        : scamTone === 'warn'
          ? 'warning'
          : 'danger';

  const reviewBadgeVariant: NonNullable<BadgeProps['variant']> =
    reviewTone === 'unknown'
      ? 'secondary'
      : reviewTone === 'good'
        ? 'success'
        : reviewTone === 'warn'
          ? 'warning'
          : 'danger';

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
  const storeOutbound = merchant.url
    ? buildAffiliateOutboundLink(merchant.url, {
        placement: 'merchant_profile',
      })
    : null;
  const storeHost = extractStoreHost(merchant.url);
  const cleanLocation = merchant.location?.trim() || null;
  const cleanShopId = merchant.platform_shop_id?.trim() || null;

  // First 10 listings render in ISR SSR HTML; overflow pages load on demand so
  // revalidate = 300 stays 100% ISR-cached (no searchParams opt-out).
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
    const href = resolveRadarProductHref(g);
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
    const pricedInStock = merchant.listings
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
        ? resolveMerchantProductHref({
            categorySlug: item.master_product.category_slug,
            productSlug: item.master_product.slug,
            itemSlugBySlug,
          })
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
  const merchantJsonLd = buildMerchantDetailJsonLd({
    id: merchant.id,
    name: merchant.name,
    description: merchantDescription,
    externalUrl: merchant.url,
    homeLabel: t('breadcrumbHome'),
    merchantsLabel: t('breadcrumbMerchantsShort'),
    ratingStar: merchant.rating_star,
    totalReviews: brk.total_reviews,
    recentReviews: merchant.recent_reviews,
  });

  return (
    <ClientMessages scope="merchantProfile">
      <PageShell
        locale={locale}
        populatedCategorySlugs={populatedCategorySlugs}
      >
        <JsonLd data={merchantJsonLd} />

        <section className={styles.sec}>
          <div className={styles.mp}>
            {/* Breadcrumb */}
            <nav
              aria-label={t('breadcrumbAriaLabel')}
              data-testid="breadcrumb"
              className={styles.crumbNav}
            >
              <ol className={`${styles.crumbList} m-[0px]!`}>
                <li>
                  <IntentLink
                    href="/"
                    data-slot="link"
                    className={`${styles.crumbLnk} min-h-[24px] lg:min-h-0`}
                  >
                    {t('breadcrumbHome')}
                  </IntentLink>
                </li>
                <li aria-hidden="true">/</li>
                <li>
                  <IntentLink
                    href="/merchants"
                    data-slot="link"
                    className={styles.crumbLnk}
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
              <div className={styles.main}>
                {/* 1. Business Hero Card */}
                <div
                  className={`rate-scoreboard-dark rate-surface-dark ${styles.hero}`}
                >
                  <div className={styles.heroTop}>
                    <StoreLogoIcon platform={merchant.platform} size="xl" />
                    <div className={styles.flex1}>
                      <div className={styles.heroBadges}>
                        <StoreBadge
                          platform={merchant.platform}
                          locale={locale}
                          size="sm"
                          showSeller={false}
                        />
                        {isClaimedBusiness ? (
                          <Badge variant="success">
                            <BsCheckCircleFill aria-hidden="true" />
                            {t('verifiedBusinessBadge')}
                          </Badge>
                        ) : merchant.is_official ? (
                          <Badge variant="success">
                            <BsCheckCircleFill aria-hidden="true" />
                            {t('officialMallLabel')}
                          </Badge>
                        ) : (
                          <Badge variant="outline">
                            {t('unclaimedBusinessBadge')}
                          </Badge>
                        )}
                        {isClaimedBusiness && merchant.is_official && (
                          <Badge variant="outline">
                            {t('officialMallLabel')}
                          </Badge>
                        )}
                      </div>
                      <h1 className={`${styles.heroH1} mt-[0px]!`}>
                        <ContentText text={merchant.name} locale={locale} />
                      </h1>
                      <div className={styles.heroMeta}>
                        <span className={styles.heroStat}>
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
                          <span className={styles.heroStat}>
                            <BsPeopleFill
                              aria-hidden="true"
                              className="text-ink-info"
                            />
                            <strong>
                              {formatNumber(merchant.follower_count, locale)}
                            </strong>{' '}
                            {t('followers')}
                          </span>
                        )}
                        <span className={styles.heroStat}>
                          <BsBoxSeam
                            aria-hidden="true"
                            className="text-ink-success"
                          />
                          <strong>
                            {t('modelsCountUnit', {
                              count: merchant.product_count,
                            })}
                          </strong>
                        </span>
                      </div>
                    </div>
                  </div>
                  <nav aria-label={t('jumpNavAria')} className={styles.jump}>
                    <a href="#mer-reviews">
                      {merchant.recent_reviews.length > 0
                        ? t('jumpNavReviews', {
                            count: merchant.recent_reviews.length,
                          })
                        : t('jumpNavReviewsEmpty')}
                    </a>
                    <a href="#mer-info">{t('jumpNavInfo')}</a>
                    <a href="#mer-products">
                      {t('jumpNavProducts', { count: totalListings })}
                    </a>
                  </nav>
                </div>

                {/* 2. Business Reviews Section (PRIMARY) */}
                <Card id="mer-reviews" className={styles.card}>
                  <div className={styles.cardHead}>
                    <div>
                      <h2 className={`${styles.cardH2} text-fg-primary!`}>
                        <SpriteIcon
                          name="graphUpArrow"
                          aria-hidden="true"
                          className="text-ink-primary"
                        />
                        {t('reviewsSectionTitle', {
                          count: merchant.recent_reviews.length,
                        })}
                      </h2>
                      <p className={`${styles.cardSub} text-fg-secondary!`}>
                        {t('reviewsSectionSubtitle')}
                      </p>
                    </div>
                    <Badge
                      variant={reviewBadgeVariant}
                      className={styles.riskBadge}
                      data-testid="merchant-review-risk-badge"
                      data-tone={reviewTone}
                    >
                      {reviewRiskScore == null
                        ? t('reviewRiskNoData')
                        : t('reviewRiskBadge', { score: reviewRiskScore })}
                    </Badge>
                  </div>

                  <div className={styles.revSubRow}>
                    <p
                      className={`${styles.revSum} text-fg-secondary!`}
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
                    <MerchantBaitReportTrigger
                      merchantId={merchant.id}
                      merchantName={merchant.name}
                    />
                  </div>

                  {baitSignal.hasAnyBaitWarning && (
                    <div
                      role="note"
                      data-testid="merchant-bait-price-warning"
                      className={styles.baitBox}
                    >
                      <div className="mb-[4px] flex flex-wrap items-center gap-[6px]">
                        <Badge variant="warning">
                          {t('baitPriceWarningTitle')}
                        </Badge>
                      </div>
                      {(baitSignal.hasSeoBaitOutOfStock ||
                        baitSignal.hasHighBaitPriceRatio) && (
                        <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-primary!">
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
                        <p
                          data-testid="merchant-community-bait-summary"
                          className="mt-[4px]! mb-[0px]! text-[13px]! leading-[1.5]! text-fg-primary!"
                        >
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
                          <span
                            className={styles.segGood}
                            style={{ width: `${goodBarPct}%` }}
                          />
                        )}
                        {warnBarPct > 0 && (
                          <span
                            className={styles.segWarn}
                            style={{ width: `${warnBarPct}%` }}
                          />
                        )}
                        {badBarPct > 0 && (
                          <span
                            className={styles.segBad}
                            style={{ width: `${badBarPct}%` }}
                          />
                        )}
                      </div>
                      <div className={styles.authStats}>
                        <span>
                          <strong className={styles.authGood}>
                            {brk.authentic_count}
                          </strong>{' '}
                          {t('statAuthentic')}
                        </span>
                        {brk.coin_spam_count > 0 && (
                          <span>
                            <strong className={styles.authWarn}>
                              {brk.coin_spam_count}
                            </strong>{' '}
                            {t('statCoinSpam')}
                          </span>
                        )}
                        {brk.seeding_fake_count > 0 && (
                          <span>
                            <strong className={styles.authBad}>
                              {brk.seeding_fake_count}
                            </strong>{' '}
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
                            ? resolveMerchantProductHref({
                                categorySlug: rev.master_category_slug,
                                productSlug: rev.master_slug,
                                hash: '#jreviews-section',
                                itemSlugBySlug,
                              })
                            : null;
                          const flagBadge: {
                            label: string;
                            variant: NonNullable<BadgeProps['variant']>;
                          } = isPendingReview(rev)
                            ? {
                                label: t('flagPendingAnalysis'),
                                variant: 'info',
                              }
                            : rev.flag_category === 'low_value_coin_spam'
                              ? {
                                  label: t('flagCoinSpam'),
                                  variant: 'warning',
                                }
                              : rev.flag_category === 'seeding_fake'
                                ? {
                                    label: t('flagSeedingFake'),
                                    variant: 'danger',
                                  }
                                : {
                                    label: t('flagAuthenticWeight', {
                                      weight: formatDecimal(
                                        rev.helpfulness_weight,
                                        locale,
                                        2
                                      ),
                                    }),
                                    variant: 'success',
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
                              className={
                                isAuthentic
                                  ? styles.revCard
                                  : styles.revCardMuted
                              }
                            >
                              <div className={styles.revHead}>
                                <div>
                                  <div className={styles.revAuthor}>
                                    <ContentText
                                      text={rev.author_name}
                                      locale={locale}
                                    />
                                  </div>
                                  {revProductHref ? (
                                    <Link
                                      href={revProductHref}
                                      data-slot="link"
                                      className={styles.revLnk}
                                    >
                                      <ContentText
                                        text={revProductTitle}
                                        locale={locale}
                                      />
                                    </Link>
                                  ) : (
                                    <div className={styles.mutedSm}>
                                      <ContentText
                                        text={revProductTitle}
                                        locale={locale}
                                      />
                                    </div>
                                  )}
                                </div>
                                <StarRating value={rev.rating_star} size="sm" />
                              </div>

                              <p
                                className={styles.revBody}
                                lang={contentLang(rev.comment, locale)}
                              >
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
                                  <div
                                    className={styles.bizReplyHead}
                                    lang={contentLang(merchant.name, locale)}
                                  >
                                    {t('sellerReplyTitle', {
                                      name: merchant.name,
                                    })}
                                  </div>
                                  <div
                                    className={styles.bizReplyBody}
                                    lang={contentLang(sellerReply, locale)}
                                  >
                                    {sellerReply}
                                  </div>
                                </div>
                              )}

                              <div className={styles.revFoot}>
                                <Badge variant={flagBadge.variant}>
                                  {flagBadge.label}
                                </Badge>
                                {rev.reason && (
                                  <span className={styles.mutedSm}>
                                    <AnalyzerText text={rev.reason} />
                                  </span>
                                )}
                              </div>
                            </article>
                          );
                        })}
                      </div>
                    </>
                  )}
                </Card>

                {/* 3. Business Info, DOSafe Safety & Deal Radar Section */}
                <Card id="mer-info" className={styles.card}>
                  <div className={styles.cardHead}>
                    <div>
                      <h2 className={`${styles.cardH2} text-fg-primary!`}>
                        <BsShieldCheck
                          aria-hidden="true"
                          className="text-ink-success"
                        />
                        {t('businessInfoTitle')}
                      </h2>
                      <p className={`${styles.cardSub} text-fg-secondary!`}>
                        {t('layer1Desc')}
                      </p>
                    </div>
                    <Badge
                      variant={scamBadgeVariant}
                      className={styles.riskBadge}
                      data-testid="merchant-scam-badge"
                      data-tone={scamTone}
                    >
                      {dosafeScore == null
                        ? t('scamRiskBadgeNoData')
                        : t('scamRiskBadge', { score: dosafeScore })}
                    </Badge>
                  </div>

                  <dl className={styles.infoGrid}>
                    <div className={styles.infoRow}>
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
                    <div className={styles.infoRow}>
                      <dt>{t('entityVerificationLabel')}</dt>
                      <dd>
                        {merchant.is_official
                          ? t('entityOfficial')
                          : t('standardShopLabel')}
                      </dd>
                    </div>
                    <div className={styles.infoRow}>
                      <dt>{t('businessClaimLabel')}</dt>
                      <dd>
                        {isClaimedBusiness
                          ? t('verifiedBusinessBadge')
                          : t('unclaimedBusinessBadge')}
                      </dd>
                    </div>
                    <div className={styles.infoRow}>
                      <dt>{t('piiProtectionLabel')}</dt>
                      <dd className="text-fg-secondary">
                        {t('piiProtectionValue')}
                      </dd>
                    </div>
                    {cleanShopId && (
                      <div className={styles.infoRow}>
                        <dt>{t('shopIdLabel')}</dt>
                        <dd>
                          <code>{cleanShopId}</code>
                        </dd>
                      </div>
                    )}
                    {cleanLocation && (
                      <div className={styles.infoRow}>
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
                    <div className={styles.radarHead}>
                      <div className={styles.radarBadges}>
                        <Badge variant="warning">
                          {t('profileRadarBadge')}
                        </Badge>
                        <Badge variant="success">
                          {t('profileRadarGenuineCount', {
                            count: merchantGenuineDeals.length,
                          })}
                        </Badge>
                        <Badge
                          variant={
                            merchantFakeTraps.length > 0
                              ? 'danger'
                              : 'secondary'
                          }
                        >
                          {merchantFakeTraps.length > 0
                            ? t('profileRadarFakeCount', {
                                count: merchantFakeTraps.length,
                              })
                            : t('profileRadarZeroFake')}
                        </Badge>
                      </div>
                      <Button
                        variant="outline-primary"
                        size="sm"
                        wrap
                        className={`${styles.tblBtn} min-h-[44px]`}
                        asChild
                      >
                        <IntentLink href="/deals">
                          {t('openRadar10PlatformsBtn')}
                        </IntentLink>
                      </Button>
                    </div>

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
                          const dealProductHref = resolveRadarProductHref(g);
                          return (
                            <div
                              key={g.id}
                              className={`${styles.radarRow} ${styles.radarGood}`}
                            >
                              <div className={styles.radarInfo}>
                                {dealProductHref ? (
                                  <Link
                                    href={dealProductHref}
                                    data-slot="link"
                                    className={styles.radarLnk}
                                  >
                                    <BsArrowDownCircle aria-hidden="true" />
                                    {localizedDealProductName(g, locale)}
                                  </Link>
                                ) : (
                                  <span className={styles.radarLnk}>
                                    <BsArrowDownCircle aria-hidden="true" />
                                    {localizedDealProductName(g, locale)}
                                  </span>
                                )}
                                {gMinPrice != null && gMedianPrice != null && (
                                  <div className={styles.mutedXs}>
                                    {t('low60dAndMedian', {
                                      min: formatNumber(gMinPrice, locale),
                                      median: formatNumber(
                                        gMedianPrice,
                                        locale
                                      ),
                                    })}
                                  </div>
                                )}
                              </div>
                              <div className={styles.radarRight}>
                                <div className={styles.radarPriceGood}>
                                  {formatMerchantPagePriceVnd(
                                    g.priceCurrent,
                                    locale
                                  )}
                                </div>
                                <Badge
                                  variant="success"
                                  className={styles.nowrap}
                                >
                                  {t('vsMedianBadge', {
                                    pct: formatPlainPercent(
                                      g.savingsVsMedianPct,
                                      locale
                                    ),
                                  })}
                                </Badge>
                              </div>
                            </div>
                          );
                        })}
                        {merchantFakeTraps.slice(0, 4).map((tItem) => {
                          const trapOrigPrice = sanitizeMerchantPagePriceVnd(
                            tItem.priceOriginal
                          );
                          const trapProductHref =
                            resolveRadarProductHref(tItem);
                          return (
                            <div
                              key={tItem.id}
                              className={`${styles.radarRow} ${styles.radarBad}`}
                            >
                              <div className={styles.radarInfo}>
                                {trapProductHref ? (
                                  <Link
                                    href={trapProductHref}
                                    data-slot="link"
                                    className={styles.radarLnk}
                                  >
                                    <BsExclamationTriangle aria-hidden="true" />
                                    {localizedDealProductName(tItem, locale)}
                                  </Link>
                                ) : (
                                  <span className={styles.radarLnk}>
                                    <BsExclamationTriangle aria-hidden="true" />
                                    {localizedDealProductName(tItem, locale)}
                                  </span>
                                )}
                                {trapOrigPrice != null && (
                                  <div className={styles.mutedXs}>
                                    {t('inflatedOriginalPrice', {
                                      price: formatNumber(
                                        trapOrigPrice,
                                        locale
                                      ),
                                    })}
                                  </div>
                                )}
                              </div>
                              <div className={styles.radarRight}>
                                <div className={styles.radarPriceBad}>
                                  {formatMerchantPagePriceVnd(
                                    tItem.priceCurrent,
                                    locale
                                  )}
                                </div>
                                <Badge
                                  variant="danger"
                                  className={styles.nowrap}
                                >
                                  {t('fakeMarkupBadge', {
                                    pct: formatPlainPercent(
                                      tItem.fakeMarkupPct,
                                      locale
                                    ),
                                  })}
                                </Badge>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div className={styles.radarEmpty}>
                        {t('profileRadarCleanNote')}
                      </div>
                    )}
                  </div>
                </Card>

                {/* 4. Secondary Section: Paginated Products Sold Here */}
                <Card id="mer-products" className={styles.card}>
                  <div className={styles.cardHead}>
                    <div>
                      <h2 className={`${styles.cardH2} text-fg-primary!`}>
                        {t('listingsSectionTitle', { count: totalListings })}
                      </h2>
                      <p className={`${styles.cardSub} text-fg-secondary!`}>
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
                  </div>

                  {totalListings === 0 ? (
                    <div className={styles.emptyLine}>{t('noListingsYet')}</div>
                  ) : (
                    <>
                      <div className={styles.tblWrap}>
                        <table className={styles.tbl}>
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
                                sanitizeMerchantPagePriceVnd(
                                  item.price_current
                                );
                              const unavailable = isOfferUnavailable(item);
                              const da =
                                unavailable || safeCurrentPrice == null
                                  ? null
                                  : item.discount_analysis;
                              const safeHistoricalMinPrice =
                                sanitizeMerchantPagePriceVnd(
                                  da?.historical_min_price
                                );
                              const verdictVariant: NonNullable<
                                BadgeProps['variant']
                              > =
                                da?.verdict === 'fake_discount'
                                  ? 'danger'
                                  : da?.verdict === 'suspicious_discount'
                                    ? 'warning'
                                    : da?.verdict === 'genuine_deal'
                                      ? 'success'
                                      : 'secondary';
                              const resolvedImg = sizedStoreImageUrl(
                                resolveProductImageUrl(
                                  item.master_product?.slug,
                                  item.image
                                ),
                                128
                              );
                              const masterProductHref = item.master_product
                                ? resolveMerchantProductHref({
                                    categorySlug:
                                      item.master_product.category_slug,
                                    productSlug: item.master_product.slug,
                                    itemSlugBySlug,
                                  })
                                : null;
                              const masterReviewsHref = item.master_product
                                ? resolveMerchantProductHref({
                                    categorySlug:
                                      item.master_product.category_slug,
                                    productSlug: item.master_product.slug,
                                    hash: '#jreviews-section',
                                    itemSlugBySlug,
                                  })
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
                                      ? getRadarSignal(
                                          radarIndex,
                                          canonicalSlug
                                        )
                                      : direct;
                                  })()
                                : EMPTY_RADAR_SIGNAL;
                              const listingOutbound =
                                buildAffiliateOutboundLink(item.url, {
                                  placement: 'merchant_listing',
                                });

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
                                        alt={item.title}
                                        lang={contentLang(item.title, locale)}
                                        className={styles.img}
                                        fallback={
                                          <span
                                            className={styles.imgFb}
                                            aria-hidden="true"
                                          >
                                            <BsBoxSeam aria-hidden="true" />
                                          </span>
                                        }
                                      />
                                      <div>
                                        <div
                                          className={styles.itemTitle}
                                          lang={contentLang(item.title, locale)}
                                        >
                                          {item.title}
                                        </div>
                                        <div className={styles.mutedXs}>
                                          {hasSoldCount(
                                            item.historical_sold
                                          ) && (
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
                                    {item.master_product &&
                                    masterProductHref ? (
                                      <div>
                                        <div className={styles.m}>
                                          <Link
                                            href={masterProductHref}
                                            data-slot="link"
                                            className={styles.lnk}
                                          >
                                            {item.master_product
                                              .display_names?.[
                                              toFormatLocale(locale)
                                            ] ?? item.master_product.name}
                                          </Link>
                                          <RadarBadge
                                            signal={listingRadarSignal}
                                          />
                                        </div>
                                        <div className={styles.mutedXs}>
                                          {t('lowestMarketPriceLabel')}{' '}
                                          <strong className={styles.tabStrong}>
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
                                      <span className={styles.mutedSm}>
                                        {t('unclusteredLabel')}
                                      </span>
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
                                      <Badge
                                        variant="secondary"
                                        className={styles.unavailBadge}
                                        title={t('listingUnavailableTitle')}
                                      >
                                        {item.availability === 'discontinued'
                                          ? t('listingDiscontinuedBadge')
                                          : t('listingUnavailableBadge')}
                                      </Badge>
                                    )}
                                  </td>
                                  <td
                                    data-label={t('colPromoAudit')}
                                    className="overflow-hidden lg:overflow-visible"
                                  >
                                    {unavailable ? (
                                      <Badge
                                        variant="secondary"
                                        className={styles.nowrap}
                                      >
                                        {t('listingUnavailableAudit')}
                                      </Badge>
                                    ) : da ? (
                                      <div>
                                        <Badge
                                          variant={verdictVariant}
                                          className={styles.nowrap}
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
                                        </Badge>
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
                                      <Badge
                                        variant="secondary"
                                        className={styles.nowrap}
                                      >
                                        {t('collectingHistoryBadge')}
                                      </Badge>
                                    )}
                                  </td>
                                  <td
                                    data-label={t('colAuditAndSource')}
                                    className="overflow-hidden lg:overflow-visible"
                                  >
                                    <div className={styles.acts}>
                                      {masterReviewsHref && (
                                        <Button
                                          variant="outline-primary"
                                          size="sm"
                                          className={styles.tblBtn}
                                          asChild
                                        >
                                          <Link href={masterReviewsHref}>
                                            {t('viewReviewsAndPricesBtn')}
                                          </Link>
                                        </Button>
                                      )}
                                      <Button
                                        variant="outline"
                                        size="sm"
                                        className={styles.tblBtn}
                                        asChild
                                      >
                                        <a
                                          href={listingOutbound.href}
                                          target="_blank"
                                          rel={
                                            listingOutbound.isAffiliate
                                              ? 'noopener noreferrer sponsored'
                                              : 'noopener noreferrer'
                                          }
                                        >
                                          {t('verifySourceBtn')}
                                        </a>
                                      </Button>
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
                        />
                      )}
                    </>
                  )}
                </Card>
              </div>

              {/* RIGHT PERSISTENT STICKY SIDEBAR */}
              <aside className={styles.side}>
                {/* Card 1: DOSafe Trust Shield & Business Scorebox */}
                <Card
                  className={styles.sCard}
                  data-testid="merchant-sidebar-trust-shield"
                >
                  <div className={styles.sHead}>
                    <span className={styles.sHeadTitle} data-tone={scamTone}>
                      <BsShieldCheck aria-hidden="true" />
                      {t('sidebarScoreboxTitle')}
                    </span>
                    <Badge variant={scamBadgeVariant}>
                      {scamTone === 'unknown'
                        ? t('trustNoData')
                        : scamTone === 'good'
                          ? t('dosafeZero')
                          : t('dosafeAlert')}
                    </Badge>
                  </div>
                  <div className={styles.sScoreRow}>
                    <StarRating
                      value={merchant.rating_star}
                      size="md"
                      emptyLabel={t('notUpdatedYet')}
                    />
                    {trustScore != null && (
                      <div
                        className={styles.sScoreNum}
                        data-testid="merchant-trust-score"
                      >
                        {trustScore}
                        <span className={styles.sScoreDen}>/100</span>
                      </div>
                    )}
                  </div>
                  <div className={styles.sBadgeWrap}>
                    <Badge
                      variant={trustBadgeVariant}
                      data-testid="merchant-trust-label"
                    >
                      {trustLevelLabel}
                    </Badge>
                  </div>
                  <div className={styles.shieldRow}>
                    {t('sidebarTrustShieldDesc')}
                  </div>
                  {authenticPct != null && (
                    <div className={styles.sAuthSum}>
                      {t('sidebarAuthenticSummary', {
                        count: brk.authentic_count,
                        pct: formatPercent(authenticPct, locale),
                      })}
                    </div>
                  )}
                  <div className={styles.sBtns}>
                    {storeOutbound && (
                      <Button
                        variant="outline"
                        size="sm"
                        wrap
                        className={styles.btnFull}
                        asChild
                      >
                        <a
                          href={storeOutbound.href}
                          target="_blank"
                          rel={
                            storeOutbound.isAffiliate
                              ? 'noopener noreferrer sponsored'
                              : 'noopener noreferrer'
                          }
                        >
                          {t('verifySourceOnPlatform', {
                            platform: merchant.platform.toUpperCase(),
                          })}
                        </a>
                      </Button>
                    )}
                    <MerchantShareAuditButton
                      merchantName={merchant.name}
                      platform={merchant.platform}
                      platformShopId={merchant.platform_shop_id}
                      isOfficial={merchant.is_official}
                      trustScore={trustScore}
                      trustLevelLabel={trustLevelLabel}
                      dosafeRiskScore={dosafeScore}
                      reviewSeedingRiskScore={reviewRiskScore}
                      authenticReviews={brk.authentic_count}
                      totalReviews={brk.total_reviews}
                      flaggedReviews={Math.max(
                        0,
                        brk.total_reviews - brk.authentic_count
                      )}
                      productCount={merchant.product_count}
                      genuineDealCount={merchantGenuineDeals.length}
                      fakeSaleTrapCount={merchantFakeTraps.length}
                    />
                  </div>
                </Card>

                {/* Card 2: Official Store & Contact */}
                <Card className={styles.sCard}>
                  <div className={styles.sHead}>
                    <span>{t('sidebarOfficialTitle')}</span>
                  </div>
                  <div className={styles.sRow}>
                    <span>{t('sidebarPlatformLabel')}</span>
                    <StoreBadge
                      platform={merchant.platform}
                      locale={locale}
                      size="sm"
                      showSeller={false}
                    />
                  </div>
                  {(storeHost || cleanShopId) && (
                    <div className={styles.sRow}>
                      <span>{t('sidebarStoreUrlLabel')}</span>
                      {storeOutbound && storeHost ? (
                        <a
                          href={storeOutbound.href}
                          target="_blank"
                          rel={
                            storeOutbound.isAffiliate
                              ? 'noopener noreferrer sponsored'
                              : 'noopener noreferrer'
                          }
                          className={styles.storeHostLnk}
                        >
                          {storeHost} ↗
                        </a>
                      ) : (
                        <code>{cleanShopId}</code>
                      )}
                    </div>
                  )}
                  <div className={styles.sRow}>
                    <span>{t('sidebarActiveListingsLabel')}</span>
                    <strong className={styles.sVal}>
                      {formatNumber(totalListings, locale)}
                    </strong>
                  </div>
                  {merchantGenuineDeals.length > 0 && (
                    <div className={styles.sRow}>
                      <span>{t('sidebarBestDealsLabel')}</span>
                      <strong className={styles.dealPrice}>
                        {formatNumber(merchantGenuineDeals.length, locale)}
                      </strong>
                    </div>
                  )}
                  {merchant.follower_count > 0 && (
                    <div className={styles.sRow}>
                      <span>{t('followers')}</span>
                      <strong className={styles.sVal}>
                        {formatNumber(merchant.follower_count, locale)}
                      </strong>
                    </div>
                  )}
                  {cleanLocation && (
                    <div className={styles.sRow}>
                      <span>{t('locationLabel')}</span>
                      <span className={styles.sLoc}>
                        <ContentText text={cleanLocation} locale={locale} />
                      </span>
                    </div>
                  )}
                </Card>

                {/* Card 3: Verified Business Profile Link & B2B Claim */}
                <Card
                  className={`${styles.sCard} ${styles.claim}`}
                  data-testid="merchant-claim-business-card"
                >
                  {linkedBusiness && (
                    <div className={styles.bizMeta}>
                      <div className={styles.bizMetaHead}>
                        <div className={styles.itemTitle}>
                          <ContentText
                            text={linkedBusiness.name}
                            locale={locale}
                          />
                        </div>
                        <Badge variant="success">
                          {t('verifiedBusinessBadge')}
                        </Badge>
                      </div>
                      {linkedBusiness.primaryDomain && (
                        <div className={styles.mutedXs}>
                          {linkedBusiness.primaryDomain}
                        </div>
                      )}
                      <Button
                        variant="outline-primary"
                        size="sm"
                        wrap
                        className={styles.btnFull}
                        asChild
                      >
                        <IntentLink
                          href={`/businesses/${linkedBusiness.slug}`}
                          data-testid="merchant-verified-business-link"
                        >
                          {t('viewVerifiedBusinessCta')}
                        </IntentLink>
                      </Button>
                    </div>
                  )}
                  {isClaimedBusiness ? (
                    <>
                      <div className={styles.sHead}>
                        <span>{t('claimedTitle')}</span>
                        <Badge variant="success">
                          {t('verifiedBusinessBadge')}
                        </Badge>
                      </div>
                      <p className={`${styles.claimP} text-fg-secondary!`}>
                        {t('claimedDesc')}
                      </p>
                      <Button
                        variant="outline"
                        size="sm"
                        wrap
                        className={styles.btnFull}
                        asChild
                      >
                        <IntentLink href="/contact-us">
                          {t('claimedCta')}
                        </IntentLink>
                      </Button>
                    </>
                  ) : (
                    <>
                      <div className={styles.sHead}>
                        <span>{t('claimTitle')}</span>
                        <Badge variant="brand">{t('claimBadgeB2b')}</Badge>
                      </div>
                      <p className={`${styles.claimP} text-fg-secondary!`}>
                        {t('claimDesc')}
                      </p>
                      <ul className={styles.claimList}>
                        <li>✓ {t('claimBenefit1')}</li>
                        <li>✓ {t('claimBenefit2')}</li>
                        <li>✓ {t('claimBenefit3')}</li>
                      </ul>
                      <Button
                        variant="outline-primary"
                        size="sm"
                        className={styles.btnFull}
                        asChild
                      >
                        <IntentLink href="/contact-us">
                          {t('claimCta')}
                        </IntentLink>
                      </Button>
                    </>
                  )}
                </Card>

                {/* Card 4: Similar Merchants */}
                {similarMerchants.length > 0 && (
                  <Card
                    className={styles.sCard}
                    data-testid="merchant-sidebar-similar"
                  >
                    <div className={styles.sHead}>
                      <span>{t('sidebarSimilarTitle')}</span>
                    </div>
                    {similarMerchants.map((sim) => (
                      <div key={sim.id} className={styles.sRow}>
                        <div className={styles.flex1}>
                          <IntentLink
                            href={`/merchants/${sim.id}`}
                            className={styles.simLink}
                          >
                            <ContentText text={sim.name} locale={locale} />
                          </IntentLink>
                          <StarRating
                            value={sim.ratingStar}
                            count={
                              sim.reviewCount > 0 ? sim.reviewCount : undefined
                            }
                            variant="single"
                            size="sm"
                          />
                        </div>
                        <span className={styles.simPlat}>{sim.platform}</span>
                      </div>
                    ))}
                  </Card>
                )}

                {/* Card 5: Top Deals at This Store */}
                {sidebarTopDeals.length > 0 && (
                  <Card
                    className={styles.sCard}
                    data-testid="merchant-sidebar-top-deals"
                  >
                    <div className={styles.sHead}>
                      <span>{t('sidebarTopDealsTitle')}</span>
                    </div>
                    {sidebarTopDeals.map((deal) => (
                      <div key={deal.key} className={styles.sRow}>
                        <div className={styles.flex1}>
                          {deal.href ? (
                            <IntentLink
                              href={deal.href}
                              data-slot="link"
                              className={styles.sideLnk}
                            >
                              <ContentText text={deal.title} locale={locale} />
                            </IntentLink>
                          ) : (
                            <div className={styles.sideLnk}>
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
                        <strong className={styles.dealPrice}>
                          {deal.price}
                        </strong>
                      </div>
                    ))}
                  </Card>
                )}
              </aside>
            </div>
          </div>
        </section>

        <CompareTrayBar />
      </PageShell>
    </ClientMessages>
  );
}
