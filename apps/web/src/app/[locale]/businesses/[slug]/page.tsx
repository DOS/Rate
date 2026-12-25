import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { setRequestLocale } from 'next-intl/server';
import { BusinessIcon } from '@/components/business/BusinessIcon';
import { IntentLink } from '@/components/elementary/IntentLink';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import JsonLd from '@/components/seo/JsonLd';
import { buildBusinessDetailJsonLd } from '@/lib/business-seo';
import {
  OG_TRUTH_CARD_HEIGHT,
  OG_TRUTH_CARD_WIDTH,
  SHARE_IMAGE,
  absoluteUrl,
  buildBusinessOgTruthCardPath,
  buildHreflangAlternates,
  buildRobotsMetadata,
  cleanJsonLdText,
  defaultTwitterCard,
  fitDescription,
  fitTitle,
  pageOpenGraph,
} from '@/lib/seo';
import {
  LISTING_KINDS,
  LISTING_RELATIONSHIP_ROLES,
  type ListingKind,
  type ListingRelationshipRole,
  type PublicBusinessListing,
} from '@/lib/business-directory';
import { listingCurrencyForCategory } from '@/lib/listing-price-currency';
import {
  formatListingPrice,
  formatNumber,
  resolveListingUnitSuffix,
  toFormatLocale,
} from '@/lib/locale-format';
import type { CanonicalCategorySlug } from '@/lib/rate-domain-core';
import {
  resolveEffectiveReviewCount,
  resolveMarketplaceAverageRating5,
} from '@/lib/rate-domain-shell';
import { RateDataUnavailableError } from '@/lib/rate-api';
import {
  isMissingSchemaTableError,
  shouldRethrowRuntimeRateDataError,
  toRuntimeRateDataUnavailableError,
} from '@/lib/isr-guards';
import { getCachedPopulatedCategorySlugs } from '@/server/rate';
import {
  getPublicBusinessDetailResult,
  getPublicBusinessOrganizationRatingResult,
} from '@/server/rate/businesses';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import { isRecordAutomatedBenchmarkOnly } from '@/lib/expert-citations';
import ProductImage from '@/components/elementary/ProductImage';
import RatingRoleIcon from '@/components/elementary/RatingRoleIcon';
import StarRating from '@/components/elementary/StarRating';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  BUSINESS_CANONICAL_CATEGORY_SLUGS,
  BUSINESS_EXPLORER_COPY_BY_LOCALE,
  BUSINESS_LABELS_BY_LOCALE,
  getLocalizedBusinessCategoryLabel,
  normalizeBusinessCategorySlug,
  normalizeBusinessUiLocale,
  type BusinessListingsSortKey,
  type BusinessUiLocale,
} from '@/components/business/business-labels';
import BusinessListingCtaLink, {
  sanitizeInternalHref,
} from '@/components/business/BusinessListingCtaLink';
import type { PublicBusinessListingWithMeta } from '@/components/business/BusinessListingsExplorer';
import LazyBusinessListingsExplorer from '@/components/business/LazyBusinessListingsExplorer';
import BusinessLogoImage from '@/components/business/BusinessLogoImage';
import ScrollReadingProgress from '@/components/elementary/ScrollReadingProgress';
import PageShell from '../../components/page-shell';

export const revalidate = 1800;

export function generateStaticParams(): { slug: string }[] {
  return [];
}

const MAX_FACADE_QUERY_LENGTH = 100;
const FACADE_SORT_KEYS: readonly BusinessListingsSortKey[] = Object.freeze([
  'newest',
  'rating',
  'reviews',
  'price_asc',
  'price_desc',
  'name',
]);
const ISO_CURRENCY_CODE_RE = /^[A-Z]{3}$/;
const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const BIDI_AND_FORMAT_RE =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]+/g;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const INTL_LOCALE_BY_FORMAT_LOCALE: Readonly<Record<BusinessUiLocale, string>> =
  Object.freeze({
    vi: 'vi-VN',
    en: 'en-US',
  });

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function parseTimestampMs(iso: string | null | undefined): number {
  if (typeof iso !== 'string' || !iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function resolveFacadeDisplayName(
  listing: Pick<PublicBusinessListing, 'public_href' | 'item_name' | 'title'>
): string {
  return listing.public_href
    ? (listing.item_name ?? listing.title)
    : listing.title;
}

function resolveFacadeCategorySlug(
  listing: Pick<PublicBusinessListing, 'item_category_slug' | 'category_slug'>
): CanonicalCategorySlug | null {
  return (
    normalizeBusinessCategorySlug(listing.item_category_slug) ??
    normalizeBusinessCategorySlug(listing.category_slug)
  );
}

function resolveFacadeEffectiveRating(
  listing: Pick<
    PublicBusinessListing,
    | 'user_rating_weighted'
    | 'average_rating'
    | 'authentic_review_count'
    | 'total_reviews'
  >
): number | null {
  if (
    typeof listing.user_rating_weighted === 'number' &&
    Number.isFinite(listing.user_rating_weighted) &&
    listing.user_rating_weighted > 0
  ) {
    return listing.user_rating_weighted;
  }
  const avg = resolveMarketplaceAverageRating5(listing);
  return avg > 0 ? avg : null;
}

function resolveFacadeEffectiveReviewCount(
  listing: Pick<
    PublicBusinessListing,
    'authentic_review_count' | 'total_reviews'
  >
): number {
  return resolveEffectiveReviewCount(listing);
}

function normalizeFacadeCurrency(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(LONE_SURROGATE_RE, '')
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(CONTROL_CHAR_RE, '')
    .trim()
    .toUpperCase();
  if (cleaned === 'PCT') return 'PCT';
  if (ISO_CURRENCY_CODE_RE.test(cleaned)) return cleaned;
  return null;
}

function formatFacadeListingPrice(
  listing: PublicBusinessListingWithMeta,
  locale: string
): string {
  const categorySlug = resolveFacadeCategorySlug(listing);
  const minPrice =
    typeof listing.min_price === 'number' &&
    Number.isFinite(listing.min_price) &&
    listing.min_price > 0
      ? listing.min_price
      : null;
  const fallbackPrice =
    typeof listing.price_vnd === 'number' &&
    Number.isFinite(listing.price_vnd) &&
    listing.price_vnd > 0
      ? listing.price_vnd
      : null;

  const value = minPrice ?? fallbackPrice;
  if (value === null) return '';

  const listingRecord = listing as unknown as Record<string, unknown>;
  const explicitCurrency =
    normalizeFacadeCurrency(ownProp(listingRecord, 'price_currency')) ??
    normalizeFacadeCurrency(ownProp(listingRecord, 'currency'));
  const categoryDefaultCurrency = listingCurrencyForCategory(categorySlug);

  let currency: string;
  if (explicitCurrency) {
    currency = explicitCurrency;
  } else if (minPrice !== null) {
    currency = categoryDefaultCurrency;
  } else if (categoryDefaultCurrency === 'PCT' && value <= 100) {
    currency = 'PCT';
  } else {
    currency = 'VND';
  }

  const rawPriceUnit = ownProp(listingRecord, 'price_unit');
  const priceUnit =
    typeof rawPriceUnit === 'string' && rawPriceUnit.trim()
      ? rawPriceUnit.trim()
      : null;

  const formatLoc = toFormatLocale(locale);
  if (currency === 'PCT' || currency === 'VND') {
    return formatListingPrice(value, currency, formatLoc, {
      categorySlug,
      priceUnit,
    });
  }

  const suffix = resolveListingUnitSuffix(
    'VND',
    categorySlug,
    formatLoc,
    priceUnit
  );
  const scaled = Math.round(value * 100) / 100;
  const rounded = Number.isFinite(scaled) ? scaled : value;
  const hasFraction = Math.abs(rounded - Math.trunc(rounded)) > 1e-9;
  const intlLocale = INTL_LOCALE_BY_FORMAT_LOCALE[formatLoc];

  try {
    const formatted = new Intl.NumberFormat(intlLocale, {
      style: 'currency',
      currency,
      minimumFractionDigits: hasFraction ? 2 : 0,
      maximumFractionDigits: 2,
    }).format(rounded);
    return `${formatted}${suffix}`;
  } catch {
    return `${formatNumber(rounded, formatLoc)} ${currency}${suffix}`;
  }
}

function sortDefaultBusinessListings(
  listings: readonly PublicBusinessListingWithMeta[]
): readonly PublicBusinessListingWithMeta[] {
  return listings
    .map((listing, index) => ({ listing, index }))
    .sort((a, b) => {
      const diff =
        parseTimestampMs(b.listing.created_at) -
        parseTimestampMs(a.listing.created_at);
      return diff !== 0 ? diff : a.index - b.index;
    })
    .map((entry) => entry.listing);
}

function buildDefaultFacadeFacets(
  listings: readonly PublicBusinessListingWithMeta[]
) {
  const roleCounts = new Map<ListingRelationshipRole, number>();
  const kindCounts = new Map<ListingKind, number>();
  const categoryCounts = new Map<CanonicalCategorySlug, number>();

  for (const listing of listings) {
    roleCounts.set(
      listing.relationship_role,
      (roleCounts.get(listing.relationship_role) ?? 0) + 1
    );
    kindCounts.set(
      listing.listing_kind,
      (kindCounts.get(listing.listing_kind) ?? 0) + 1
    );
    const canonicalCat = resolveFacadeCategorySlug(listing);
    if (canonicalCat) {
      categoryCounts.set(
        canonicalCat,
        (categoryCounts.get(canonicalCat) ?? 0) + 1
      );
    }
  }

  const roles: Array<{
    readonly value: ListingRelationshipRole;
    readonly count: number;
  }> = [];
  for (const role of LISTING_RELATIONSHIP_ROLES) {
    const count = roleCounts.get(role) ?? 0;
    if (count > 0) {
      roles.push({ value: role, count });
    }
  }

  const kinds: Array<{ readonly value: ListingKind; readonly count: number }> =
    [];
  for (const kind of LISTING_KINDS) {
    const count = kindCounts.get(kind) ?? 0;
    if (count > 0) {
      kinds.push({ value: kind, count });
    }
  }

  const categories: Array<{
    readonly value: CanonicalCategorySlug;
    readonly count: number;
  }> = [];
  for (const catSlug of BUSINESS_CANONICAL_CATEGORY_SLUGS) {
    const count = categoryCounts.get(catSlug) ?? 0;
    if (count > 0) {
      categories.push({ value: catSlug, count });
    }
  }

  return { roles, kinds, categories };
}

interface ProfileCopy {
  readonly breadcrumbAriaLabel: string;
  readonly homeLabel: string;
  readonly directoryLabel: string;
  readonly verifiedBusinessBadge: string;
  readonly domainVerifiedBadge: string;
  readonly visitWebsite: string;
  readonly countryLabel: string;
  readonly primaryTypeLabel: string;
  readonly rolesHeading: string;
  readonly ownerCtaText: string;
  readonly ownerCtaButton: string;
  readonly legalNameLabel: string;
  readonly metaTitleSuffix: string;
  readonly metaDescFallback: (name: string, domain: string | null) => string;
}

const PROFILE_COPY_BY_LOCALE: Record<BusinessUiLocale, ProfileCopy> = {
  vi: {
    breadcrumbAriaLabel: 'Đường dẫn',
    homeLabel: 'Trang chủ',
    directoryLabel: 'Danh bạ Doanh nghiệp',
    verifiedBusinessBadge: 'Doanh nghiệp đã xác minh',
    domainVerifiedBadge: 'Tên miền đã xác thực',
    visitWebsite: 'Truy cập website chính thức',
    countryLabel: 'Quốc gia',
    primaryTypeLabel: 'Loại hình chính',
    rolesHeading: 'Vai trò hoạt động',
    ownerCtaText: 'Bạn đại diện cho doanh nghiệp này?',
    ownerCtaButton: 'Mở Bảng điều khiển Doanh nghiệp',
    legalNameLabel: 'Tên pháp lý',
    metaTitleSuffix: 'Hồ sơ Doanh nghiệp | Rate',
    metaDescFallback: (name, domain) =>
      `Hồ sơ doanh nghiệp đã xác minh ${name}${domain ? ` (${domain})` : ''} cùng các sản phẩm, dịch vụ và địa điểm liên kết trên Rate.`,
  },
  en: {
    breadcrumbAriaLabel: 'Breadcrumb',
    homeLabel: 'Home',
    directoryLabel: 'Business Directory',
    verifiedBusinessBadge: 'Verified Business',
    domainVerifiedBadge: 'Domain Verified',
    visitWebsite: 'Visit official website',
    countryLabel: 'Country',
    primaryTypeLabel: 'Primary Type',
    rolesHeading: 'Business Roles',
    ownerCtaText: 'Represent this business?',
    ownerCtaButton: 'Open Business Owner Dashboard',
    legalNameLabel: 'Legal name',
    metaTitleSuffix: 'Business Profile | Rate',
    metaDescFallback: (name, domain) =>
      `Verified business profile for ${name}${domain ? ` (${domain})` : ''} and its approved related products, services, and venues on Rate.`,
  },
};

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string; slug: string }>;
}): Promise<Metadata> {
  const { locale, slug } = await params;
  const lang = normalizeRateLocale(locale);
  const uiLocale = normalizeBusinessUiLocale(lang);
  const copy = PROFILE_COPY_BY_LOCALE[uiLocale];

  const detailResult = await getPublicBusinessDetailResult(slug);
  if (detailResult.status === 'degraded') {
    throw new RateDataUnavailableError(
      'Public business detail unavailable during metadata generation',
      null
    );
  }
  if (detailResult.status !== 'ok') {
    return {
      title: copy.metaTitleSuffix,
      robots: { index: false, follow: false },
    };
  }

  const { business } = detailResult.detail;
  const domainPart = business.primary_domain
    ? ` (${business.primary_domain})`
    : '';
  const title = fitTitle([
    `${business.name}${domainPart} - ${copy.metaTitleSuffix}`,
    `${business.name} - ${copy.metaTitleSuffix}`,
    business.name,
  ]);
  const description = fitDescription(
    business.description ??
      copy.metaDescFallback(business.name, business.primary_domain)
  );
  const alternates = buildHreflangAlternates(
    `/businesses/${encodeURIComponent(business.slug)}`
  );
  const ogCardPath = buildBusinessOgTruthCardPath(business.slug, lang);
  const ogImage =
    ogCardPath === SHARE_IMAGE.url
      ? SHARE_IMAGE
      : {
          url: absoluteUrl(ogCardPath),
          width: OG_TRUTH_CARD_WIDTH,
          height: OG_TRUTH_CARD_HEIGHT,
          type: 'image/png' as const,
          alt: cleanJsonLdText(title, 160) || 'Rate',
        };

  return {
    title,
    description,
    alternates,
    robots: buildRobotsMetadata(),
    openGraph: {
      ...pageOpenGraph(lang, alternates.canonical),
      title,
      description,
      images: [ogImage],
    },
    twitter: {
      ...defaultTwitterCard(ogImage),
      title,
      description,
    },
  };
}

export default async function BusinessProfilePage({
  params,
}: {
  params: Promise<{ locale: string; slug: string }>;
}) {
  const { locale, slug } = await params;
  const lang = normalizeRateLocale(locale);
  const uiLocale = normalizeBusinessUiLocale(lang);
  setRequestLocale(lang);

  const [detailResult, populatedCategorySlugs] = await Promise.all([
    getPublicBusinessDetailResult(slug),
    getCachedPopulatedCategorySlugs().catch((err) => {
      if (
        !isMissingSchemaTableError(err) &&
        shouldRethrowRuntimeRateDataError(err)
      ) {
        throw toRuntimeRateDataUnavailableError(
          'business profile populated categories',
          err
        );
      }
      return [] as string[];
    }),
  ]);

  if (
    detailResult.status === 'degraded' ||
    (detailResult.status === 'ok' && detailResult.degraded)
  ) {
    throw new RateDataUnavailableError(
      'Public business detail unavailable during ISR render',
      null
    );
  }
  if (detailResult.status !== 'ok') {
    notFound();
  }

  const { business, listings } = detailResult.detail;
  const copy = PROFILE_COPY_BY_LOCALE[uiLocale];
  const labels = BUSINESS_LABELS_BY_LOCALE[uiLocale];
  const explorerCopy = BUSINESS_EXPLORER_COPY_BY_LOCALE[uiLocale];
  const typedListings = listings as readonly PublicBusinessListingWithMeta[];
  const defaultSortedListings = sortDefaultBusinessListings(typedListings);
  const facadeFacets = buildDefaultFacadeFacets(typedListings);
  const facadeSearchInputId = 'business-listings-search-input';
  const websiteHref = business.primary_domain
    ? `https://${business.primary_domain}`
    : business.website_url;
  const orgRatingResult =
    await getPublicBusinessOrganizationRatingResult(business);
  if (orgRatingResult.degraded) {
    throw new RateDataUnavailableError(
      'Public business organization rating unavailable during ISR render',
      null
    );
  }
  const organizationRating = orgRatingResult.rating;
  const businessJsonLd = buildBusinessDetailJsonLd({
    business,
    listings,
    locale: lang,
    ratingValue: organizationRating?.ratingValue ?? null,
    reviewCount: organizationRating?.reviewCount ?? null,
    homeLabel: copy.homeLabel,
    directoryLabel: copy.directoryLabel,
  });

  return (
    <PageShell locale={lang} populatedCategorySlugs={populatedCategorySlugs}>
      <ScrollReadingProgress />
      <JsonLd data={businessJsonLd} />
      <section
        className="mx-auto flex w-full max-w-[1160px] flex-col gap-[24px] px-[16px] py-[28px] sm:px-[24px]"
        data-testid="business-profile-page"
      >
        <nav aria-label={copy.breadcrumbAriaLabel} data-testid="breadcrumb">
          <ol className="m-[0px]! flex list-none flex-wrap items-center gap-[8px] p-[0px]! text-[13px] text-fg-secondary">
            <li>
              <IntentLink
                href="/"
                data-slot="link"
                className="inline-flex min-h-[44px] items-center rounded-[4px] text-fg-secondary no-underline hover:text-fg-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[24px] lg:min-h-0"
              >
                {copy.homeLabel}
              </IntentLink>
            </li>
            <li aria-hidden="true" className="text-fg-muted">
              /
            </li>
            <li>
              <IntentLink
                href="/businesses"
                data-slot="link"
                className="inline-flex min-h-[44px] items-center rounded-[4px] text-fg-secondary no-underline hover:text-fg-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[24px] lg:min-h-0"
              >
                {copy.directoryLabel}
              </IntentLink>
            </li>
            <li aria-hidden="true" className="text-fg-muted">
              /
            </li>
            <li aria-current="page" className="font-semibold text-fg-primary">
              {business.name}
            </li>
          </ol>
        </nav>

        {/* Website-Anchored Trustpilot-style Business Banner */}
        <Card className="border-[1px] border-solid border-border-subtle">
          <CardContent className="flex flex-col gap-[18px] p-[20px] sm:p-[28px]">
            <div className="flex flex-col gap-[16px] sm:flex-row sm:items-start sm:justify-between">
              <div className="flex items-start gap-[16px]">
                <BusinessLogoImage
                  name={business.name}
                  logoUrl={business.logo_url}
                  size="lg"
                  loading="eager"
                  fetchPriority="high"
                />
                <div className="min-w-0 flex-1">
                  <div className="mb-[6px] flex flex-wrap items-center gap-[6px]">
                    <Badge variant="success">
                      <BusinessIcon name="patchCheck" aria-hidden="true" />
                      <span>{copy.verifiedBusinessBadge}</span>
                    </Badge>
                    {business.domain_verified_at && (
                      <Badge variant="info">
                        <BusinessIcon name="shieldCheck" aria-hidden="true" />
                        <span>{copy.domainVerifiedBadge}</span>
                      </Badge>
                    )}
                    <Badge variant="secondary">{business.country_code}</Badge>
                  </div>

                  <h1 className="m-[0px] text-[1.5rem] leading-[1.2] font-bold text-fg-primary sm:text-[1.875rem]">
                    {business.name}
                  </h1>

                  {business.legal_name && (
                    <p className="mt-[4px] mb-[0px] text-[13px] text-fg-secondary">
                      {copy.legalNameLabel}: {business.legal_name}
                    </p>
                  )}

                  {organizationRating && (
                    <div
                      className="mt-[8px]"
                      data-testid="business-organization-rating"
                    >
                      <StarRating
                        value={organizationRating.ratingValue}
                        count={organizationRating.reviewCount}
                        size="md"
                      />
                    </div>
                  )}

                  {websiteHref && (
                    <div className="mt-[10px]">
                      <a
                        href={websiteHref}
                        target="_blank"
                        rel="noopener noreferrer nofollow"
                        className="inline-flex min-h-[44px] items-center gap-[8px] rounded-[8px] border-[1px] border-solid border-border-strong bg-elevated px-[12px] py-[7px] text-[14px] font-semibold text-fg-primary no-underline transition-colors hover:border-ink-primary hover:text-ink-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-0"
                        data-testid="business-primary-domain-link"
                      >
                        <BusinessIcon
                          name="globe"
                          aria-hidden="true"
                          className="text-ink-primary"
                        />
                        <span>{business.primary_domain ?? websiteHref}</span>
                        <BusinessIcon
                          name="arrowUpRight"
                          aria-hidden="true"
                          size={12}
                          className="text-fg-secondary"
                        />
                      </a>
                    </div>
                  )}
                </div>
              </div>

              <div className="flex flex-col items-start gap-[8px] sm:items-end">
                <span className="text-[12px] text-fg-secondary">
                  {copy.ownerCtaText}
                </span>
                <Button
                  asChild
                  variant="outline"
                  size="sm"
                  className="min-h-[44px] sm:min-h-9"
                >
                  <IntentLink href="/business">
                    {copy.ownerCtaButton}
                  </IntentLink>
                </Button>
              </div>
            </div>

            {business.description && (
              <p
                className="m-[0px] max-w-[82ch] text-[14px] leading-[1.65] text-fg-secondary"
                data-testid="business-profile-description"
              >
                {business.description}
              </p>
            )}

            {/* Business Roles */}
            <div className="flex flex-wrap items-center gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[14px]">
              <span className="text-[12px] font-semibold text-fg-secondary">
                {copy.rolesHeading}:
              </span>
              {business.business_roles.map((role) => (
                <Badge
                  key={role}
                  variant={role === business.primary_type ? 'brand' : 'default'}
                >
                  {labels.businessTypes[role]}
                </Badge>
              ))}
            </div>
          </CardContent>
        </Card>

        {/* Related Items & Listings Explorer (interaction-gated code-split with SSR-parity facade, #3967) */}
        <LazyBusinessListingsExplorer
          locale={lang}
          businessSlug={business.slug}
          listings={listings}
        >
          <div
            className="flex flex-col gap-[14px]"
            data-testid="business-listings-explorer"
            data-business-slug={business.slug}
          >
            <div className="flex flex-wrap items-center justify-between gap-[8px]">
              <h2 className="m-[0px] flex items-center gap-[8px] text-[1.25rem] font-bold text-fg-primary">
                <BusinessIcon
                  name="layers"
                  aria-hidden="true"
                  className="text-ink-primary"
                />
                <span>{explorerCopy.relatedItemsHeading}</span>
              </h2>
              <Badge variant="secondary">
                {explorerCopy.relatedItemsCount(typedListings.length)}
              </Badge>
            </div>

            {typedListings.length === 0 ? (
              <Card className="border-[1px] border-solid border-border-subtle">
                <CardContent className="py-[32px] text-center text-[14px] text-fg-secondary">
                  {explorerCopy.emptyListings}
                </CardContent>
              </Card>
            ) : (
              <>
                <Card
                  className="border-[1px] border-solid border-border-subtle"
                  data-testid="business-listings-explorer-controls"
                >
                  <CardContent className="flex flex-col gap-[14px] p-[16px] sm:p-[20px]">
                    <search aria-label={explorerCopy.searchLabel}>
                      <form
                        className="flex flex-col gap-[10px] sm:flex-row sm:items-end"
                        data-testid="business-listings-search-form"
                      >
                        <div className="flex flex-1 flex-col gap-[6px]">
                          <label
                            htmlFor={facadeSearchInputId}
                            className="text-[13px] font-semibold text-fg-primary"
                          >
                            {explorerCopy.searchLabel}
                          </label>
                          <div className="relative flex items-center">
                            <Input
                              id={facadeSearchInputId}
                              name="q"
                              type="search"
                              defaultValue=""
                              placeholder={explorerCopy.searchPlaceholder}
                              maxLength={MAX_FACADE_QUERY_LENGTH}
                              autoCorrect="off"
                              autoCapitalize="none"
                              spellCheck={false}
                              enterKeyHint="search"
                              className="min-h-[44px] pr-[48px] sm:min-h-10 sm:pr-[40px]"
                              data-testid="business-listings-search-input"
                            />
                          </div>
                        </div>
                        <Button
                          type="submit"
                          variant="primary"
                          size="sm"
                          className="min-h-[44px] shrink-0 px-[16px] sm:h-10 sm:min-h-10"
                          data-testid="business-listings-search-submit"
                        >
                          <BusinessIcon name="search" aria-hidden="true" />
                          <span>{explorerCopy.searchSubmit}</span>
                        </Button>
                      </form>
                    </search>

                    {/* Role filters */}
                    <div className="flex flex-col gap-[6px]">
                      <span className="text-[12px] font-semibold text-fg-secondary">
                        {explorerCopy.roleFilterLabel}
                      </span>
                      <div
                        className="flex flex-wrap items-center gap-[6px]"
                        role="group"
                        aria-label={explorerCopy.roleFilterLabel}
                        data-testid="business-listings-role-filters"
                      >
                        <Button
                          type="button"
                          size="sm"
                          variant="primary"
                          aria-pressed={true}
                          className="min-h-[44px] sm:min-h-9"
                          data-testid="business-listings-role-all"
                        >
                          {explorerCopy.allOption}
                        </Button>
                        {facadeFacets.roles.map(({ value, count }) => (
                          <Button
                            key={value}
                            type="button"
                            size="sm"
                            variant="outline"
                            aria-pressed={false}
                            className="min-h-[44px] sm:min-h-9"
                            data-testid={`business-listings-role-${value}`}
                          >
                            <span>{labels.relationshipRoles[value]}</span>
                            <span className="rate-tabular opacity-80">
                              ({count})
                            </span>
                          </Button>
                        ))}
                      </div>
                    </div>

                    {/* Kind & Category filters */}
                    <div className="flex flex-col gap-[6px]">
                      <span className="text-[12px] font-semibold text-fg-secondary">
                        {explorerCopy.kindFilterLabel}
                      </span>
                      <div
                        className="flex flex-wrap items-center gap-[6px]"
                        role="group"
                        aria-label={explorerCopy.kindFilterLabel}
                        data-testid="business-listings-kind-filters"
                      >
                        <Button
                          type="button"
                          size="sm"
                          variant="primary"
                          aria-pressed={true}
                          className="min-h-[44px] sm:min-h-9"
                          data-testid="business-listings-kind-all"
                        >
                          {explorerCopy.allOption}
                        </Button>
                        {facadeFacets.kinds.map(({ value, count }) => (
                          <Button
                            key={`kind-${value}`}
                            type="button"
                            size="sm"
                            variant="outline"
                            aria-pressed={false}
                            className="min-h-[44px] sm:min-h-9"
                            data-testid={`business-listings-kind-${value}`}
                          >
                            <span>{labels.listingKinds[value]}</span>
                            <span className="rate-tabular opacity-80">
                              ({count})
                            </span>
                          </Button>
                        ))}
                        {facadeFacets.categories.map(({ value, count }) => {
                          const catLabel = getLocalizedBusinessCategoryLabel(
                            value,
                            uiLocale
                          );
                          if (!catLabel) return null;
                          return (
                            <Button
                              key={`cat-${value}`}
                              type="button"
                              size="sm"
                              variant="outline"
                              aria-pressed={false}
                              className="min-h-[44px] sm:min-h-9"
                              data-testid={`business-listings-kind-${value}`}
                            >
                              <span>{catLabel}</span>
                              <span className="rate-tabular opacity-80">
                                ({count})
                              </span>
                            </Button>
                          );
                        })}
                      </div>
                    </div>

                    {/* Sort controls */}
                    <div className="flex flex-col gap-[6px]">
                      <span className="text-[12px] font-semibold text-fg-secondary">
                        {explorerCopy.sortLabel}
                      </span>
                      <div
                        className="flex flex-wrap items-center gap-[6px]"
                        role="group"
                        aria-label={explorerCopy.sortLabel}
                        data-testid="business-listings-sort-controls"
                      >
                        {FACADE_SORT_KEYS.map((sortKey) => {
                          const active = sortKey === 'newest';
                          return (
                            <Button
                              key={sortKey}
                              type="button"
                              size="sm"
                              variant={active ? 'primary' : 'outline'}
                              aria-pressed={active}
                              className="min-h-[44px] sm:min-h-9"
                              data-testid={`business-listings-sort-${sortKey}`}
                            >
                              {explorerCopy.sortOptions[sortKey]}
                            </Button>
                          );
                        })}
                      </div>
                    </div>

                    {/* Results summary */}
                    <div className="flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[10px]">
                      <p
                        className="m-[0px] text-[13px] font-medium text-fg-secondary"
                        role="status"
                        aria-live="polite"
                        data-testid="business-listings-results-summary"
                      >
                        {explorerCopy.resultsSummary(
                          defaultSortedListings.length,
                          typedListings.length
                        )}
                      </p>
                    </div>
                  </CardContent>
                </Card>

                <div
                  className="grid grid-cols-1 gap-[16px] md:grid-cols-2"
                  data-testid="business-related-listings-grid"
                >
                  {defaultSortedListings.map((listing, index) => {
                    const effectiveRating =
                      resolveFacadeEffectiveRating(listing);
                    const effectiveReviewCount =
                      resolveFacadeEffectiveReviewCount(listing);
                    const formattedPrice = formatFacadeListingPrice(
                      listing,
                      uiLocale
                    );
                    const listingDisplayName =
                      resolveFacadeDisplayName(listing);
                    const resolvedCategorySlug =
                      resolveFacadeCategorySlug(listing);
                    const localizedCategoryLabel =
                      getLocalizedBusinessCategoryLabel(
                        resolvedCategorySlug,
                        uiLocale
                      );
                    const hasExpertScoreField = Object.hasOwn(
                      listing,
                      'expert_score_10'
                    );
                    const safePublicHref = sanitizeInternalHref(
                      listing.public_href
                    );
                    const cardContainmentClass =
                      index >= 2
                        ? '[@media_screen]:[content-visibility:auto] [@media_screen]:[contain-intrinsic-block-size:auto_220px]'
                        : '[@media_screen]:[contain:layout_style]';

                    return (
                      <Card
                        key={listing.id}
                        className={`flex flex-col border-[1px] border-solid border-border-subtle ${cardContainmentClass}`}
                        data-testid={`business-listing-card-${listing.id}`}
                      >
                        <CardContent className="flex flex-1 flex-col justify-between gap-[12px] p-[16px]">
                          <div className="flex items-start gap-[14px]">
                            {listing.item_thumbnail && (
                              <div className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-[8px] border-[1px] border-solid border-border-subtle bg-surface p-[4px]">
                                <ProductImage
                                  src={listing.item_thumbnail}
                                  alt={listingDisplayName}
                                  width={56}
                                  height={56}
                                  loading="lazy"
                                  decoding="async"
                                  className="max-h-full max-w-full object-contain"
                                  fallback={
                                    <BusinessIcon
                                      name="layers"
                                      aria-hidden="true"
                                      className="text-fg-muted"
                                    />
                                  }
                                />
                              </div>
                            )}
                            <div className="min-w-0 flex-1">
                              <div className="mb-[6px] flex flex-wrap items-center gap-[6px]">
                                <Badge variant="brand">
                                  <BusinessIcon
                                    name="checkCircleFill"
                                    aria-hidden="true"
                                  />
                                  <span>
                                    {
                                      labels.relationshipRoles[
                                        listing.relationship_role
                                      ]
                                    }
                                  </span>
                                </Badge>
                                <Badge variant="secondary">
                                  {labels.listingKinds[listing.listing_kind]}
                                </Badge>
                                {localizedCategoryLabel && (
                                  <Badge
                                    variant="outline"
                                    data-testid={`business-listing-category-${listing.id}`}
                                  >
                                    {localizedCategoryLabel}
                                  </Badge>
                                )}
                              </div>

                              <h3 className="m-[0px] text-[1rem] leading-[1.35] font-bold text-fg-primary">
                                {safePublicHref ? (
                                  <IntentLink
                                    href={safePublicHref}
                                    className="text-fg-primary no-underline hover:underline"
                                  >
                                    {listingDisplayName}
                                  </IntentLink>
                                ) : (
                                  listingDisplayName
                                )}
                              </h3>

                              {(effectiveRating !== null ||
                                hasExpertScoreField) && (
                                <div className="mt-[6px] flex flex-wrap items-center gap-[8px]">
                                  <span
                                    className="rate-user-stars"
                                    {...(effectiveRating === null
                                      ? {
                                          title:
                                            uiLocale === 'en'
                                              ? 'User: No reviews yet'
                                              : 'Người dùng: Chưa có đánh giá',
                                        }
                                      : {})}
                                  >
                                    <RatingRoleIcon
                                      kind="user"
                                      muted={effectiveRating === null}
                                    />
                                    <StarRating
                                      value={effectiveRating}
                                      count={
                                        effectiveRating !== null
                                          ? effectiveReviewCount
                                          : null
                                      }
                                      size="sm"
                                      showEmptyStars
                                      emptyAriaLabel={
                                        uiLocale === 'en'
                                          ? 'User: No reviews yet'
                                          : 'Người dùng: Chưa có đánh giá'
                                      }
                                    />
                                  </span>
                                  {hasExpertScoreField && (
                                    <ExpertStarRating
                                      score10={listing.expert_score_10}
                                      size="sm"
                                      showEmptyStars
                                      isAutomatedBenchmark={isRecordAutomatedBenchmarkOnly(
                                        listing
                                      )}
                                    />
                                  )}
                                </div>
                              )}

                              {listing.summary && (
                                <p className="mt-[6px] mb-[0px] line-clamp-2 text-[13px] leading-[1.5] text-fg-secondary">
                                  {listing.summary}
                                </p>
                              )}

                              {(listing.address || listing.province) && (
                                <p className="mt-[6px] mb-[0px] flex items-center gap-[5px] text-[12px] text-fg-secondary">
                                  <BusinessIcon
                                    name="geoAlt"
                                    aria-hidden="true"
                                  />
                                  <span>
                                    {[listing.address, listing.province]
                                      .filter(Boolean)
                                      .join(', ')}
                                  </span>
                                </p>
                              )}
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[10px]">
                            <span
                              className="rate-tabular text-[13px] font-bold text-fg-primary"
                              data-testid={`business-listing-price-${listing.id}`}
                            >
                              {formattedPrice}
                            </span>
                            <div className="flex flex-wrap items-center gap-[10px]">
                              <BusinessListingCtaLink
                                locale={uiLocale}
                                listingName={listingDisplayName}
                                publicHref={listing.public_href}
                                websiteUrl={listing.website_url}
                              />
                            </div>
                          </div>
                        </CardContent>
                      </Card>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        </LazyBusinessListingsExplorer>
      </section>
    </PageShell>
  );
}
