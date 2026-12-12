'use client';

import { useCallback, useId, useRef, useState } from 'react';
import {
  BsArrowRight,
  BsBuilding,
  BsCheckCircleFill,
  BsGlobe,
  BsLayers,
  BsPatchCheck,
  BsSearch,
  BsX,
} from 'react-icons/bs';
import { Link } from '@/lib/navigation';
import type {
  BusinessType,
  PublicBusinessProfile,
} from '@/lib/business-directory';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  BUSINESS_LABELS_BY_LOCALE,
  normalizeBusinessUiLocale,
  type BusinessUiLocale,
} from './business-labels';

export interface BusinessDirectoryViewProps {
  readonly locale: string;
  readonly initialBusinesses: readonly PublicBusinessProfile[];
  readonly initialTotal: number;
}

export type RoleFilterGroupKey =
  | 'all'
  | 'manufacturer_brand'
  | 'seller_distributor'
  | 'service_provider'
  | 'place_operator'
  | 'developer_contractor';

export interface RoleFilterGroup {
  readonly key: RoleFilterGroupKey;
  readonly matches: readonly BusinessType[];
}

export const ROLE_FILTER_GROUPS: readonly RoleFilterGroup[] = [
  { key: 'all', matches: [] },
  {
    key: 'manufacturer_brand',
    matches: ['manufacturer', 'brand'],
  },
  {
    key: 'seller_distributor',
    matches: ['seller', 'distributor'],
  },
  {
    key: 'service_provider',
    matches: ['service_provider'],
  },
  {
    key: 'place_operator',
    matches: ['place_operator'],
  },
  {
    key: 'developer_contractor',
    matches: ['developer_contractor'],
  },
];

export function buildBusinessDirectoryApiUrl(
  query: string,
  group: RoleFilterGroupKey,
  limit = 36
): string {
  const params = new URLSearchParams();
  const trimmed = query.trim();
  if (trimmed) params.set('q', trimmed);
  const groupDef = ROLE_FILTER_GROUPS.find((g) => g.key === group);
  if (groupDef) {
    for (const role of groupDef.matches) {
      params.append('role', role);
    }
  }
  params.set('limit', String(limit));
  return `/api/v1/rate/businesses?${params.toString()}`;
}

export type BusinessDirectoryFetchResult =
  | {
      readonly ok: true;
      readonly businesses: readonly PublicBusinessProfile[];
      readonly total: number;
    }
  | { readonly ok: false };

export async function requestBusinessDirectory(
  query: string,
  group: RoleFilterGroupKey,
  limit = 36
): Promise<BusinessDirectoryFetchResult> {
  const url = buildBusinessDirectoryApiUrl(query, group, limit);
  const response = await fetch(url, {
    method: 'GET',
    cache: 'no-store',
    redirect: 'error',
  });
  if (!response.ok) {
    return { ok: false };
  }
  const json = (await response.json()) as {
    ok?: boolean;
    data?: {
      businesses?: PublicBusinessProfile[];
      total?: number;
    };
  };
  if (!json.ok || !json.data) {
    return { ok: false };
  }
  const rows = Array.isArray(json.data.businesses) ? json.data.businesses : [];
  return {
    ok: true,
    businesses: rows,
    total: typeof json.data.total === 'number' ? json.data.total : rows.length,
  };
}

interface DirectoryCopy {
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
  readonly loadingLabel: string;
  readonly errorLabel: string;
  readonly emptyTitle: string;
  readonly emptyDescription: string;
  readonly emptyCta: string;
  readonly filterLabels: Record<RoleFilterGroupKey, string>;
}

const COPY_BY_LOCALE: Record<BusinessUiLocale, DirectoryCopy> = {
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
    loadingLabel: 'Đang tải danh bạ doanh nghiệp...',
    errorLabel:
      'Không thể tải danh sách doanh nghiệp lúc này. Vui lòng thử lại.',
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
    loadingLabel: 'Loading verified businesses...',
    errorLabel: 'Could not load businesses right now. Please try again.',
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
    loadingLabel: 'Načítání ověřených firem...',
    errorLabel: 'Adresář firem se nepodařilo načíst. Zkuste to prosím znovu.',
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

export default function BusinessDirectoryView({
  locale,
  initialBusinesses,
  initialTotal,
}: BusinessDirectoryViewProps) {
  const lang = normalizeBusinessUiLocale(locale);
  const copy = COPY_BY_LOCALE[lang];
  const labels = BUSINESS_LABELS_BY_LOCALE[lang];
  const searchInputId = useId();

  const [query, setQuery] = useState('');
  const [activeGroup, setActiveGroup] = useState<RoleFilterGroupKey>('all');
  const [businesses, setBusinesses] =
    useState<readonly PublicBusinessProfile[]>(initialBusinesses);
  const [total, setTotal] = useState(initialTotal);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const fetchBusinesses = useCallback(
    async (nextQuery: string, nextGroup: RoleFilterGroupKey) => {
      const requestSeq = ++requestSeqRef.current;
      setLoading(true);
      setErrorMessage(null);
      try {
        const result = await requestBusinessDirectory(nextQuery, nextGroup);
        if (requestSeq !== requestSeqRef.current) return;
        if (!result.ok) {
          setErrorMessage(copy.errorLabel);
          return;
        }
        setBusinesses(result.businesses);
        setTotal(result.total);
      } catch {
        if (requestSeq !== requestSeqRef.current) return;
        setErrorMessage(copy.errorLabel);
      } finally {
        if (requestSeq === requestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [copy.errorLabel]
  );

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void fetchBusinesses(query, activeGroup);
  };

  const handleSelectGroup = (nextGroup: RoleFilterGroupKey) => {
    setActiveGroup(nextGroup);
    void fetchBusinesses(query, nextGroup);
  };

  const handleClearQuery = () => {
    setQuery('');
    void fetchBusinesses('', activeGroup);
  };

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
                <BsPatchCheck aria-hidden="true" />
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
              onSubmit={handleSubmit}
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
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder={copy.searchPlaceholder}
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    enterKeyHint="search"
                    className="pr-[40px]"
                    data-testid="business-directory-search-input"
                  />
                  {query.trim().length > 0 && (
                    <button
                      type="button"
                      onClick={handleClearQuery}
                      aria-label={copy.clearSearchAria}
                      className="absolute right-[8px] inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[6px] bg-[transparent] text-fg-secondary hover:bg-elevated hover:text-fg-primary"
                    >
                      <BsX aria-hidden="true" size={18} />
                    </button>
                  )}
                </div>
              </div>
              <Button
                type="submit"
                variant="primary"
                disabled={loading}
                data-testid="business-directory-search-submit"
              >
                <BsSearch aria-hidden="true" />
                <span>{copy.searchSubmit}</span>
              </Button>
            </form>
          </search>

          {/* Role filter pills */}
          <div
            className="flex flex-wrap items-center gap-[8px]"
            role="group"
            aria-label={copy.eyebrow}
            data-testid="business-directory-role-filters"
          >
            {ROLE_FILTER_GROUPS.map((group) => {
              const active = activeGroup === group.key;
              return (
                <Button
                  key={group.key}
                  type="button"
                  size="sm"
                  variant={active ? 'primary' : 'outline'}
                  aria-pressed={active}
                  onClick={() => handleSelectGroup(group.key)}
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
              <BsBuilding aria-hidden="true" className="text-ink-primary" />
              <span>{copy.ownerCtaTitle}</span>
            </div>
            <p className="m-[0px] max-w-[70ch] text-[13px] leading-[1.55] text-fg-secondary">
              {copy.ownerCtaDescription}
            </p>
          </div>
          <Button asChild variant="outline-primary" className="shrink-0">
            <Link href="/business">
              <span>{copy.ownerCtaButton}</span>
              <BsArrowRight aria-hidden="true" />
            </Link>
          </Button>
        </CardContent>
      </Card>

      {/* Results header */}
      <div className="flex flex-wrap items-center justify-between gap-[10px]">
        <p
          className="m-[0px] text-[13px] font-medium text-fg-secondary"
          role="status"
          aria-live="polite"
        >
          {loading
            ? copy.loadingLabel
            : copy.resultsSummary(businesses.length, total)}
        </p>
      </div>

      {errorMessage && (
        <Card tone="danger" role="alert">
          <CardContent className="p-[14px] text-[13px] font-medium text-status-bad-fg">
            {errorMessage}
          </CardContent>
        </Card>
      )}

      {/* Business Directory Grid or Empty State */}
      {businesses.length === 0 ? (
        <Card
          className="border-[1px] border-solid border-border-subtle"
          data-testid="business-directory-empty"
        >
          <CardContent className="flex flex-col items-center gap-[12px] px-[20px] py-[40px] text-center">
            <BsGlobe aria-hidden="true" size={32} className="text-fg-muted" />
            <h2 className="m-[0px] text-[1.125rem] font-bold text-fg-primary">
              {copy.emptyTitle}
            </h2>
            <p className="m-[0px] max-w-[54ch] text-[14px] leading-[1.6] text-fg-secondary">
              {copy.emptyDescription}
            </p>
            <Button asChild variant="primary" className="mt-[4px]">
              <Link href="/business">
                <span>{copy.emptyCta}</span>
                <BsArrowRight aria-hidden="true" />
              </Link>
            </Button>
          </CardContent>
        </Card>
      ) : (
        <div
          className="grid grid-cols-1 gap-[16px] md:grid-cols-2 lg:grid-cols-3"
          data-testid="business-directory-grid"
        >
          {businesses.map((biz) => (
            <Card
              key={biz.id}
              className="flex flex-col border-[1px] border-solid border-border-subtle transition-colors hover:border-border-strong"
              data-testid={`business-card-${biz.slug}`}
            >
              <CardContent className="flex flex-1 flex-col justify-between gap-[14px] p-[18px]">
                <div className="flex flex-col gap-[10px]">
                  {/* Website Domain Anchor (Trustpilot identity factor) */}
                  <div className="flex flex-wrap items-center justify-between gap-[8px]">
                    <span className="inline-flex min-w-0 items-center gap-[6px] rounded-[8px] border-[1px] border-solid border-border-subtle bg-elevated px-[10px] py-[5px] text-[13px] font-semibold text-fg-primary">
                      <BsGlobe
                        aria-hidden="true"
                        className="shrink-0 text-ink-primary"
                      />
                      <span className="truncate">
                        {biz.primary_domain ?? biz.slug}
                      </span>
                    </span>
                    <Badge variant="success">
                      <BsCheckCircleFill aria-hidden="true" />
                      <span>
                        {biz.domain_verified_at
                          ? copy.domainVerifiedBadge
                          : copy.verifiedBadge}
                      </span>
                    </Badge>
                  </div>

                  {/* Business Name */}
                  <div className="flex items-start gap-[12px]">
                    {biz.logo_url && (
                      <div className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-[8px] border-[1px] border-solid border-border-subtle bg-surface p-[4px]">
                        <img
                          src={biz.logo_url}
                          alt={biz.name}
                          data-rate-image=""
                          className="max-h-full max-w-full object-contain"
                        />
                      </div>
                    )}
                    <div className="min-w-0 flex-1">
                      <h2 className="m-[0px] text-[1.0625rem] leading-[1.3] font-bold text-fg-primary">
                        <Link
                          href={`/businesses/${encodeURIComponent(biz.slug)}`}
                          className="text-fg-primary no-underline hover:underline"
                        >
                          {biz.name}
                        </Link>
                      </h2>
                      <p className="mt-[2px] mb-[0px] text-[12px] font-medium text-fg-secondary">
                        {labels.businessTypes[biz.primary_type]}
                      </p>
                    </div>
                  </div>

                  {/* Hybrid multi-role badges */}
                  <div className="flex flex-wrap items-center gap-[6px]">
                    {biz.business_roles.map((role) => (
                      <Badge key={role} variant="secondary">
                        {labels.businessTypes[role]}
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
                    <BsLayers aria-hidden="true" />
                    <span>
                      {copy.relatedListingsCount(biz.approved_listing_count)}
                    </span>
                  </span>
                  <Link
                    href={`/businesses/${encodeURIComponent(biz.slug)}`}
                    aria-label={copy.viewProfileCtaAria(biz.name)}
                    className="inline-flex items-center gap-[5px] text-[13px] font-semibold text-ink-primary no-underline hover:underline"
                  >
                    <span>{copy.viewProfileCta}</span>
                    <BsArrowRight aria-hidden="true" />
                  </Link>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </section>
  );
}
