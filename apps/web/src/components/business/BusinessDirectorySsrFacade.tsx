import { useId } from 'react';
import type {
  BusinessType,
  PublicBusinessProfile,
} from '@/lib/business-directory';
import { sanitizeInlineText } from '@/lib/client-guards';
import { sanitizeMerchantLogoUrl } from '@/lib/merchant-logo';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  BUSINESS_LABELS_BY_LOCALE,
  normalizeBusinessUiLocale,
  type BusinessUiLocale,
} from './business-labels';
import {
  MAX_BUSINESS_DIRECTORY_QUERY_LENGTH,
  ROLE_FILTER_GROUPS,
  normalizeBusinessDirectoryUrlState,
  type RoleFilterGroupKey,
} from './business-directory-url';
import { BusinessIcon } from './BusinessIcon';

export interface BusinessDirectorySsrFacadeProps {
  readonly locale: string;
  readonly initialBusinesses: readonly PublicBusinessProfile[];
  readonly initialTotal: number;
  readonly initialQuery?: string;
  readonly initialRoleGroup?: RoleFilterGroupKey;
}

interface DirectoryFacadeCopy {
  readonly eyebrow: string;
  readonly title: string;
  readonly subtitle: string;
  readonly searchLabel: string;
  readonly searchPlaceholder: string;
  readonly searchSubmit: string;
  readonly clearSearchAria: string;
  readonly ownerCtaTitle: string;
  readonly ownerCtaDescription: string;
  readonly ownerCtaButton: string;
  readonly verifiedBadge: string;
  readonly domainVerifiedBadge: string;
  readonly relatedListingsCount: (n: number) => string;
  readonly viewProfileCta: string;
  readonly viewProfileCtaAria: (name: string) => string;
  readonly resultsSummary: (shown: number, total: number) => string;
  readonly emptyTitle: string;
  readonly emptyDescription: string;
  readonly emptyCta: string;
  readonly filterLabels: Record<RoleFilterGroupKey, string>;
}

const COPY_BY_LOCALE: Record<BusinessUiLocale, DirectoryFacadeCopy> = {
  vi: {
    eyebrow: 'Danh bạ Doanh nghiệp xác minh',
    title:
      'Danh bạ Doanh nghiệp trên Rate.vn - Nhận diện chính thức qua Website',
    subtitle:
      'Tra cứu doanh nghiệp bằng tên miền website hoặc tên thương hiệu. Mỗi hồ sơ đã xác minh hiển thị rõ vai trò (hãng sản xuất, đại lý, nhà bán lẻ, nhà cung cấp dịch vụ, đơn vị vận hành) và các sản phẩm, dịch vụ, địa điểm liên kết.',
    searchLabel: 'Tìm theo tên miền website hoặc tên doanh nghiệp',
    searchPlaceholder: 'Ví dụ: cellphones.com.vn, fptshop.com.vn, VinFast...',
    searchSubmit: 'Tìm kiếm',
    clearSearchAria: 'Xóa từ khóa tìm kiếm',
    ownerCtaTitle: 'Bạn là chủ doanh nghiệp?',
    ownerCtaDescription:
      'Đăng ký hồ sơ chính thức gắn tên miền website, quản lý nhiều sản phẩm, dịch vụ, địa điểm và phản hồi đánh giá khách hàng ngay trên Rate.vn.',
    ownerCtaButton: 'Đăng ký & quản lý listing',
    verifiedBadge: 'Đã xác minh',
    domainVerifiedBadge: 'Tên miền chính chủ',
    relatedListingsCount: (n) => `${n} mục liên kết`,
    viewProfileCta: 'Xem hồ sơ & mục liên kết',
    viewProfileCtaAria: (name) => {
      const trimmed = name.trim();
      return trimmed
        ? `Xem hồ sơ & mục liên kết của ${trimmed}`
        : 'Xem hồ sơ & mục liên kết';
    },
    resultsSummary: (shown, total) =>
      `Đang hiển thị ${shown} trên ${total} doanh nghiệp đã xác minh`,
    emptyTitle: 'Chưa tìm thấy doanh nghiệp đã xác minh phù hợp',
    emptyDescription:
      'Thử tìm với tên miền khác, bỏ bộ lọc vai trò hoặc đăng ký hồ sơ doanh nghiệp của bạn để xuất hiện trong danh bạ chính thức.',
    emptyCta: 'Đăng ký hồ sơ Doanh nghiệp',
    filterLabels: {
      all: 'Tất cả',
      manufacturer_brand: 'Nhà sản xuất & Thương hiệu',
      seller_distributor: 'Nhà bán lẻ & Đại lý',
      service_provider: 'Nhà cung cấp dịch vụ',
      place_operator: 'Địa điểm & Chuỗi',
      developer_contractor: 'Chủ đầu tư & Nhà thầu',
    },
  },
  en: {
    eyebrow: 'Verified Business Directory',
    title: 'Rate.vn Business Directory - Official Website-Anchored Identity',
    subtitle:
      'Look up verified businesses by their official website domain or brand name. Each verified profile shows its roles (manufacturer, brand, seller, distributor, service provider, venue operator) and approved related items and listings.',
    searchLabel: 'Search by website domain or business name',
    searchPlaceholder: 'e.g. cellphones.com.vn, fptshop.com.vn, VinFast...',
    searchSubmit: 'Search',
    clearSearchAria: 'Clear search query',
    ownerCtaTitle: 'Are you a business owner?',
    ownerCtaDescription:
      'Register your website-anchored business profile, manage multiple products, services, or venues, and reply officially to customer reviews on Rate.vn.',
    ownerCtaButton: 'Register & manage listings',
    verifiedBadge: 'Verified',
    domainVerifiedBadge: 'Domain Verified',
    relatedListingsCount: (n) =>
      n === 1 ? '1 related listing' : `${n} related listings`,
    viewProfileCta: 'View profile & related items',
    viewProfileCtaAria: (name) => {
      const trimmed = name.trim();
      return trimmed
        ? `View profile & related items for ${trimmed}`
        : 'View profile & related items';
    },
    resultsSummary: (shown, total) =>
      `Showing ${shown} of ${total} verified businesses`,
    emptyTitle: 'No verified businesses match your filter yet',
    emptyDescription:
      'Try another website domain, clear your role filter, or register your business to join the verified directory.',
    emptyCta: 'Register Your Business',
    filterLabels: {
      all: 'All',
      manufacturer_brand: 'Manufacturers & Brands',
      seller_distributor: 'Sellers & Distributors',
      service_provider: 'Service Providers',
      place_operator: 'Places & Chains',
      developer_contractor: 'Developers & Contractors',
    },
  },
  cs: {
    eyebrow: 'Ověřený adresář firem',
    title: 'Adresář firem na Rate.vn - Oficiální identita podle webové domény',
    subtitle:
      'Vyhledejte ověřené firmy podle jejich oficiální domény nebo názvu značky. Každý ověřený profil zobrazuje role firmy a schválené související produkty, služby a místa.',
    searchLabel: 'Hledat podle domény webu nebo názvu firmy',
    searchPlaceholder: 'Např. alza.cz, cellphones.com.vn, VinFast...',
    searchSubmit: 'Hledat',
    clearSearchAria: 'Vymazat vyhledávání',
    ownerCtaTitle: 'Jste majitel firmy?',
    ownerCtaDescription:
      'Zaregistrujte firemní profil navázaný na vaši doménu, spravujte více produktů, služeb či provozoven a oficiálně odpovídejte na recenze.',
    ownerCtaButton: 'Registrovat a spravovat nabídky',
    verifiedBadge: 'Ověřeno',
    domainVerifiedBadge: 'Ověřená doména',
    relatedListingsCount: (n) =>
      n === 1 ? '1 propojená položka' : `${n} propojených položek`,
    viewProfileCta: 'Zobrazit profil a položky',
    viewProfileCtaAria: (name) => {
      const trimmed = name.trim();
      return trimmed
        ? `Zobrazit profil a položky: ${trimmed}`
        : 'Zobrazit profil a položky';
    },
    resultsSummary: (shown, total) =>
      `Zobrazeno ${shown} z ${total} ověřených firem`,
    emptyTitle: 'Zatím nebyly nalezeny žádné odpovídající ověřené firmy',
    emptyDescription:
      'Zkuste jinou webovou doménu, zrušte filtr rolí nebo zaregistrujte svou firmu do oficiálního adresáře.',
    emptyCta: 'Registrovat firemní profil',
    filterLabels: {
      all: 'Vše',
      manufacturer_brand: 'Výrobci a značky',
      seller_distributor: 'Prodejci a distributoři',
      service_provider: 'Poskytovatelé služeb',
      place_operator: 'Místa a řetězce',
      developer_contractor: 'Developeři a dodavatelé',
    },
  },
};

function resolveBusinessTypeLabel(
  businessTypes: Record<string, string>,
  rawType: unknown
): string {
  if (typeof rawType === 'string' && Object.hasOwn(businessTypes, rawType)) {
    return businessTypes[rawType]!;
  }
  return businessTypes.other ?? '';
}

function BusinessFacadeLogo({
  name,
  logoUrl,
  loading,
  fetchPriority,
}: {
  readonly name: string;
  readonly logoUrl?: string | null;
  readonly loading: 'eager' | 'lazy';
  readonly fetchPriority?: 'high';
}) {
  const safeLogoUrl = sanitizeMerchantLogoUrl(logoUrl);
  if (!safeLogoUrl) {
    return (
      <div
        data-business-logo="fallback"
        className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-[8px] border-[1px] border-solid border-border-subtle bg-surface p-[4px]"
      >
        <BusinessIcon
          name="building"
          aria-hidden="true"
          size={20}
          className="text-fg-secondary"
        />
      </div>
    );
  }

  const safeAlt = sanitizeInlineText(name, 160, true);
  return (
    <div
      data-business-logo="image"
      className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-[8px] border-[1px] border-solid border-border-subtle bg-white p-[4px]"
    >
      <img
        loading={loading}
        {...(fetchPriority ? { fetchPriority } : {})}
        src={safeLogoUrl}
        alt={safeAlt}
        width={44}
        height={44}
        decoding="async"
        referrerPolicy="no-referrer"
        data-rate-image=""
        className="h-auto w-auto max-h-full max-w-full object-contain"
      />
    </div>
  );
}

/**
 * Pure Server Component SSR facade for `/businesses` (DOS/Rate#3999).
 *
 * Emits exact geometry, a11y landmarks, E2E testIds, server-safe logos, and
 * crawlable `<a href>` links with zero client-component bundle overhead while
 * `LazyBusinessDirectoryView` defers `BusinessDirectoryView.tsx` until first
 * interaction or query-param navigation.
 */
export default function BusinessDirectorySsrFacade({
  locale,
  initialBusinesses,
  initialTotal,
  initialQuery = '',
  initialRoleGroup = 'all',
}: BusinessDirectorySsrFacadeProps) {
  const lang = normalizeBusinessUiLocale(locale);
  const copy = COPY_BY_LOCALE[lang];
  const labels = BUSINESS_LABELS_BY_LOCALE[lang];
  const searchInputId = useId();

  const initialUrlState = normalizeBusinessDirectoryUrlState({
    q: initialQuery,
    role: initialRoleGroup,
  });
  const businesses: readonly PublicBusinessProfile[] = Array.isArray(
    initialBusinesses
  )
    ? initialBusinesses
    : [];
  const safeTotal =
    typeof initialTotal === 'number' &&
    Number.isFinite(initialTotal) &&
    initialTotal >= 0
      ? initialTotal
      : businesses.length;

  return (
    <section
      className="mx-auto flex w-full max-w-[1160px] flex-col gap-[24px] px-[16px] py-[28px] sm:px-[24px]"
      data-testid="business-directory-view"
    >
      {/* Trustpilot-style Hero & Search */}
      <Card className="border-[1px] border-solid border-border-subtle">
        <CardContent className="flex flex-col gap-[20px] p-[20px] sm:p-[28px]">
          <div className="flex flex-col gap-[10px]">
            <div className="flex flex-wrap items-center gap-[8px]">
              <Badge variant="brand">
                <BusinessIcon name="patchCheck" aria-hidden="true" />
                <span>{copy.eyebrow}</span>
              </Badge>
            </div>
            <h1 className="m-[0px] text-[1.625rem] leading-[1.2] font-bold tracking-tight text-fg-primary sm:text-[2rem]">
              {copy.title}
            </h1>
            <p className="m-[0px] max-w-[78ch] text-[15px] leading-[1.6] text-fg-secondary">
              {copy.subtitle}
            </p>
          </div>

          <search aria-label={copy.searchLabel}>
            <form
              action="/businesses"
              method="get"
              className="flex flex-col gap-[10px] sm:flex-row sm:items-end"
              data-testid="business-directory-search-form"
            >
              <div className="flex flex-1 flex-col gap-[6px]">
                <label
                  htmlFor={searchInputId}
                  className="text-[13px] font-semibold text-fg-primary"
                >
                  {copy.searchLabel}
                </label>
                <div className="relative flex items-center">
                  <Input
                    id={searchInputId}
                    name="q"
                    type="search"
                    defaultValue={initialUrlState.q}
                    placeholder={copy.searchPlaceholder}
                    maxLength={MAX_BUSINESS_DIRECTORY_QUERY_LENGTH}
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    enterKeyHint="search"
                    className="min-h-[44px] pr-[44px] sm:min-h-10 sm:pr-[40px]"
                    data-testid="business-directory-search-input"
                  />
                  {initialUrlState.q.trim().length > 0 && (
                    <button
                      type="button"
                      aria-label={copy.clearSearchAria}
                      className="absolute right-[4px] inline-flex h-10 w-10 cursor-pointer items-center justify-center rounded-[6px] bg-[transparent] text-fg-secondary hover:bg-elevated hover:text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none sm:right-[8px] sm:h-7 sm:w-7"
                    >
                      <BusinessIcon name="x" aria-hidden="true" size={18} />
                    </button>
                  )}
                </div>
              </div>
              <Button
                type="submit"
                variant="primary"
                className="min-h-[44px] sm:min-h-10"
                data-testid="business-directory-search-submit"
              >
                <BusinessIcon name="search" aria-hidden="true" />
                <span>{copy.searchSubmit}</span>
              </Button>
            </form>
          </search>

          {/* Role filter pills */}
          <div
            className="flex flex-nowrap items-center gap-[8px] overflow-x-auto pb-[4px] snap-x snap-proximity [scrollbar-width:thin] sm:flex-wrap sm:overflow-visible sm:pb-[0px]"
            role="group"
            aria-label={copy.eyebrow}
            data-testid="business-directory-role-filters"
          >
            {ROLE_FILTER_GROUPS.map((group) => {
              const active = initialUrlState.role === group.key;
              return (
                <Button
                  key={group.key}
                  type="button"
                  size="sm"
                  variant={active ? 'primary' : 'outline'}
                  aria-pressed={active}
                  className="min-h-[44px] shrink-0 snap-start sm:min-h-9"
                  data-testid={`business-role-filter-${group.key}`}
                >
                  {copy.filterLabels[group.key]}
                </Button>
              );
            })}
          </div>
        </CardContent>
      </Card>

      {/* Prominent Business Owner CTA Banner */}
      <Card
        tone="elevated"
        className="border-[1px] border-solid border-border-strong"
        data-testid="business-owner-cta-card"
      >
        <CardContent className="flex flex-col items-start justify-between gap-[16px] p-[18px] sm:flex-row sm:items-center sm:p-[22px]">
          <div className="flex flex-col gap-[4px]">
            <div className="flex items-center gap-[8px] text-[15px] font-bold text-fg-primary">
              <BusinessIcon
                name="building"
                aria-hidden="true"
                className="text-ink-primary"
              />
              <span>{copy.ownerCtaTitle}</span>
            </div>
            <p className="m-[0px] max-w-[70ch] text-[13px] leading-[1.55] text-fg-secondary">
              {copy.ownerCtaDescription}
            </p>
          </div>
          <a
            data-slot="button"
            href="/business"
            className={cn(
              buttonVariants({ variant: 'outline-primary' }),
              'shrink-0'
            )}
          >
            <span>{copy.ownerCtaButton}</span>
            <BusinessIcon name="arrowRight" aria-hidden="true" />
          </a>
        </CardContent>
      </Card>

      {/* Results header */}
      <div className="flex flex-wrap items-center justify-between gap-[10px]">
        <p
          className="m-[0px] text-[13px] font-medium text-fg-secondary"
          role="status"
          aria-live="polite"
        >
          {copy.resultsSummary(businesses.length, safeTotal)}
        </p>
      </div>

      {/* Business Directory Grid or Empty State */}
      {businesses.length === 0 ? (
        <Card
          className="border-[1px] border-solid border-border-subtle"
          data-testid="business-directory-empty"
        >
          <CardContent className="flex flex-col items-center gap-[12px] px-[20px] py-[40px] text-center">
            <BusinessIcon
              name="globe"
              aria-hidden="true"
              size={32}
              className="text-fg-muted"
            />
            <h2 className="m-[0px] text-[1.125rem] font-bold text-fg-primary">
              {copy.emptyTitle}
            </h2>
            <p className="m-[0px] max-w-[54ch] text-[14px] leading-[1.6] text-fg-secondary">
              {copy.emptyDescription}
            </p>
            <a
              data-slot="button"
              href="/business"
              className={cn(buttonVariants({ variant: 'primary' }), 'mt-[4px]')}
            >
              <span>{copy.emptyCta}</span>
              <BusinessIcon name="arrowRight" aria-hidden="true" />
            </a>
          </CardContent>
        </Card>
      ) : (
        <div
          className="grid grid-cols-1 gap-[16px] md:grid-cols-2 lg:grid-cols-3"
          data-testid="business-directory-grid"
        >
          {businesses.map((biz, index) => {
            const logoLoading = index < 2 ? 'eager' : 'lazy';
            const cardContainmentClass =
              index >= 6
                ? '[@media_screen]:[content-visibility:auto] [@media_screen]:[contain-intrinsic-block-size:auto_260px]'
                : '[@media_screen]:[contain:layout_style]';
            const profileHref = `/businesses/${encodeURIComponent(biz.slug)}`;
            const roles: readonly BusinessType[] = Array.isArray(
              biz.business_roles
            )
              ? biz.business_roles
              : [];
            return (
              <Card
                key={`${biz.id}-${index}`}
                className={`flex flex-col border-[1px] border-solid border-border-subtle transition-colors hover:border-border-strong motion-reduce:transition-none ${cardContainmentClass}`}
                data-testid={`business-card-${biz.slug}`}
              >
                <CardContent className="flex flex-1 flex-col justify-between gap-[14px] p-[18px]">
                  <div className="flex flex-col gap-[10px]">
                    {/* Website Domain Anchor (Trustpilot identity factor) */}
                    <div className="flex flex-wrap items-center justify-between gap-[8px]">
                      <span className="inline-flex min-w-0 items-center gap-[6px] rounded-[8px] border-[1px] border-solid border-border-subtle bg-elevated px-[10px] py-[5px] text-[13px] font-semibold text-fg-primary">
                        <BusinessIcon
                          name="globe"
                          aria-hidden="true"
                          className="shrink-0 text-ink-primary"
                        />
                        <span className="truncate">
                          {biz.primary_domain ?? biz.slug}
                        </span>
                      </span>
                      <Badge variant="success">
                        <BusinessIcon
                          name="checkCircleFill"
                          aria-hidden="true"
                        />
                        <span>
                          {biz.domain_verified_at
                            ? copy.domainVerifiedBadge
                            : copy.verifiedBadge}
                        </span>
                      </Badge>
                    </div>

                    {/* Business Name */}
                    <div className="flex items-start gap-[12px]">
                      <BusinessFacadeLogo
                        name={biz.name}
                        logoUrl={biz.logo_url}
                        loading={logoLoading}
                        {...(index === 0
                          ? { fetchPriority: 'high' as const }
                          : {})}
                      />
                      <div className="min-w-0 flex-1">
                        <h2 className="m-[0px] text-[1.0625rem] leading-[1.3] font-bold text-fg-primary">
                          <a
                            href={profileHref}
                            className="rounded-[4px] text-fg-primary no-underline hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                          >
                            {biz.name}
                          </a>
                        </h2>
                        <p className="mt-[2px] mb-[0px] text-[12px] font-medium text-fg-secondary">
                          {resolveBusinessTypeLabel(
                            labels.businessTypes,
                            biz.primary_type
                          )}
                        </p>
                      </div>
                    </div>

                    {/* Hybrid multi-role badges */}
                    <div className="flex flex-wrap items-center gap-[6px]">
                      {roles.map((role) => (
                        <Badge key={role} variant="secondary">
                          {resolveBusinessTypeLabel(labels.businessTypes, role)}
                        </Badge>
                      ))}
                    </div>

                    {biz.description && (
                      <p className="m-[0px] line-clamp-3 text-[13px] leading-[1.55] text-fg-secondary">
                        {biz.description}
                      </p>
                    )}
                  </div>

                  {/* Footer metrics & profile link */}
                  <div className="flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[12px]">
                    <span className="inline-flex items-center gap-[6px] text-[12px] font-semibold text-fg-secondary">
                      <BusinessIcon name="layers" aria-hidden="true" />
                      <span>
                        {copy.relatedListingsCount(biz.approved_listing_count)}
                      </span>
                    </span>
                    <a
                      href={profileHref}
                      aria-label={copy.viewProfileCtaAria(biz.name)}
                      className="inline-flex min-h-[44px] items-center gap-[5px] rounded-[4px] text-[13px] font-semibold text-ink-primary no-underline hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-[24px]"
                    >
                      <span>{copy.viewProfileCta}</span>
                      <BusinessIcon name="arrowRight" aria-hidden="true" />
                    </a>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </section>
  );
}
