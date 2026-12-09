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
import { cleanVariantKey } from '@/lib/item-page';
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
import {
  BsArrowDownCircle,
  BsBoxSeam,
  BsCheckCircleFill,
  BsExclamationTriangle,
  BsGraphUpArrow,
  BsPeopleFill,
  BsShieldCheck,
} from 'react-icons/bs';
import { isPendingReview } from '@/lib/review-display';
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
        className={`rate-tabular font-bold ${
          unavailable || safeCurrentPrice == null
            ? 'text-fg-secondary'
            : 'text-fg-primary'
        }`}
        data-testid="merchant-profile-recorded-price"
      >
        {priceDisplay}
      </div>
      {origPriceDisplay && !unavailable && (
        <div className="rate-tabular text-[13px] text-fg-secondary line-through">
          {origPriceDisplay}
        </div>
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
  const itemSlugBySlug =
    productSlugs.length > 0
      ? await timing.time('itemSlugs', getItemSlugsFor(productSlugs))
      : null;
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
  // No ratio without analysed reviews: 0 of 0 is not "100% authentic".
  const authenticPct =
    brk.total_reviews > 0
      ? Math.round((brk.authentic_count / brk.total_reviews) * 1000) / 10
      : null;
  // Same cut-offs as the home merchant cards (DOS/Rate#1140). A seller with
  // no DOSafe score has no tone: neither clean nor an alert (DOS/Rate#1479).
  const dosafeScore = resolveMerchantDosafeRiskScore(merchant);
  const scamTone: MerchantRiskTone | 'unknown' =
    dosafeScore == null ? 'unknown' : merchantRiskTone(dosafeScore);
  const reviewRiskScore = resolveMerchantReviewRiskScore(merchant);
  const reviewTone: MerchantRiskTone | 'unknown' =
    reviewRiskScore == null ? 'unknown' : merchantRiskTone(reviewRiskScore);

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

        <section className="bg-canvas py-[48px]!">
          <div className="mx-auto w-full max-w-[1320px] px-[12px] sm:px-[16px]">
            {/* Breadcrumb */}
            <nav
              aria-label={t('breadcrumbAriaLabel')}
              data-testid="breadcrumb"
              className="mb-[24px]"
            >
              <ol className="m-[0px]! flex list-none flex-wrap items-center gap-[8px] p-[0px]! text-[13px] text-fg-secondary">
                <li>
                  <IntentLink
                    href="/"
                    data-slot="link"
                    className="inline-flex min-h-[24px] items-center text-fg-secondary no-underline hover:text-fg-primary hover:underline lg:min-h-0"
                  >
                    {t('breadcrumbHome')}
                  </IntentLink>
                </li>
                <li aria-hidden="true" className="text-fg-muted">
                  /
                </li>
                <li>
                  <IntentLink
                    href="/merchants"
                    data-slot="link"
                    className="inline-flex min-h-[24px] items-center text-fg-secondary no-underline hover:text-fg-primary hover:underline lg:min-h-0"
                  >
                    {t('breadcrumbMerchantsShort')}
                  </IntentLink>
                </li>
                <li aria-hidden="true" className="text-fg-muted">
                  /
                </li>
                <li aria-current="page" className="font-medium text-fg-primary">
                  <ContentText text={merchant.name} locale={locale} />
                </li>
              </ol>
            </nav>

            {/* Merchant Header Card (DESIGN.md v3.0 Dark Obsidian Command Header) */}
            <div className="rate-scoreboard-dark rate-surface-dark mb-[24px] p-[24px] md:p-[48px]">
              <div className="grid grid-cols-1 items-center gap-[24px] lg:grid-cols-12">
                <div className="min-w-0 lg:col-span-8">
                  {/* Phones stack the icon above the text, and the text column
                      may shrink, so a long name wraps instead of pushing the
                      card past a 360px screen (DOS/Rate#1472). */}
                  <div className="flex flex-col items-start gap-[16px] sm:flex-row">
                    <StoreLogoIcon
                      platform={merchant.platform}
                      size="xl"
                      className="shadow-xs"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="mb-[8px] flex flex-wrap items-center gap-[8px]">
                        <StoreBadge
                          platform={merchant.platform}
                          locale={locale}
                          size="sm"
                          showSeller={false}
                        />
                        {merchant.is_official && (
                          <Badge variant="success">
                            <BsCheckCircleFill aria-hidden="true" />
                            {t('officialMallLabel')}
                          </Badge>
                        )}
                        <Badge
                          variant="outline"
                          className="whitespace-normal break-words"
                        >
                          Shop ID:{' '}
                          <code className="font-mono">
                            {merchant.platform_shop_id}
                          </code>
                        </Badge>
                      </div>
                      <h1 className="mt-[0px]! mb-[8px]! text-[26px]! leading-[1.2]! font-bold! [overflow-wrap:anywhere] text-fg-primary! sm:text-[32px]!">
                        <ContentText text={merchant.name} locale={locale} />
                      </h1>
                      <div className="flex flex-wrap items-center gap-[16px] text-[13px] text-fg-secondary">
                        {/* Items wrap: "Hodnocení tržiště: Neaktualizováno" is wider
                            than a 320px header column (DOS/Rate#1084). */}
                        <span className="inline-flex flex-wrap items-center gap-[4px]">
                          {t('platformRatingLabel')}{' '}
                          <StarRating
                            value={merchant.rating_star}
                            size="sm"
                            emptyLabel={t('notUpdatedYet')}
                          />
                        </span>
                        <span className="inline-flex flex-wrap items-center gap-[4px]">
                          <BsPeopleFill
                            aria-hidden="true"
                            className="text-ink-info"
                          />
                          {t('followersLabel')}{' '}
                          <strong className="rate-tabular text-fg-primary">
                            {merchant.follower_count > 0
                              ? formatNumber(merchant.follower_count, locale)
                              : '-'}
                          </strong>
                        </span>
                        <span className="inline-flex flex-wrap items-center gap-[4px]">
                          <BsBoxSeam
                            aria-hidden="true"
                            className="text-ink-success"
                          />
                          {t('trackedModelsLabel')}{' '}
                          <strong className="rate-tabular text-fg-primary">
                            {t('modelsCountUnit', {
                              count: merchant.product_count,
                            })}
                          </strong>
                        </span>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="lg:col-span-4">
                  <div className="rounded-[16px] border border-solid border-[var(--rate-glass-border)] bg-[var(--rate-glass-bg)] p-[16px] text-center">
                    <div className="mb-[4px] text-[13px] text-fg-secondary">
                      {t('compositeTrustScoreLabel')}
                    </div>
                    {trustScore != null && (
                      <div
                        className="rate-tabular mb-[4px] text-[36px] leading-[1.15] font-bold text-fg-primary"
                        data-testid="merchant-trust-score"
                      >
                        {trustScore}
                        <span className="text-[20px] font-normal text-fg-secondary">
                          /100
                        </span>
                      </div>
                    )}
                    <div className="mb-[16px]">
                      <Badge
                        variant={trustBadgeVariant}
                        data-testid="merchant-trust-label"
                      >
                        {trustLevelLabel}
                      </Badge>
                    </div>
                    {merchant.url &&
                      (() => {
                        const outbound = buildAffiliateOutboundLink(
                          merchant.url,
                          { placement: 'merchant_profile' }
                        );
                        return (
                          <Button
                            variant="outline"
                            size="sm"
                            wrap
                            className="min-h-[44px] sm:min-h-9"
                            asChild
                          >
                            <a
                              href={outbound.href}
                              target="_blank"
                              rel={
                                outbound.isAffiliate
                                  ? 'noopener noreferrer sponsored'
                                  : 'noopener noreferrer'
                              }
                            >
                              {t('verifySourceOnPlatform', {
                                platform: merchant.platform.toUpperCase(),
                              })}
                            </a>
                          </Button>
                        );
                      })()}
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
                </div>
              </div>
            </div>

            {/* Dual Risk Breakdown Section */}
            <div className="mb-[24px] grid grid-cols-1 gap-[24px] lg:grid-cols-2">
              {/* 1. DOSafe Threat Intelligence Card */}
              <Card className="flex h-full flex-col p-[20px] shadow-xs sm:p-[24px]">
                {/* The risk pill drops below the title when the half-width card
                    has no room for both, and wraps its own text rather than
                    run out of the card (DOS/Rate#1524). */}
                <div className="mb-[16px] flex flex-wrap items-start justify-between gap-[8px]">
                  <div>
                    <Badge variant="brand" className="mb-[8px]">
                      {t('layer1Badge')}
                    </Badge>
                    <h2 className="m-[0px]! flex items-center gap-[8px] text-[18px]! leading-[1.3]! font-bold! text-fg-primary!">
                      <BsShieldCheck
                        aria-hidden="true"
                        className="shrink-0 text-ink-success"
                      />
                      {t('layer1Title')}
                    </h2>
                  </div>
                  <Badge
                    variant={
                      scamTone === 'unknown'
                        ? 'secondary'
                        : scamTone === 'good'
                          ? 'success'
                          : scamTone === 'warn'
                            ? 'warning'
                            : 'danger'
                    }
                    className="max-w-full text-left whitespace-normal"
                    data-testid="merchant-scam-badge"
                    data-tone={scamTone}
                  >
                    {dosafeScore == null
                      ? t('scamRiskBadgeNoData')
                      : t('scamRiskBadge', { score: dosafeScore })}
                  </Badge>
                </div>

                <p className="mb-[16px]! text-[13px]! leading-[1.55]! text-fg-secondary!">
                  {t('layer1Desc')}
                </p>

                <div className="mt-auto rounded-[10px] border border-solid border-border-subtle bg-elevated p-[14px]">
                  <div className="mb-[8px] flex items-center justify-between gap-[8px] text-[13px]">
                    <span className="text-fg-secondary">
                      {t('scamStatusLabel')}
                    </span>
                    <span
                      className={`font-semibold ${
                        scamTone === 'unknown'
                          ? 'text-fg-secondary'
                          : scamTone === 'good'
                            ? 'text-ink-success'
                            : scamTone === 'warn'
                              ? 'text-ink-warning'
                              : 'text-ink-danger'
                      }`}
                      data-testid="merchant-scam-status"
                    >
                      {scamTone === 'unknown'
                        ? t('scamStatusNoData')
                        : scamTone === 'good'
                          ? t('scamStatusClean')
                          : scamTone === 'warn'
                            ? t('scamStatusCaution')
                            : t('scamStatusAlert')}
                    </span>
                  </div>
                  <div className="mb-[8px] flex items-center justify-between gap-[8px] text-[13px]">
                    <span className="text-fg-secondary">
                      {t('entityVerificationLabel')}
                    </span>
                    <span className="font-semibold text-fg-primary">
                      {merchant.is_official
                        ? t('entityOfficial')
                        : t('standardShopLabel')}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-[8px] text-[13px]">
                    <span className="text-fg-secondary">
                      {t('piiProtectionLabel')}
                    </span>
                    <span className="font-semibold text-fg-secondary">
                      {t('piiProtectionValue')}
                    </span>
                  </div>
                </div>
              </Card>

              {/* 2. AI Review & Seeding Risk Card */}
              <Card className="flex h-full flex-col p-[20px] shadow-xs sm:p-[24px]">
                <div className="mb-[16px] flex flex-wrap items-start justify-between gap-[8px]">
                  <div>
                    <Badge variant="warning" className="mb-[8px]">
                      {t('layer2Badge')}
                    </Badge>
                    <h2 className="m-[0px]! flex items-center gap-[8px] text-[18px]! leading-[1.3]! font-bold! text-fg-primary!">
                      <BsGraphUpArrow
                        aria-hidden="true"
                        className="shrink-0 text-ink-primary"
                      />
                      {t('layer2Title')}
                    </h2>
                  </div>
                  <Badge
                    variant={
                      reviewTone === 'unknown'
                        ? 'secondary'
                        : reviewTone === 'good'
                          ? 'success'
                          : reviewTone === 'warn'
                            ? 'warning'
                            : 'danger'
                    }
                    className="max-w-full text-left whitespace-normal"
                    data-testid="merchant-review-risk-badge"
                    data-tone={reviewTone}
                  >
                    {reviewRiskScore == null
                      ? t('reviewRiskNoData')
                      : t('reviewRiskBadge', { score: reviewRiskScore })}
                  </Badge>
                </div>

                <p
                  className="mb-[16px]! text-[13px]! leading-[1.55]! text-fg-secondary!"
                  data-testid="merchant-review-summary"
                >
                  {authenticPct == null ? (
                    t('layer2NoReviews')
                  ) : (
                    <>
                      {t('layer2DescPrefix')}{' '}
                      <strong className="text-fg-primary">
                        {brk.total_reviews}
                      </strong>{' '}
                      {t('layer2DescMid')}{' '}
                      <strong className="text-fg-primary">
                        {formatPercent(authenticPct, locale)}
                      </strong>
                      ).
                    </>
                  )}
                </p>

                {/* No sabotage tile: Rate Services counts sabotage and review
                    bombing among the authentic reviews, so it would always
                    read 0 (DOS/Rate#1268). */}
                <div className="mt-auto grid grid-cols-1 gap-[8px] sm:grid-cols-3">
                  <div className="rounded-[10px] border border-solid border-status-good-fg/25 bg-status-good-bg p-[10px] text-center">
                    <div className="rate-tabular text-[20px] font-bold text-status-good-fg">
                      {brk.authentic_count}
                    </div>
                    <div className="text-[13px] text-fg-secondary">
                      {t('statAuthentic')}
                    </div>
                  </div>
                  <div className="rounded-[10px] border border-solid border-status-warn-fg/25 bg-status-warn-bg p-[10px] text-center">
                    <div className="rate-tabular text-[20px] font-bold text-status-warn-fg">
                      {brk.coin_spam_count}
                    </div>
                    <div className="text-[13px] text-fg-secondary">
                      {t('statCoinSpam')}
                    </div>
                  </div>
                  <div className="rounded-[10px] border border-solid border-status-bad-fg/25 bg-status-bad-bg p-[10px] text-center">
                    <div className="rate-tabular text-[20px] font-bold text-status-bad-fg">
                      {brk.seeding_fake_count}
                    </div>
                    <div className="text-[13px] text-fg-secondary">
                      {t('statSeedingFake')}
                    </div>
                  </div>
                </div>
              </Card>
            </div>

            {/* 10-Platform Deal Radar & Fake-Sale Trap Audit Card (#99) */}
            <Card
              className="mb-[32px] p-[20px] shadow-xs sm:p-[24px]"
              data-testid="merchant-profile-deal-radar"
            >
              <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[8px]">
                <div className="flex flex-wrap items-center gap-[8px]">
                  <Badge variant="warning">{t('profileRadarBadge')}</Badge>
                  <span className="text-[13px] text-fg-secondary">
                    {t('profileRadarAnalyzed', {
                      count: dealRadar.totalOffersAnalyzed,
                    })}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-[8px]">
                  <Badge variant="success">
                    {t('profileRadarGenuineCount', {
                      count: merchantGenuineDeals.length,
                    })}
                  </Badge>
                  <Badge
                    variant={
                      merchantFakeTraps.length > 0 ? 'danger' : 'secondary'
                    }
                  >
                    {merchantFakeTraps.length > 0
                      ? t('profileRadarFakeCount', {
                          count: merchantFakeTraps.length,
                        })
                      : t('profileRadarZeroFake')}
                  </Badge>
                  <Button
                    variant="outline-primary"
                    size="sm"
                    wrap
                    className="min-h-[44px] sm:min-h-9"
                    asChild
                  >
                    <IntentLink href="/deals">
                      {t('openRadar10PlatformsBtn')}
                    </IntentLink>
                  </Button>
                </div>
              </div>
              {merchantGenuineDeals.length > 0 ||
              merchantFakeTraps.length > 0 ? (
                <div className="grid grid-cols-1 gap-[8px] md:grid-cols-2">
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
                        className="flex items-center justify-between gap-[8px] rounded-[10px] border border-solid border-status-good-fg/25 bg-status-good-bg p-[10px]"
                      >
                        <div className="min-w-0 flex-1 overflow-hidden pr-[8px]">
                          {dealProductHref ? (
                            <Link
                              href={dealProductHref}
                              data-slot="link"
                              className="block truncate py-[2px] text-[13px] font-bold text-fg-primary no-underline hover:underline lg:py-0"
                            >
                              <BsArrowDownCircle
                                aria-hidden="true"
                                className="mr-[4px] inline align-[-0.125em] text-status-good-fg"
                              />
                              {localizedDealProductName(g, locale)}
                            </Link>
                          ) : (
                            <span className="block truncate text-[13px] font-bold text-fg-primary">
                              <BsArrowDownCircle
                                aria-hidden="true"
                                className="mr-[4px] inline align-[-0.125em] text-status-good-fg"
                              />
                              {localizedDealProductName(g, locale)}
                            </span>
                          )}
                          {gMinPrice != null && gMedianPrice != null && (
                            <div className="text-[13px] text-fg-secondary">
                              {t('low60dAndMedian', {
                                min: formatNumber(gMinPrice, locale),
                                median: formatNumber(gMedianPrice, locale),
                              })}
                            </div>
                          )}
                        </div>
                        <div className="shrink-0 text-right">
                          <div className="rate-tabular text-[13px] font-bold text-status-good-fg">
                            {formatMerchantPagePriceVnd(g.priceCurrent, locale)}
                          </div>
                          <Badge variant="success">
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
                    const trapProductHref = resolveRadarProductHref(tItem);
                    return (
                      <div
                        key={tItem.id}
                        className="flex items-center justify-between gap-[8px] rounded-[10px] border border-solid border-status-bad-fg/25 bg-status-bad-bg p-[10px]"
                      >
                        <div className="min-w-0 flex-1 overflow-hidden pr-[8px]">
                          {trapProductHref ? (
                            <Link
                              href={trapProductHref}
                              data-slot="link"
                              className="block truncate py-[2px] text-[13px] font-bold text-fg-primary no-underline hover:underline lg:py-0"
                            >
                              <BsExclamationTriangle
                                aria-hidden="true"
                                className="mr-[4px] inline align-[-0.125em] text-status-bad-fg"
                              />
                              {localizedDealProductName(tItem, locale)}
                            </Link>
                          ) : (
                            <span className="block truncate text-[13px] font-bold text-fg-primary">
                              <BsExclamationTriangle
                                aria-hidden="true"
                                className="mr-[4px] inline align-[-0.125em] text-status-bad-fg"
                              />
                              {localizedDealProductName(tItem, locale)}
                            </span>
                          )}
                          {trapOrigPrice != null && (
                            <div className="text-[13px] text-fg-secondary">
                              {t('inflatedOriginalPrice', {
                                price: formatNumber(trapOrigPrice, locale),
                              })}
                            </div>
                          )}
                        </div>
                        <div className="shrink-0 text-right">
                          <div className="rate-tabular text-[13px] font-bold text-status-bad-fg">
                            {formatMerchantPagePriceVnd(
                              tItem.priceCurrent,
                              locale
                            )}
                          </div>
                          <Badge variant="danger">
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
                <div className="text-[13px] text-fg-secondary">
                  {t('profileRadarCleanNote')}
                </div>
              )}
            </Card>

            {/* SECTION #1: Recent Buyer Reviews & AI Flags Section (Rating-First Priority) */}
            <Card className="mb-[32px] p-[24px] shadow-xs md:p-[48px]">
              <span className="rate-eyebrow mb-[6px] text-ink-primary!">
                {t('reviewsSectionEyebrow')}
              </span>
              <h2 className="mt-[0px]! mb-[4px]! text-[24px]! leading-[1.3]! font-bold! text-fg-primary!">
                {t('reviewsSectionTitle', {
                  count: merchant.recent_reviews.length,
                })}
              </h2>
              <p className="mb-[24px]! text-[13px]! leading-[1.55]! text-fg-secondary!">
                {t('reviewsSectionSubtitle')}
              </p>

              {merchant.recent_reviews.length === 0 ? (
                <div className="py-[24px] text-center text-[14px] text-fg-secondary">
                  {t('noReviewsYet')}
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-[16px] md:grid-cols-2">
                  {merchant.recent_reviews.slice(0, 12).map((rev) => {
                    const isAuthentic = rev.include_in_rating;
                    const revProductTitle = resolveMerchantReviewProductTitle(
                      rev,
                      locale
                    );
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

                    return (
                      <div key={rev.id}>
                        {/* Set apart by background, not opacity, which dropped
                            the text below 4.5:1 (DOS/Rate#811). */}
                        <div
                          className={`flex h-full flex-col rounded-[16px] border border-solid border-border-subtle p-[16px] ${
                            isAuthentic ? 'bg-surface' : 'bg-elevated'
                          }`}
                        >
                          <div className="mb-[8px] flex items-start justify-between gap-[8px]">
                            <div className="min-w-0">
                              <div className="text-[13px] font-bold text-fg-primary">
                                <ContentText
                                  text={rev.author_name}
                                  locale={locale}
                                />
                              </div>
                              {revProductHref ? (
                                <Link
                                  href={revProductHref}
                                  data-slot="link"
                                  className="inline-flex min-h-[24px] items-center text-[13px] text-ink-primary no-underline hover:underline lg:min-h-0"
                                >
                                  <ContentText
                                    text={revProductTitle}
                                    locale={locale}
                                  />
                                </Link>
                              ) : (
                                <div className="text-[13px] text-fg-secondary">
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
                            className="mb-[10px]! text-[13px]! leading-[1.55]! text-fg-primary!"
                            lang={contentLang(rev.comment, locale)}
                          >
                            {rev.comment || t('noCommentBody')}
                          </p>

                          <div className="mt-auto flex flex-wrap items-center justify-between gap-[8px] border-t border-solid border-border-subtle pt-[8px]">
                            <Badge variant={flagBadge.variant}>
                              {flagBadge.label}
                            </Badge>
                            {rev.reason && (
                              <span className="text-[13px] text-fg-secondary">
                                <AnalyzerText text={rev.reason} />
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </Card>

            {/* SECTION #2: Active Product Listings & Neutral Price Audit Table */}
            <Card className="mb-[32px] p-[24px] shadow-xs md:p-[48px]">
              <div className="mb-[24px] flex flex-col items-start justify-between gap-[8px] md:flex-row md:items-center">
                <div>
                  <span className="rate-eyebrow mb-[6px] text-fg-secondary!">
                    {t('listingsSectionEyebrow')}
                  </span>
                  <h2 className="mt-[0px]! mb-[4px]! text-[24px]! leading-[1.3]! font-bold! text-fg-primary!">
                    {t('listingsSectionTitle', {
                      count: merchant.listings.length,
                    })}
                  </h2>
                  <p className="mb-[0px]! text-[13px]! leading-[1.55]! text-fg-secondary!">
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

              {merchant.listings.length === 0 ? (
                <div className="py-[24px] text-center text-[14px] text-fg-secondary">
                  {t('noListingsYet')}
                </div>
              ) : (
                <div className="overflow-x-auto rounded-[10px] border border-solid border-border-subtle bg-surface">
                  <table className={styles.tbl}>
                    <thead>
                      <tr>
                        <th scope="col">{t('colListedProduct')}</th>
                        <th scope="col">{t('colMasterProduct')}</th>
                        <th scope="col">{t('colRecordedPrice')}</th>
                        <th scope="col">{t('colPromoAudit')}</th>
                        <th scope="col" className="text-right">
                          {t('colAuditAndSource')}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {merchant.listings.map((item) => {
                        const safeCurrentPrice = sanitizeMerchantPagePriceVnd(
                          item.price_current
                        );
                        // A sold-out listing's last price is shown as such,
                        // never as a deal (DOS/Rate#1248).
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
                        // A 52 px thumbnail: the store CDN's small rendition,
                        // not its 600-800 px original (DOS/Rate#1328).
                        const resolvedImg = sizedStoreImageUrl(
                          resolveProductImageUrl(
                            item.master_product?.slug,
                            item.image
                          ),
                          128
                        );
                        // The category read with the master, not one guessed
                        // from its name, which linked earbuds and others under
                        // /smartphones (DOS/Rate#769).
                        const masterProductHref = item.master_product
                          ? resolveMerchantProductHref({
                              categorySlug: item.master_product.category_slug,
                              productSlug: item.master_product.slug,
                              itemSlugBySlug,
                            })
                          : null;
                        const masterReviewsHref = item.master_product
                          ? resolveMerchantProductHref({
                              categorySlug: item.master_product.category_slug,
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
                              const canonicalSlug = resolveCanonicalItemSlug(
                                item.master_product.slug,
                                itemSlugBySlug
                              );
                              return canonicalSlug &&
                                canonicalSlug !== item.master_product.slug
                                ? getRadarSignal(radarIndex, canonicalSlug)
                                : direct;
                            })()
                          : EMPTY_RADAR_SIGNAL;

                        return (
                          <tr key={item.id}>
                            <td
                              data-label={t('colListedProduct')}
                              className="overflow-hidden lg:overflow-visible"
                            >
                              <div className={styles.item}>
                                {resolvedImg && (
                                  // A local device photo loads its pre-sized
                                  // WebP, not the full JPEG (DOS/Rate#1500,
                                  // #1332). srcSet and sizes come before src,
                                  // so the JPEG never starts (#1413). A store
                                  // CDN that refuses the image leaves no
                                  // broken icon (DOS/Rate#2915, #887).
                                  <ProductImage
                                    loading="lazy"
                                    decoding="async"
                                    srcSet={
                                      deviceImageSrcSet(resolvedImg) ??
                                      undefined
                                    }
                                    sizes="52px"
                                    src={resolvedImg}
                                    alt={item.title}
                                    lang={contentLang(item.title, locale)}
                                    className={styles.img}
                                    fallback={null}
                                  />
                                )}
                                <div className="min-w-0">
                                  <div
                                    className="text-[13px] font-semibold text-fg-primary"
                                    lang={contentLang(item.title, locale)}
                                  >
                                    {item.title}
                                  </div>
                                  <div className="text-[13px] text-fg-secondary">
                                    {t('itemMetaLine')}{' '}
                                    <code>{item.platform_item_id}</code> •{' '}
                                    {/* Many retail sites publish no sold
                                        count: no "Sold: 0" (DOS/Rate#1252). */}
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
                                    <Link
                                      href={masterProductHref}
                                      data-slot="link"
                                      className={styles.lnk}
                                    >
                                      {item.master_product.display_names?.[
                                        toFormatLocale(locale)
                                      ] ?? item.master_product.name}
                                    </Link>
                                    <RadarBadge signal={listingRadarSignal} />
                                  </div>
                                  <div className="text-[13px] text-fg-secondary">
                                    {t('lowestMarketPriceLabel')}{' '}
                                    <strong className="rate-tabular text-fg-primary">
                                      {formatMerchantPagePriceVnd(
                                        item.master_product.market_min_price,
                                        locale,
                                        resolveListingPriceCurrency({
                                          currency: item.currency,
                                          categorySlug:
                                            item.master_product.category_slug,
                                        })
                                      )}
                                    </strong>
                                  </div>
                                </div>
                              ) : (
                                <span className="text-[13px] text-fg-secondary">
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
                                  className="mt-[4px]"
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
                                <Badge variant="secondary">
                                  {t('listingUnavailableAudit')}
                                </Badge>
                              ) : da ? (
                                <div>
                                  <Badge
                                    variant={verdictVariant}
                                    title={
                                      discountVerdictCopy(tVerdict, da, locale)
                                        .explanation
                                    }
                                  >
                                    {
                                      discountVerdictCopy(tVerdict, da, locale)
                                        .label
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
                                <Badge variant="secondary">
                                  {t('collectingHistoryBadge')}
                                </Badge>
                              )}
                            </td>
                            <td
                              data-label={t('colAuditAndSource')}
                              className="overflow-hidden text-right lg:overflow-visible"
                            >
                              <div className={styles.acts}>
                                {masterReviewsHref && (
                                  <Button
                                    variant="outline-primary"
                                    size="sm"
                                    wrap
                                    className="min-h-[44px] sm:min-h-9"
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
                                  wrap
                                  className="min-h-[44px] sm:min-h-9"
                                  asChild
                                >
                                  {(() => {
                                    const outbound = buildAffiliateOutboundLink(
                                      item.url,
                                      { placement: 'merchant_listing' }
                                    );
                                    return (
                                      <a
                                        href={outbound.href}
                                        target="_blank"
                                        rel={
                                          outbound.isAffiliate
                                            ? 'noopener noreferrer sponsored'
                                            : 'noopener noreferrer'
                                        }
                                      >
                                        {t('verifySourceBtn')}
                                      </a>
                                    );
                                  })()}
                                </Button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          </div>
        </section>

        <CompareTrayBar />
      </PageShell>
    </ClientMessages>
  );
}
