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
import { getCachedPopulatedCategorySlugs } from '@/server/rate';
import {
  getPublicBusinessDetail,
  getPublicBusinessOrganizationRating,
} from '@/server/rate/businesses';
import StarRating from '@/components/elementary/StarRating';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  BUSINESS_LABELS_BY_LOCALE,
  normalizeBusinessUiLocale,
  type BusinessUiLocale,
} from '@/components/business/business-labels';
import BusinessListingsExplorer from '@/components/business/BusinessListingsExplorer';
import BusinessLogoImage from '@/components/business/BusinessLogoImage';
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
          alt: cleanJsonLdText(title, 160) || 'Rate.vn',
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
          <IntentLink
            href="/businesses"
            className="inline-flex items-center gap-[6px] text-[13px] font-semibold text-fg-secondary no-underline hover:text-fg-primary"
          >
            <BusinessIcon name="arrowLeft" aria-hidden="true" />
            <span>{copy.backToDirectory}</span>
          </IntentLink>
        </div>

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
                        className="inline-flex items-center gap-[8px] rounded-[8px] border-[1px] border-solid border-border-strong bg-elevated px-[12px] py-[7px] text-[14px] font-semibold text-fg-primary no-underline transition-colors hover:border-ink-primary hover:text-ink-primary"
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
                <Button asChild variant="outline" size="sm">
                  <IntentLink href="/business">
                    {copy.ownerCtaButton}
                  </IntentLink>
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

        {/* Related Items & Listings Explorer */}
        <BusinessListingsExplorer
          locale={lang}
          businessSlug={business.slug}
          listings={listings}
        />
      </section>
    </PageShell>
  );
}
