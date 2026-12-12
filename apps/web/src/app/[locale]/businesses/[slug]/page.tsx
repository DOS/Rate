import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { setRequestLocale } from 'next-intl/server';
import {
  BsArrowLeft,
  BsArrowUpRight,
  BsBuilding,
  BsCheckCircleFill,
  BsGeoAlt,
  BsGlobe,
  BsLayers,
  BsPatchCheck,
  BsShieldCheck,
} from 'react-icons/bs';
import { Link } from '@/lib/navigation';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import JsonLd from '@/components/seo/JsonLd';
import { buildBusinessDetailJsonLd } from '@/lib/business-seo';
import {
  OG_TRUTH_CARD_HEIGHT,
  OG_TRUTH_CARD_WIDTH,
  SHARE_IMAGE,
  SITE_URL,
  absoluteUrl,
  buildBusinessOgTruthCardPath,
  buildRobotsMetadata,
  cleanJsonLdText,
  defaultTwitterCard,
  fitDescription,
  fitTitle,
  pageOpenGraph,
} from '@/lib/seo';
import { formatPriceVnd } from '@/lib/locale-format';
import { getCachedPopulatedCategorySlugs } from '@/server/rate';
import {
  getPublicBusinessDetail,
  getPublicBusinessOrganizationRating,
} from '@/server/rate/businesses';
import ProductImage from '@/components/elementary/ProductImage';
import StarRating from '@/components/elementary/StarRating';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  BUSINESS_LABELS_BY_LOCALE,
  normalizeBusinessUiLocale,
  type BusinessUiLocale,
} from '@/components/business/business-labels';
import PageShell from '../../components/page-shell';

export const revalidate = 300;

export function generateStaticParams(): { slug: string }[] {
  return [];
}

interface ProfileCopy {
  readonly homeLabel: string;
  readonly directoryLabel: string;
  readonly backToDirectory: string;
  readonly verifiedBusinessBadge: string;
  readonly domainVerifiedBadge: string;
  readonly visitWebsite: string;
  readonly countryLabel: string;
  readonly primaryTypeLabel: string;
  readonly rolesHeading: string;
  readonly relatedItemsHeading: string;
  readonly relatedItemsCount: (n: number) => string;
  readonly emptyListings: string;
  readonly viewItemPage: string;
  readonly viewItemPageAria: (name: string) => string;
  readonly externalListingLink: string;
  readonly externalListingLinkAria: (name: string) => string;
  readonly ownerCtaText: string;
  readonly ownerCtaButton: string;
  readonly legalNameLabel: string;
  readonly metaTitleSuffix: string;
  readonly metaDescFallback: (name: string, domain: string | null) => string;
}

const PROFILE_COPY_BY_LOCALE: Record<BusinessUiLocale, ProfileCopy> = {
  vi: {
    homeLabel: 'Trang chủ',
    directoryLabel: 'Danh bạ Doanh nghiệp',
    backToDirectory: 'Quay lại Danh bạ Doanh nghiệp',
    verifiedBusinessBadge: 'Doanh nghiệp đã xác minh',
    domainVerifiedBadge: 'Tên miền đã xác thực',
    visitWebsite: 'Truy cập website chính thức',
    countryLabel: 'Quốc gia',
    primaryTypeLabel: 'Loại hình chính',
    rolesHeading: 'Vai trò hoạt động',
    relatedItemsHeading: 'Sản phẩm, dịch vụ & địa điểm liên kết',
    relatedItemsCount: (n) => `${n} mục đã duyệt`,
    emptyListings:
      'Doanh nghiệp này chưa có sản phẩm, dịch vụ hoặc địa điểm liên kết công khai.',
    viewItemPage: 'Xem trang đánh giá trên Rate.vn',
    viewItemPageAria: (name) => `Xem trang đánh giá trên Rate.vn cho ${name}`,
    externalListingLink: 'Xem liên kết website',
    externalListingLinkAria: (name) => `Xem liên kết website của ${name}`,
    ownerCtaText: 'Bạn đại diện cho doanh nghiệp này?',
    ownerCtaButton: 'Mở Bảng điều khiển Doanh nghiệp',
    legalNameLabel: 'Tên pháp lý',
    metaTitleSuffix: 'Hồ sơ Doanh nghiệp | Rate.vn',
    metaDescFallback: (name, domain) =>
      `Hồ sơ doanh nghiệp đã xác minh ${name}${domain ? ` (${domain})` : ''} cùng các sản phẩm, dịch vụ và địa điểm liên kết trên Rate.vn.`,
  },
  en: {
    homeLabel: 'Home',
    directoryLabel: 'Business Directory',
    backToDirectory: 'Back to Business Directory',
    verifiedBusinessBadge: 'Verified Business',
    domainVerifiedBadge: 'Domain Verified',
    visitWebsite: 'Visit official website',
    countryLabel: 'Country',
    primaryTypeLabel: 'Primary Type',
    rolesHeading: 'Business Roles',
    relatedItemsHeading: 'Related Items & Listings',
    relatedItemsCount: (n) =>
      n === 1 ? '1 approved listing' : `${n} approved listings`,
    emptyListings:
      'This verified business does not have any public approved listings yet.',
    viewItemPage: 'View on Rate.vn',
    viewItemPageAria: (name) => `View on Rate.vn for ${name}`,
    externalListingLink: 'Visit listing link',
    externalListingLinkAria: (name) => `Visit listing link for ${name}`,
    ownerCtaText: 'Represent this business?',
    ownerCtaButton: 'Open Business Owner Dashboard',
    legalNameLabel: 'Legal name',
    metaTitleSuffix: 'Business Profile | Rate.vn',
    metaDescFallback: (name, domain) =>
      `Verified business profile for ${name}${domain ? ` (${domain})` : ''} and its approved related products, services, and venues on Rate.vn.`,
  },
  cs: {
    homeLabel: 'Domů',
    directoryLabel: 'Adresář firem',
    backToDirectory: 'Zpět do adresáře firem',
    verifiedBusinessBadge: 'Ověřená firma',
    domainVerifiedBadge: 'Ověřená doména',
    visitWebsite: 'Navštívit oficiální web',
    countryLabel: 'Země',
    primaryTypeLabel: 'Hlavní typ',
    rolesHeading: 'Role firmy',
    relatedItemsHeading: 'Související položky a nabídky',
    relatedItemsCount: (n) =>
      n === 1 ? '1 schválená položka' : `${n} schválených položek`,
    emptyListings:
      'Tato ověřená firma zatím nemá žádné veřejně schválené položky.',
    viewItemPage: 'Zobrazit na Rate.vn',
    viewItemPageAria: (name) => `Zobrazit na Rate.vn: ${name}`,
    externalListingLink: 'Otevřít odkaz nabídky',
    externalListingLinkAria: (name) => `Otevřít odkaz nabídky: ${name}`,
    ownerCtaText: 'Zastupujete tuto firmu?',
    ownerCtaButton: 'Otevřít firemní panel',
    legalNameLabel: 'Právní název',
    metaTitleSuffix: 'Profil firmy | Rate.vn',
    metaDescFallback: (name, domain) =>
      `Ověřený profil firmy ${name}${domain ? ` (${domain})` : ''} a její schválené produkty, služby a místa na Rate.vn.`,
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

  const detail = await getPublicBusinessDetail(slug);
  if (!detail) {
    return {
      title: copy.metaTitleSuffix,
      robots: { index: false, follow: false },
    };
  }

  const { business } = detail;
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
  const canonicalUrl = `${SITE_URL}/businesses/${encodeURIComponent(business.slug)}`;
  const ogCardPath = buildBusinessOgTruthCardPath(business.slug, lang);
  const ogImage =
    ogCardPath === SHARE_IMAGE.url
      ? SHARE_IMAGE
      : {
          url: absoluteUrl(ogCardPath),
          width: OG_TRUTH_CARD_WIDTH,
          height: OG_TRUTH_CARD_HEIGHT,
          type: 'image/png' as const,
          alt: cleanJsonLdText(title, 160) || 'Rate.vn',
        };

  return {
    title,
    description,
    alternates: {
      canonical: canonicalUrl,
      languages: {
        vi: `${SITE_URL}/businesses/${encodeURIComponent(business.slug)}`,
        en: `${SITE_URL}/en/businesses/${encodeURIComponent(business.slug)}`,
        cs: `${SITE_URL}/cs/businesses/${encodeURIComponent(business.slug)}`,
        'x-default': `${SITE_URL}/businesses/${encodeURIComponent(business.slug)}`,
      },
    },
    robots: buildRobotsMetadata(),
    openGraph: {
      ...pageOpenGraph(lang, canonicalUrl),
      title,
      description,
      images: [ogImage],
    },
    twitter: defaultTwitterCard(ogImage),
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

  const [detail, populatedCategorySlugs] = await Promise.all([
    getPublicBusinessDetail(slug),
    getCachedPopulatedCategorySlugs().catch(() => [] as string[]),
  ]);

  if (!detail) {
    notFound();
  }

  const { business, listings } = detail;
  const copy = PROFILE_COPY_BY_LOCALE[uiLocale];
  const labels = BUSINESS_LABELS_BY_LOCALE[uiLocale];
  const websiteHref = business.primary_domain
    ? `https://${business.primary_domain}`
    : business.website_url;
  const organizationRating =
    await getPublicBusinessOrganizationRating(business);
  const businessJsonLd = buildBusinessDetailJsonLd({
    business,
    ratingValue: organizationRating?.ratingValue ?? null,
    reviewCount: organizationRating?.reviewCount ?? null,
    homeLabel: copy.homeLabel,
    directoryLabel: copy.directoryLabel,
  });

  return (
    <PageShell locale={lang} populatedCategorySlugs={populatedCategorySlugs}>
      <JsonLd data={businessJsonLd} />
      <section
        className="mx-auto flex w-full max-w-[1160px] flex-col gap-[24px] px-[16px] py-[28px] sm:px-[24px]"
        data-testid="business-profile-page"
      >
        <div>
          <Link
            href="/businesses"
            className="inline-flex items-center gap-[6px] text-[13px] font-semibold text-fg-secondary no-underline hover:text-fg-primary"
          >
            <BsArrowLeft aria-hidden="true" />
            <span>{copy.backToDirectory}</span>
          </Link>
        </div>

        {/* Website-Anchored Trustpilot-style Business Banner */}
        <Card className="border-[1px] border-solid border-border-subtle">
          <CardContent className="flex flex-col gap-[18px] p-[20px] sm:p-[28px]">
            <div className="flex flex-col gap-[16px] sm:flex-row sm:items-start sm:justify-between">
              <div className="flex items-start gap-[16px]">
                <div className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-[12px] border-[1px] border-solid border-border-subtle bg-elevated p-[6px]">
                  {business.logo_url ? (
                    <img
                      src={business.logo_url}
                      alt={business.name}
                      data-rate-image=""
                      className="max-h-full max-w-full object-contain"
                    />
                  ) : (
                    <BsBuilding
                      aria-hidden="true"
                      size={28}
                      className="text-fg-secondary"
                    />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="mb-[6px] flex flex-wrap items-center gap-[6px]">
                    <Badge variant="success">
                      <BsPatchCheck aria-hidden="true" />
                      <span>{copy.verifiedBusinessBadge}</span>
                    </Badge>
                    {business.domain_verified_at && (
                      <Badge variant="info">
                        <BsShieldCheck aria-hidden="true" />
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
                        className="inline-flex items-center gap-[8px] rounded-[8px] border-[1px] border-solid border-border-strong bg-elevated px-[12px] py-[7px] text-[14px] font-semibold text-fg-primary no-underline transition-colors hover:border-ink-primary hover:text-ink-primary"
                        data-testid="business-primary-domain-link"
                      >
                        <BsGlobe
                          aria-hidden="true"
                          className="text-ink-primary"
                        />
                        <span>{business.primary_domain ?? websiteHref}</span>
                        <BsArrowUpRight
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
                <Button asChild variant="outline" size="sm">
                  <Link href="/business">{copy.ownerCtaButton}</Link>
                </Button>
              </div>
            </div>

            {business.description && (
              <p className="m-[0px] max-w-[82ch] text-[14px] leading-[1.65] text-fg-secondary">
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

        {/* Related Items & Listings Section */}
        <div className="flex flex-col gap-[14px]">
          <div className="flex flex-wrap items-center justify-between gap-[8px]">
            <h2 className="m-[0px] flex items-center gap-[8px] text-[1.25rem] font-bold text-fg-primary">
              <BsLayers aria-hidden="true" className="text-ink-primary" />
              <span>{copy.relatedItemsHeading}</span>
            </h2>
            <Badge variant="secondary">
              {copy.relatedItemsCount(listings.length)}
            </Badge>
          </div>

          {listings.length === 0 ? (
            <Card className="border-[1px] border-solid border-border-subtle">
              <CardContent className="py-[32px] text-center text-[14px] text-fg-secondary">
                {copy.emptyListings}
              </CardContent>
            </Card>
          ) : (
            <div
              className="grid grid-cols-1 gap-[16px] md:grid-cols-2"
              data-testid="business-related-listings-grid"
            >
              {listings.map((listing) => {
                const effectiveRating =
                  listing.user_rating_weighted != null &&
                  listing.user_rating_weighted > 0
                    ? listing.user_rating_weighted
                    : listing.average_rating;
                const effectiveReviewCount =
                  listing.authentic_review_count > 0
                    ? listing.authentic_review_count
                    : listing.total_reviews;
                const effectivePrice = listing.min_price ?? listing.price_vnd;
                const listingDisplayName = listing.item_name ?? listing.title;

                return (
                  <Card
                    key={listing.id}
                    className="flex flex-col border-[1px] border-solid border-border-subtle"
                    data-testid={`business-listing-card-${listing.id}`}
                  >
                    <CardContent className="flex flex-1 flex-col justify-between gap-[12px] p-[16px]">
                      <div className="flex items-start gap-[14px]">
                        {listing.item_thumbnail && (
                          <div className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-[8px] border-[1px] border-solid border-border-subtle bg-surface p-[4px]">
                            <ProductImage
                              src={listing.item_thumbnail}
                              alt={listing.item_name ?? listing.title}
                              className="max-h-full max-w-full object-contain"
                              fallback={
                                <BsLayers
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
                              <BsCheckCircleFill aria-hidden="true" />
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
                            {(listing.item_category_slug ??
                              listing.category_slug) && (
                              <Badge variant="outline">
                                {listing.item_category_slug ??
                                  listing.category_slug}
                              </Badge>
                            )}
                          </div>

                          <h3 className="m-[0px] text-[1rem] leading-[1.35] font-bold text-fg-primary">
                            {listing.public_href ? (
                              <Link
                                href={listing.public_href}
                                className="text-fg-primary no-underline hover:underline"
                              >
                                {listing.item_name ?? listing.title}
                              </Link>
                            ) : (
                              listing.title
                            )}
                          </h3>

                          {effectiveRating != null && effectiveRating > 0 && (
                            <div className="mt-[6px]">
                              <StarRating
                                value={effectiveRating}
                                count={effectiveReviewCount}
                                size="sm"
                              />
                            </div>
                          )}

                          {listing.summary && (
                            <p className="mt-[6px] mb-[0px] line-clamp-2 text-[13px] leading-[1.5] text-fg-secondary">
                              {listing.summary}
                            </p>
                          )}

                          {(listing.address || listing.province) && (
                            <p className="mt-[6px] mb-[0px] flex items-center gap-[5px] text-[12px] text-fg-secondary">
                              <BsGeoAlt aria-hidden="true" />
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
                        <span className="rate-tabular text-[13px] font-bold text-fg-primary">
                          {effectivePrice != null && effectivePrice > 0
                            ? formatPriceVnd(effectivePrice, lang)
                            : ''}
                        </span>
                        <div className="flex flex-wrap items-center gap-[10px]">
                          {listing.public_href ? (
                            <Link
                              href={listing.public_href}
                              aria-label={copy.viewItemPageAria(
                                listingDisplayName
                              )}
                              className="inline-flex items-center gap-[5px] text-[13px] font-semibold text-ink-primary no-underline hover:underline"
                            >
                              <span>{copy.viewItemPage}</span>
                              <BsArrowUpRight aria-hidden="true" size={12} />
                            </Link>
                          ) : listing.website_url ? (
                            <a
                              href={listing.website_url}
                              target="_blank"
                              rel="noopener noreferrer nofollow"
                              aria-label={copy.externalListingLinkAria(
                                listingDisplayName
                              )}
                              className="inline-flex items-center gap-[5px] text-[13px] font-semibold text-ink-primary no-underline hover:underline"
                            >
                              <span>{copy.externalListingLink}</span>
                              <BsArrowUpRight aria-hidden="true" size={12} />
                            </a>
                          ) : null}
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      </section>
    </PageShell>
  );
}
