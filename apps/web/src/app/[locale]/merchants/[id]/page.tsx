import type { Metadata } from 'next';
import { startRenderTiming } from '@/lib/render-timing';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { notFound } from 'next/navigation';
import { discountVerdictCopy } from '@/lib/discount-verdict-copy';
import { formatSoldCount, hasSoldCount } from '@/lib/sold-count';
import AnalyzerText from '@/components/reviews/AnalyzerText';
import { Link } from '@/lib/navigation';
import { IntentLink } from '@/components/elementary/IntentLink';
import {
  isCanonicalCategorySlug,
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
  BsShop,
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
import { normalizeRateLocale } from '@/lib/rate-i18n';
import {
  MAX_TITLE_LENGTH,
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
  formatPlainNumber,
  formatPriceVnd,
  sanitizeCurrencyPriceValue,
  toFormatLocale,
} from '@/lib/locale-format';
import { localizedDealProductName } from '@/lib/product-display-title';
import { resolveListingPriceCurrency } from '@/lib/rate-domain-core';
import StarRating from '@/components/elementary/StarRating';
import { Badge, type BadgeProps } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';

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
        className={`fw-bold font-monospace ${
          unavailable || safeCurrentPrice == null ? 'text-muted' : 'text-dark'
        }`}
        data-testid="merchant-profile-recorded-price"
      >
        {priceDisplay}
      </div>
      {origPriceDisplay && !unavailable && (
        <div className="text-muted small text-decoration-line-through font-monospace">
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
  const hasReviews = reviewRiskScore != null;
  const description = fitDescription(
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

  const canonicalUrl = `https://rate.vn/merchants/${merchant.id}`;

  const merchantJsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          {
            '@type': 'ListItem',
            position: 1,
            name: t('breadcrumbHome'),
            item: 'https://rate.vn',
          },
          {
            '@type': 'ListItem',
            position: 2,
            name: t('breadcrumbMerchantsShort'),
            item: 'https://rate.vn/merchants',
          },
          {
            '@type': 'ListItem',
            position: 3,
            name: merchant.name,
            item: canonicalUrl,
          },
        ],
      },
      {
        '@type': 'OnlineStore',
        name: merchant.name,
        url: canonicalUrl,
        ...(merchant.url ? { sameAs: [merchant.url] } : {}),
        ...(merchant.rating_star &&
        merchant.rating_star > 0 &&
        brk.total_reviews > 0
          ? {
              aggregateRating: {
                '@type': 'AggregateRating',
                ratingValue: Number(merchant.rating_star.toFixed(2)),
                reviewCount: brk.total_reviews,
                bestRating: 5,
                worstRating: 1,
              },
            }
          : {}),
      },
    ],
  };

  return (
    <ClientMessages scope="merchantProfile">
      <PageShell
        locale={locale}
        populatedCategorySlugs={populatedCategorySlugs}
      >
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify(merchantJsonLd).replace(/</g, '\\u003c'),
          }}
        />

        <div className="container py-5">
          {/* Breadcrumb */}
          <nav aria-label="breadcrumb" className="mb-4">
            <ol className="breadcrumb small mb-0">
              <li className="breadcrumb-item">
                <Link href="/" className="text-decoration-none">
                  {t('breadcrumbHome')}
                </Link>
              </li>
              <li className="breadcrumb-item">
                <Link href="/merchants" className="text-decoration-none">
                  {t('breadcrumbMerchantsShort')}
                </Link>
              </li>
              <li className="breadcrumb-item active" aria-current="page">
                <ContentText text={merchant.name} locale={locale} />
              </li>
            </ol>
          </nav>

          {/* Merchant Header Card (DESIGN.md v3.0 Dark Obsidian Command Header) */}
          <div className="rate-scoreboard-dark p-md-5 mb-4 p-4">
            <div className="row g-4 align-items-center">
              <div className="col-lg-8">
                {/* Phones stack the icon above the text, and the text column
                    may shrink, so a long name wraps instead of pushing the
                    card past a 360px screen (DOS/Rate#1472). */}
                <div className="d-flex flex-column flex-sm-row align-items-start gap-3">
                  <div
                    className="rounded-4 d-flex align-items-center justify-content-center fs-2 flex-shrink-0 text-white shadow-sm"
                    style={{
                      width: '72px',
                      height: '72px',
                      background:
                        'linear-gradient(135deg, rgba(216, 48, 48, 0.25), rgba(99, 102, 241, 0.25))',
                      border: '1px solid var(--rate-glass-border)',
                    }}
                  >
                    <BsShop aria-hidden="true" />
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <div className="d-flex align-items-center mb-2 flex-wrap gap-2">
                      <Badge variant="brand" className="text-uppercase">
                        {merchant.platform}
                      </Badge>
                      {merchant.is_official && (
                        <Badge variant="success">
                          <BsCheckCircleFill aria-hidden="true" />
                          {t('officialMallLabel')}
                        </Badge>
                      )}
                      <Badge variant="outline" className="text-wrap text-break">
                        Shop ID: <code>{merchant.platform_shop_id}</code>
                      </Badge>
                    </div>
                    <h1
                      className="h2 fw-bold mb-2 text-white"
                      style={{ overflowWrap: 'anywhere' }}
                    >
                      <ContentText text={merchant.name} locale={locale} />
                    </h1>
                    <div
                      className="d-flex align-items-center small flex-wrap gap-3"
                      style={{ color: 'var(--rate-fg-secondary)' }}
                    >
                      {/* Items wrap: "Hodnocení tržiště: Neaktualizováno" is wider
                          than a 320px header column (DOS/Rate#1084). */}
                      <span className="d-inline-flex align-items-center flex-wrap gap-1">
                        {t('platformRatingLabel')}{' '}
                        <StarRating
                          value={merchant.rating_star}
                          size="sm"
                          emptyLabel={t('notUpdatedYet')}
                        />
                      </span>
                      <span className="d-inline-flex align-items-center flex-wrap gap-1">
                        <BsPeopleFill
                          aria-hidden="true"
                          className="text-info"
                        />
                        {t('followersLabel')}{' '}
                        <strong className="font-monospace text-white">
                          {merchant.follower_count > 0
                            ? formatNumber(merchant.follower_count, locale)
                            : '-'}
                        </strong>
                      </span>
                      <span className="d-inline-flex align-items-center flex-wrap gap-1">
                        <BsBoxSeam
                          aria-hidden="true"
                          className="text-success"
                        />
                        {t('trackedModelsLabel')}{' '}
                        <strong className="font-monospace text-white">
                          {t('modelsCountUnit', {
                            count: merchant.product_count,
                          })}
                        </strong>
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              <div className="col-lg-4 text-lg-end">
                <div
                  className="rounded-4 p-3 text-center"
                  style={{
                    backgroundColor: 'var(--rate-glass-bg)',
                    border: '1px solid var(--rate-glass-border)',
                  }}
                >
                  <div
                    className="small mb-1"
                    style={{ color: 'var(--rate-fg-secondary)' }}
                  >
                    {t('compositeTrustScoreLabel')}
                  </div>
                  {trustScore != null && (
                    <div
                      className="display-6 fw-bold font-monospace mb-1 text-white"
                      data-testid="merchant-trust-score"
                    >
                      {trustScore}
                      <span
                        className="fs-5 fw-normal"
                        style={{ color: 'var(--rate-fg-secondary)' }}
                      >
                        /100
                      </span>
                    </div>
                  )}
                  <div className="mb-3">
                    <Badge
                      variant={trustBadgeVariant}
                      data-testid="merchant-trust-label"
                    >
                      {trustLevelLabel}
                    </Badge>
                  </div>
                  {merchant.url && (
                    <Button variant="outline" size="sm" wrap asChild>
                      <a
                        href={merchant.url}
                        target="_blank"
                        rel="noopener noreferrer"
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
              </div>
            </div>
          </div>

          {/* Dual Risk Breakdown Section */}
          <div className="row g-4 mb-4">
            {/* 1. DOSafe Threat Intelligence Card */}
            <div className="col-lg-6 col-12">
              <Card className="d-flex flex-column h-100 p-4 shadow-sm">
                {/* The risk pill drops below the title when the half-width card
                    has no room for both, and wraps its own text rather than
                    run out of the card (DOS/Rate#1524). */}
                <div className="d-flex justify-content-between align-items-start flex-wrap mb-3 gap-2">
                  <div>
                    <Badge variant="brand" className="mb-2">
                      {t('layer1Badge')}
                    </Badge>
                    <h2 className="h5 fw-bold d-flex align-items-center mb-0 gap-2">
                      <BsShieldCheck
                        aria-hidden="true"
                        className="text-success"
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
                    className="text-wrap mw-100 text-start"
                    data-testid="merchant-scam-badge"
                    data-tone={scamTone}
                  >
                    {dosafeScore == null
                      ? t('scamRiskBadgeNoData')
                      : t('scamRiskBadge', { score: dosafeScore })}
                  </Badge>
                </div>

                <p className="text-muted small mb-3">{t('layer1Desc')}</p>

                <div className="rounded-3 bg-light mt-auto p-3">
                  <div className="d-flex align-items-center justify-content-between small mb-2">
                    <span className="text-muted">{t('scamStatusLabel')}</span>
                    <span
                      className={`fw-semibold ${
                        scamTone === 'unknown'
                          ? 'text-muted'
                          : scamTone === 'good'
                            ? 'text-success'
                            : scamTone === 'warn'
                              ? 'text-warning-emphasis'
                              : 'text-danger'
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
                  <div className="d-flex align-items-center justify-content-between small mb-2">
                    <span className="text-muted">
                      {t('entityVerificationLabel')}
                    </span>
                    <span className="fw-semibold">
                      {merchant.is_official
                        ? t('entityOfficial')
                        : t('standardShopLabel')}
                    </span>
                  </div>
                  <div className="d-flex align-items-center justify-content-between small">
                    <span className="text-muted">
                      {t('piiProtectionLabel')}
                    </span>
                    <span className="fw-semibold text-secondary">
                      {t('piiProtectionValue')}
                    </span>
                  </div>
                </div>
              </Card>
            </div>

            {/* 2. AI Review & Seeding Risk Card */}
            <div className="col-lg-6 col-12">
              <Card className="d-flex flex-column h-100 p-4 shadow-sm">
                <div className="d-flex justify-content-between align-items-start flex-wrap mb-3 gap-2">
                  <div>
                    <Badge variant="warning" className="mb-2">
                      {t('layer2Badge')}
                    </Badge>
                    <h2 className="h5 fw-bold d-flex align-items-center mb-0 gap-2">
                      <BsGraphUpArrow
                        aria-hidden="true"
                        className="text-primary"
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
                    className="text-wrap mw-100 text-start"
                    data-testid="merchant-review-risk-badge"
                    data-tone={reviewTone}
                  >
                    {reviewRiskScore == null
                      ? t('reviewRiskNoData')
                      : t('reviewRiskBadge', { score: reviewRiskScore })}
                  </Badge>
                </div>

                <p
                  className="text-muted small mb-3"
                  data-testid="merchant-review-summary"
                >
                  {authenticPct == null ? (
                    t('layer2NoReviews')
                  ) : (
                    <>
                      {t('layer2DescPrefix')}{' '}
                      <strong>{brk.total_reviews}</strong> {t('layer2DescMid')}{' '}
                      <strong>{formatPercent(authenticPct, locale)}</strong>).
                    </>
                  )}
                </p>

                {/* No sabotage tile: Rate Services counts sabotage and review
                    bombing among the authentic reviews, so it would always
                    read 0 (DOS/Rate#1268). */}
                <div className="row g-2 mt-auto">
                  <div className="col-sm-4 col-12">
                    <div className="rounded-3 bg-success-subtle p-2 text-center">
                      <div className="fw-bold text-success fs-5 font-monospace">
                        {brk.authentic_count}
                      </div>
                      <div
                        className="text-muted"
                        style={{ fontSize: '0.8125rem' }}
                      >
                        {t('statAuthentic')}
                      </div>
                    </div>
                  </div>
                  <div className="col-sm-4 col-12">
                    <div className="rounded-3 bg-warning-subtle p-2 text-center">
                      <div className="fw-bold text-warning-emphasis fs-5 font-monospace">
                        {brk.coin_spam_count}
                      </div>
                      <div
                        className="text-muted"
                        style={{ fontSize: '0.8125rem' }}
                      >
                        {t('statCoinSpam')}
                      </div>
                    </div>
                  </div>
                  <div className="col-sm-4 col-12">
                    <div className="rounded-3 bg-danger-subtle p-2 text-center">
                      <div className="fw-bold text-danger fs-5 font-monospace">
                        {brk.seeding_fake_count}
                      </div>
                      <div
                        className="text-muted"
                        style={{ fontSize: '0.8125rem' }}
                      >
                        {t('statSeedingFake')}
                      </div>
                    </div>
                  </div>
                </div>
              </Card>
            </div>
          </div>

          {/* 10-Platform Deal Radar & Fake-Sale Trap Audit Card (#99) */}
          <Card
            className="mb-5 p-4 shadow-sm"
            data-testid="merchant-profile-deal-radar"
          >
            <div className="d-flex justify-content-between align-items-center mb-3 flex-wrap gap-2">
              <div>
                <Badge variant="warning" className="me-2">
                  {t('profileRadarBadge')}
                </Badge>
                <span className="small text-muted">
                  {t('profileRadarAnalyzed', {
                    count: dealRadar.totalOffersAnalyzed,
                  })}
                </span>
              </div>
              <div className="d-flex align-items-center flex-wrap gap-2">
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
                <Button variant="outline-primary" size="sm" wrap asChild>
                  <IntentLink href="/deals">
                    {t('openRadar10PlatformsBtn')}
                  </IntentLink>
                </Button>
              </div>
            </div>
            {merchantGenuineDeals.length > 0 || merchantFakeTraps.length > 0 ? (
              <div className="row g-2">
                {merchantGenuineDeals.slice(0, 4).map((g) => {
                  const gMinPrice = sanitizeMerchantPagePriceVnd(
                    g.marketMinPrice
                  );
                  const gMedianPrice = sanitizeMerchantPagePriceVnd(
                    g.marketMedianPrice
                  );
                  const dealProductHref = resolveRadarProductHref(g);
                  return (
                    <div key={g.id} className="col-md-6">
                      <div className="rounded-3 border-success-subtle bg-success-subtle bg-opacity-10 d-flex justify-content-between align-items-center border p-2">
                        <div className="overflow-hidden pe-2">
                          {dealProductHref ? (
                            <Link
                              href={dealProductHref}
                              className="fw-bold text-dark text-decoration-none d-block text-truncate small"
                            >
                              <BsArrowDownCircle
                                aria-hidden="true"
                                className="text-success me-1"
                              />
                              {localizedDealProductName(g, locale)}
                            </Link>
                          ) : (
                            <span className="fw-bold text-dark d-block text-truncate small">
                              <BsArrowDownCircle
                                aria-hidden="true"
                                className="text-success me-1"
                              />
                              {localizedDealProductName(g, locale)}
                            </span>
                          )}
                          {gMinPrice != null && gMedianPrice != null && (
                            <div className="text-secondary small">
                              {t('low60dAndMedian', {
                                min: formatNumber(gMinPrice, locale),
                                median: formatNumber(gMedianPrice, locale),
                              })}
                            </div>
                          )}
                        </div>
                        <div className="flex-shrink-0 text-end">
                          <div className="fw-bold text-success font-monospace small">
                            {formatMerchantPagePriceVnd(g.priceCurrent, locale)}
                          </div>
                          <Badge variant="success">
                            {t('vsMedianBadge', {
                              pct: formatPlainNumber(
                                g.savingsVsMedianPct,
                                locale
                              ),
                            })}
                          </Badge>
                        </div>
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
                    <div key={tItem.id} className="col-md-6">
                      <div className="rounded-3 border-danger-subtle bg-danger-subtle bg-opacity-10 d-flex justify-content-between align-items-center border p-2">
                        <div className="overflow-hidden pe-2">
                          {trapProductHref ? (
                            <Link
                              href={trapProductHref}
                              className="fw-bold text-dark text-decoration-none d-block text-truncate small"
                            >
                              <BsExclamationTriangle
                                aria-hidden="true"
                                className="text-danger me-1"
                              />
                              {localizedDealProductName(tItem, locale)}
                            </Link>
                          ) : (
                            <span className="fw-bold text-dark d-block text-truncate small">
                              <BsExclamationTriangle
                                aria-hidden="true"
                                className="text-danger me-1"
                              />
                              {localizedDealProductName(tItem, locale)}
                            </span>
                          )}
                          {trapOrigPrice != null && (
                            <div className="text-secondary small">
                              {t('inflatedOriginalPrice', {
                                price: formatNumber(trapOrigPrice, locale),
                              })}
                            </div>
                          )}
                        </div>
                        <div className="flex-shrink-0 text-end">
                          <div className="fw-bold text-danger font-monospace small">
                            {formatMerchantPagePriceVnd(
                              tItem.priceCurrent,
                              locale
                            )}
                          </div>
                          <Badge variant="danger">
                            {t('fakeMarkupBadge', {
                              pct: formatPlainNumber(
                                tItem.fakeMarkupPct,
                                locale
                              ),
                            })}
                          </Badge>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="small text-muted">
                {t('profileRadarCleanNote')}
              </div>
            )}
          </Card>

          {/* SECTION #1: Recent Buyer Reviews & AI Flags Section (Rating-First Priority) */}
          <Card className="p-md-5 mb-5 p-4 shadow-sm">
            <span className="rate-eyebrow text-primary d-block mb-1">
              {t('reviewsSectionEyebrow')}
            </span>
            <h2 className="h4 fw-bold mb-1">
              {t('reviewsSectionTitle', {
                count: merchant.recent_reviews.length,
              })}
            </h2>
            <p className="text-muted small mb-4">
              {t('reviewsSectionSubtitle')}
            </p>

            {merchant.recent_reviews.length === 0 ? (
              <div className="text-muted py-4 text-center">
                {t('noReviewsYet')}
              </div>
            ) : (
              <div className="row g-3">
                {merchant.recent_reviews.slice(0, 12).map((rev) => {
                  const isAuthentic = rev.include_in_rating;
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
                    <div className="col-md-6 col-12" key={rev.id}>
                      {/* Set apart by background, not opacity, which dropped
                          the text below 4.5:1 (DOS/Rate#811). */}
                      <div
                        className={`rounded-4 h-100 border p-3 ${
                          isAuthentic ? 'bg-white' : 'bg-light'
                        }`}
                      >
                        <div className="d-flex justify-content-between align-items-start mb-2 gap-2">
                          <div>
                            <div className="fw-bold small">
                              <ContentText
                                text={rev.author_name}
                                locale={locale}
                              />
                            </div>
                            {revProductHref ? (
                              <Link
                                href={revProductHref}
                                className="text-primary text-decoration-none"
                                style={{ fontSize: '0.8125rem' }}
                              >
                                <ContentText
                                  text={rev.product_title}
                                  locale={locale}
                                />
                              </Link>
                            ) : (
                              <div
                                className="text-muted"
                                style={{ fontSize: '0.8125rem' }}
                              >
                                <ContentText
                                  text={rev.product_title}
                                  locale={locale}
                                />
                              </div>
                            )}
                          </div>
                          <StarRating value={rev.rating_star} size="sm" />
                        </div>

                        <p
                          className="small text-dark mb-2"
                          lang={contentLang(rev.comment, locale)}
                        >
                          {rev.comment || t('noCommentBody')}
                        </p>

                        <div className="d-flex justify-content-between align-items-center border-top mt-auto flex-wrap gap-2 pt-2">
                          <Badge variant={flagBadge.variant}>
                            {flagBadge.label}
                          </Badge>
                          {rev.reason && (
                            <span
                              className="text-muted"
                              style={{ fontSize: '0.8125rem' }}
                            >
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
          <Card className="p-md-5 mb-5 p-4 shadow-sm">
            <div className="d-flex flex-column flex-md-row justify-content-between align-items-start align-items-md-center mb-4 gap-2">
              <div>
                <span className="rate-eyebrow text-muted d-block mb-1">
                  {t('listingsSectionEyebrow')}
                </span>
                <h2 className="h4 fw-bold mb-1">
                  {t('listingsSectionTitle', {
                    count: merchant.listings.length,
                  })}
                </h2>
                <p className="text-muted small mb-0">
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
              <div className="text-muted py-4 text-center">
                {t('noListingsYet')}
              </div>
            ) : (
              <div className="table-responsive">
                <table className="table-hover mb-0 table align-middle">
                  <thead className="table-light small">
                    <tr>
                      <th scope="col">{t('colListedProduct')}</th>
                      <th scope="col">{t('colMasterProduct')}</th>
                      <th scope="col">{t('colRecordedPrice')}</th>
                      <th scope="col">{t('colPromoAudit')}</th>
                      <th scope="col" className="text-end">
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
                        sanitizeMerchantPagePriceVnd(da?.historical_min_price);
                      const verdictVariant: NonNullable<BadgeProps['variant']> =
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
                          <td>
                            <div className="d-flex align-items-center gap-3">
                              {resolvedImg && (
                                // A local device photo loads its pre-sized
                                // WebP, not the full JPEG (DOS/Rate#1500,
                                // #1332). srcSet and sizes come before src,
                                // so the JPEG never starts (#1413).
                                <img
                                  loading="lazy"
                                  decoding="async"
                                  srcSet={
                                    deviceImageSrcSet(resolvedImg) ?? undefined
                                  }
                                  sizes="52px"
                                  src={resolvedImg}
                                  alt={item.title}
                                  lang={contentLang(item.title, locale)}
                                  className="rounded border bg-white p-1"
                                  style={{
                                    width: '52px',
                                    height: '52px',
                                    objectFit: 'contain',
                                  }}
                                />
                              )}
                              <div>
                                <div
                                  className="fw-semibold small text-dark"
                                  lang={contentLang(item.title, locale)}
                                >
                                  {item.title}
                                </div>
                                <div
                                  className="text-muted"
                                  style={{ fontSize: '0.8125rem' }}
                                >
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
                          <td>
                            {item.master_product && masterProductHref ? (
                              <div>
                                <div className="d-flex align-items-center flex-wrap gap-1">
                                  <Link
                                    href={masterProductHref}
                                    className="fw-semibold text-primary text-decoration-none small"
                                  >
                                    {item.master_product.display_names?.[
                                      toFormatLocale(locale)
                                    ] ?? item.master_product.name}
                                  </Link>
                                  <RadarBadge signal={listingRadarSignal} />
                                </div>
                                <div
                                  className="text-muted"
                                  style={{ fontSize: '0.8125rem' }}
                                >
                                  {t('lowestMarketPriceLabel')}{' '}
                                  <strong className="font-monospace">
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
                              <span className="text-muted small">
                                {t('unclusteredLabel')}
                              </span>
                            )}
                          </td>
                          <td>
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
                                className="mt-1"
                                title={t('listingUnavailableTitle')}
                              >
                                {item.availability === 'discontinued'
                                  ? t('listingDiscontinuedBadge')
                                  : t('listingUnavailableBadge')}
                              </Badge>
                            )}
                          </td>
                          <td>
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
                                  <div
                                    className="text-muted mt-1"
                                    style={{
                                      fontSize: '0.8125rem',
                                      maxWidth: '280px',
                                    }}
                                  >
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
                          <td className="text-end">
                            <div className="d-flex justify-content-end gap-2">
                              {masterReviewsHref && (
                                <Button
                                  variant="outline-primary"
                                  size="sm"
                                  asChild
                                >
                                  <Link href={masterReviewsHref}>
                                    {t('viewReviewsAndPricesBtn')}
                                  </Link>
                                </Button>
                              )}
                              <Button variant="outline" size="sm" asChild>
                                <a
                                  href={item.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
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
            )}
          </Card>
        </div>

        <CompareTrayBar />
      </PageShell>
    </ClientMessages>
  );
}
