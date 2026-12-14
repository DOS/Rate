import type {
  BusinessListingStatus,
  BusinessMemberRole,
  BusinessType,
  BusinessVerificationStatus,
  ListingKind,
  ListingRelationshipRole,
} from '@/lib/business-directory';
import type { CanonicalCategorySlug } from '@/lib/rate-domain-core';

export type BusinessUiLocale = 'vi' | 'en' | 'cs';

export function normalizeBusinessUiLocale(locale: string): BusinessUiLocale {
  if (locale === 'en' || locale === 'cs') return locale;
  return 'vi';
}

export interface BusinessSharedLabels {
  readonly businessTypes: Record<BusinessType, string>;
  readonly listingKinds: Record<ListingKind, string>;
  readonly relationshipRoles: Record<ListingRelationshipRole, string>;
  readonly verificationStatuses: Record<BusinessVerificationStatus, string>;
  readonly listingStatuses: Record<BusinessListingStatus, string>;
  readonly memberRoles: Record<BusinessMemberRole, string>;
}

export const BUSINESS_LABELS_BY_LOCALE: Record<
  BusinessUiLocale,
  BusinessSharedLabels
> = {
  vi: {
    businessTypes: {
      manufacturer: 'Nhà sản xuất',
      brand: 'Thương hiệu',
      seller: 'Nhà bán lẻ',
      distributor: 'Nhà phân phối',
      service_provider: 'Nhà cung cấp dịch vụ',
      place_operator: 'Đơn vị vận hành địa điểm',
      developer_contractor: 'Chủ đầu tư & Nhà thầu',
      other: 'Doanh nghiệp khác',
    },
    listingKinds: {
      product: 'Sản phẩm',
      service: 'Dịch vụ',
      place: 'Địa điểm',
      organization: 'Tổ chức',
      digital: 'Sản phẩm số',
    },
    relationshipRoles: {
      owner: 'Chủ sở hữu',
      manufacturer: 'Hãng sản xuất',
      brand_owner: 'Thương hiệu gốc',
      authorized_seller: 'Đại lý ủy quyền',
      seller: 'Nhà bán lẻ',
      distributor: 'Nhà phân phối',
      operator: 'Đơn vị vận hành',
      service_provider: 'Nhà cung cấp dịch vụ',
      developer: 'Chủ đầu tư',
      contractor: 'Nhà thầu',
    },
    verificationStatuses: {
      unverified: 'Chưa xác minh',
      pending: 'Đang chờ duyệt',
      verified: 'Đã xác minh',
      suspended: 'Tạm đình chỉ',
      revoked: 'Đã thu hồi',
    },
    listingStatuses: {
      draft: 'Bản nháp',
      pending_review: 'Chờ duyệt',
      approved: 'Đã duyệt',
      rejected: 'Bị từ chối',
      archived: 'Đã lưu trữ',
    },
    memberRoles: {
      owner: 'Chủ sở hữu',
      admin: 'Quản trị viên',
      manager: 'Quản lý',
      responder: 'Phản hồi khách hàng',
    },
  },
  en: {
    businessTypes: {
      manufacturer: 'Manufacturer',
      brand: 'Brand',
      seller: 'Retail Seller',
      distributor: 'Distributor',
      service_provider: 'Service Provider',
      place_operator: 'Place Operator',
      developer_contractor: 'Developer & Contractor',
      other: 'Other Business',
    },
    listingKinds: {
      product: 'Product',
      service: 'Service',
      place: 'Place',
      organization: 'Organization',
      digital: 'Digital',
    },
    relationshipRoles: {
      owner: 'Owner',
      manufacturer: 'Manufacturer',
      brand_owner: 'Brand Owner',
      authorized_seller: 'Authorized Seller',
      seller: 'Seller',
      distributor: 'Distributor',
      operator: 'Operator',
      service_provider: 'Service Provider',
      developer: 'Developer',
      contractor: 'Contractor',
    },
    verificationStatuses: {
      unverified: 'Unverified',
      pending: 'Pending Review',
      verified: 'Verified',
      suspended: 'Suspended',
      revoked: 'Revoked',
    },
    listingStatuses: {
      draft: 'Draft',
      pending_review: 'Pending Review',
      approved: 'Approved',
      rejected: 'Rejected',
      archived: 'Archived',
    },
    memberRoles: {
      owner: 'Owner',
      admin: 'Admin',
      manager: 'Manager',
      responder: 'Responder',
    },
  },
  cs: {
    businessTypes: {
      manufacturer: 'Výrobce',
      brand: 'Značka',
      seller: 'Prodejce',
      distributor: 'Distributor',
      service_provider: 'Poskytovatel služeb',
      place_operator: 'Provozovatel místa',
      developer_contractor: 'Developer a dodavatel',
      other: 'Jiná firma',
    },
    listingKinds: {
      product: 'Produkt',
      service: 'Služba',
      place: 'Místo',
      organization: 'Organizace',
      digital: 'Digitální produkt',
    },
    relationshipRoles: {
      owner: 'Majitel',
      manufacturer: 'Výrobce',
      brand_owner: 'Vlastník značky',
      authorized_seller: 'Autorizovaný prodejce',
      seller: 'Prodejce',
      distributor: 'Distributor',
      operator: 'Provozovatel',
      service_provider: 'Poskytovatel služeb',
      developer: 'Developer',
      contractor: 'Dodavatel',
    },
    verificationStatuses: {
      unverified: 'Neověřeno',
      pending: 'Čeká na schválení',
      verified: 'Ověřeno',
      suspended: 'Pozastaveno',
      revoked: 'Zrušeno',
    },
    listingStatuses: {
      draft: 'Koncept',
      pending_review: 'Čeká na kontrolu',
      approved: 'Schváleno',
      rejected: 'Zamítnuto',
      archived: 'Archivováno',
    },
    memberRoles: {
      owner: 'Majitel',
      admin: 'Správce',
      manager: 'Manažer',
      responder: 'Odpovídající',
    },
  },
};

export function verificationStatusBadgeVariant(
  status: BusinessVerificationStatus
): 'success' | 'warning' | 'danger' | 'secondary' {
  switch (status) {
    case 'verified':
      return 'success';
    case 'pending':
      return 'warning';
    case 'suspended':
    case 'revoked':
      return 'danger';
    default:
      return 'secondary';
  }
}

export function listingStatusBadgeVariant(
  status: BusinessListingStatus
): 'success' | 'warning' | 'danger' | 'secondary' | 'outline' {
  switch (status) {
    case 'approved':
      return 'success';
    case 'pending_review':
      return 'warning';
    case 'rejected':
      return 'danger';
    case 'archived':
      return 'outline';
    default:
      return 'secondary';
  }
}

export const BUSINESS_CATEGORY_LABELS_BY_LOCALE: Readonly<
  Record<BusinessUiLocale, Readonly<Record<CanonicalCategorySlug, string>>>
> = Object.freeze({
  vi: Object.freeze({
    smartphones: 'Điện thoại',
    tablets: 'Máy tính bảng',
    laptops: 'Laptop',
    smartwatches: 'Đồng hồ',
    earbuds: 'Tai nghe',
    tvs: 'TV',
    'air-conditioners': 'Điều hòa',
    refrigerators: 'Tủ lạnh',
    'washing-machines': 'Máy giặt',
    'air-purifiers': 'Lọc không khí',
    'bank-savings': 'Tiết kiệm',
    'internet-telecom': 'Internet',
    supplements: 'TPCN',
    cosmetics: 'Mỹ phẩm',
    'mother-baby': 'Mẹ & bé',
    restaurants: 'Nhà hàng',
    cafes: 'Cà phê',
    hotels: 'Khách sạn',
    homestays: 'Homestay',
    'dental-clinics': 'Nha khoa',
    'gyms-fitness': 'Phòng gym',
    'spas-aesthetics': 'Spa & thẩm mỹ',
    'english-centers': 'Tiếng Anh',
    'credit-cards': 'Thẻ tín dụng',
    monitors: 'Màn hình',
    cameras: 'Máy ảnh',
    'vps-hosting': 'VPS & hosting',
    'real-estate-projects': 'Dự án bất động sản',
    'real-estate-developers': 'Chủ đầu tư',
    'real-estate-contractors': 'Nhà thầu xây dựng',
    'property-management': 'Quản lý vận hành',
    chains: 'Chuỗi thương hiệu',
    banks: 'Ngân hàng',
    'bank-branches': 'Chi nhánh NH',
    'hosting-providers': 'Hosting & cloud',
    'telecom-providers': 'Nhà mạng & viễn thông',
    'hospitals-clinics': 'Bệnh viện & phòng khám',
    schools: 'Trường học',
  }),
  en: Object.freeze({
    smartphones: 'Smartphones',
    tablets: 'Tablets',
    laptops: 'Laptops',
    smartwatches: 'Watches',
    earbuds: 'Earbuds',
    tvs: 'TVs',
    'air-conditioners': 'Air conditioners',
    refrigerators: 'Refrigerators',
    'washing-machines': 'Washing machines',
    'air-purifiers': 'Air purifiers',
    'bank-savings': 'Bank savings',
    'internet-telecom': 'Internet & telecom',
    supplements: 'Supplements',
    cosmetics: 'Cosmetics',
    'mother-baby': 'Mother & baby',
    restaurants: 'Restaurants',
    cafes: 'Cafes',
    hotels: 'Hotels',
    homestays: 'Homestays',
    'dental-clinics': 'Dental clinics',
    'gyms-fitness': 'Gyms & fitness',
    'spas-aesthetics': 'Spas & aesthetics',
    'english-centers': 'English centers',
    'credit-cards': 'Credit cards',
    monitors: 'Monitors',
    cameras: 'Cameras',
    'vps-hosting': 'VPS & hosting',
    'real-estate-projects': 'Real estate projects',
    'real-estate-developers': 'Developers',
    'real-estate-contractors': 'Contractors',
    'property-management': 'Property management',
    chains: 'Chains',
    banks: 'Banks',
    'bank-branches': 'Bank branches',
    'hosting-providers': 'Hosting providers',
    'telecom-providers': 'Telecom providers',
    'hospitals-clinics': 'Hospitals & clinics',
    schools: 'Schools',
  }),
  cs: Object.freeze({
    smartphones: 'Telefony',
    tablets: 'Tablety',
    laptops: 'Notebooky',
    smartwatches: 'Hodinky',
    earbuds: 'Sluchátka',
    tvs: 'Televize',
    'air-conditioners': 'Klimatizace',
    refrigerators: 'Ledničky',
    'washing-machines': 'Pračky',
    'air-purifiers': 'Čističky vzduchu',
    'bank-savings': 'Spoření v bankách',
    'internet-telecom': 'Internet a telekom',
    supplements: 'Doplňky',
    cosmetics: 'Kosmetika',
    'mother-baby': 'Matka a dítě',
    restaurants: 'Restaurace',
    cafes: 'Kavárny',
    hotels: 'Hotely',
    homestays: 'Homestaye',
    'dental-clinics': 'Zubní kliniky',
    'gyms-fitness': 'Posilovny a fitness',
    'spas-aesthetics': 'Spa a estetika',
    'english-centers': 'Jazykové školy',
    'credit-cards': 'Kreditní karty',
    monitors: 'Monitory',
    cameras: 'Fotoaparáty',
    'vps-hosting': 'VPS a hosting',
    'real-estate-projects': 'Realitní projekty',
    'real-estate-developers': 'Developeři',
    'real-estate-contractors': 'Stavební firmy',
    'property-management': 'Správa nemovitostí',
    chains: 'Řetězce',
    banks: 'Banky',
    'bank-branches': 'Pobočky bank',
    'hosting-providers': 'Hosting a cloud',
    'telecom-providers': 'Operátoři',
    'hospitals-clinics': 'Nemocnice a kliniky',
    schools: 'Školy',
  }),
});

export const BUSINESS_CANONICAL_CATEGORY_SLUGS: readonly CanonicalCategorySlug[] =
  Object.freeze(
    Object.keys(
      BUSINESS_CATEGORY_LABELS_BY_LOCALE.en
    ) as CanonicalCategorySlug[]
  );

const UNSAFE_CATEGORY_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const CATEGORY_CONTROL_CHAR_RE = /\p{Cc}+/gu;
const CATEGORY_BIDI_AND_FORMAT_RE =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]+/g;
const CATEGORY_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const CATEGORY_LEADING_SLASHES_RE = /^\/+/;
const MAX_RAW_CATEGORY_SLUG_LEN = 256;

const CANONICAL_CATEGORY_ALIAS_MAP: ReadonlyMap<string, CanonicalCategorySlug> =
  new Map<string, CanonicalCategorySlug>([
    ...BUSINESS_CANONICAL_CATEGORY_SLUGS.map(
      (slug): readonly [string, CanonicalCategorySlug] => [slug, slug]
    ),
    ['smartphone', 'smartphones'],
    ['phone', 'smartphones'],
    ['phones', 'smartphones'],
    ['tablet', 'tablets'],
    ['laptop', 'laptops'],
    ['smartwatch', 'smartwatches'],
    ['watch', 'smartwatches'],
    ['watches', 'smartwatches'],
    ['earbud', 'earbuds'],
    ['tv', 'tvs'],
    ['air-conditioner', 'air-conditioners'],
    ['refrigerator', 'refrigerators'],
    ['washing-machine', 'washing-machines'],
    ['air-purifier', 'air-purifiers'],
    ['bank-saving', 'bank-savings'],
    ['savings', 'bank-savings'],
    ['supplement', 'supplements'],
    ['cosmetic', 'cosmetics'],
    ['restaurant', 'restaurants'],
    ['cafe', 'cafes'],
    ['hotel', 'hotels'],
    ['homestay', 'homestays'],
    ['dental-clinic', 'dental-clinics'],
    ['gym-fitness', 'gyms-fitness'],
    ['gym', 'gyms-fitness'],
    ['spa-aesthetic', 'spas-aesthetics'],
    ['spa', 'spas-aesthetics'],
    ['english-center', 'english-centers'],
    ['credit-card', 'credit-cards'],
    ['monitor', 'monitors'],
    ['camera', 'cameras'],
    ['real-estate-project', 'real-estate-projects'],
    ['real-estate-developer', 'real-estate-developers'],
    ['real-estate-contractor', 'real-estate-contractors'],
    ['chain', 'chains'],
    ['bank', 'banks'],
    ['bank-branch', 'bank-branches'],
    ['hosting-provider', 'hosting-providers'],
    ['telecom-provider', 'telecom-providers'],
    ['hospital-clinic', 'hospitals-clinics'],
    ['school', 'schools'],
  ]);

const CATEGORY_LABEL_MAPS: Readonly<
  Record<BusinessUiLocale, ReadonlyMap<CanonicalCategorySlug, string>>
> = Object.freeze({
  vi: new Map(
    Object.entries(BUSINESS_CATEGORY_LABELS_BY_LOCALE.vi) as Array<
      [CanonicalCategorySlug, string]
    >
  ),
  en: new Map(
    Object.entries(BUSINESS_CATEGORY_LABELS_BY_LOCALE.en) as Array<
      [CanonicalCategorySlug, string]
    >
  ),
  cs: new Map(
    Object.entries(BUSINESS_CATEGORY_LABELS_BY_LOCALE.cs) as Array<
      [CanonicalCategorySlug, string]
    >
  ),
});

/**
 * Normalizes a raw category slug or path (e.g. `'/air-conditioners/daikin'`,
 * `'dental_clinics'`, `'BANK-SAVINGS'`) into a canonical Rate.vn category slug,
 * or returns `null` when unrecognized.
 */
export function normalizeBusinessCategorySlug(
  raw: unknown
): CanonicalCategorySlug | null {
  if (typeof raw !== 'string') return null;
  if (raw.length === 0 || raw.length > MAX_RAW_CATEGORY_SLUG_LEN) return null;
  const cleaned = raw
    .replace(CATEGORY_LONE_SURROGATE_RE, '')
    .replace(CATEGORY_BIDI_AND_FORMAT_RE, '')
    .replace(CATEGORY_CONTROL_CHAR_RE, '')
    .trim();
  if (!cleaned) return null;
  const withoutLeadingSlash = cleaned.replace(CATEGORY_LEADING_SLASHES_RE, '');
  const firstSegment = (withoutLeadingSlash.split(/[/?#]/)[0] ?? '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-');
  if (!firstSegment || UNSAFE_CATEGORY_KEYS.has(firstSegment)) return null;
  return CANONICAL_CATEGORY_ALIAS_MAP.get(firstSegment) ?? null;
}

/**
 * Resolves a localized category badge label in `vi`, `en`, or `cs`.
 * Returns `null` for unknown/unmapped slugs so raw English slugs never leak
 * verbatim to Vietnamese or Czech users.
 */
export function getLocalizedBusinessCategoryLabel(
  categorySlug: unknown,
  locale: string
): string | null {
  const canonical = normalizeBusinessCategorySlug(categorySlug);
  if (!canonical) return null;
  const lang = normalizeBusinessUiLocale(locale);
  return CATEGORY_LABEL_MAPS[lang].get(canonical) ?? null;
}

export type BusinessListingsSortKey =
  'newest' | 'rating' | 'reviews' | 'price_asc' | 'price_desc' | 'name';

export interface BusinessListingsExplorerCopy {
  readonly relatedItemsHeading: string;
  readonly relatedItemsCount: (n: number) => string;
  readonly emptyListings: string;
  readonly searchLabel: string;
  readonly searchPlaceholder: string;
  readonly searchSubmit: string;
  readonly clearSearchAria: string;
  readonly roleFilterLabel: string;
  readonly kindFilterLabel: string;
  readonly sortLabel: string;
  readonly allOption: string;
  readonly sortOptions: Readonly<Record<BusinessListingsSortKey, string>>;
  readonly resultsSummary: (shown: number, total: number) => string;
  readonly resetFilters: string;
  readonly noMatchesTitle: string;
  readonly noMatchesDescription: string;
}

export const BUSINESS_EXPLORER_COPY_BY_LOCALE: Readonly<
  Record<BusinessUiLocale, BusinessListingsExplorerCopy>
> = Object.freeze({
  vi: Object.freeze({
    relatedItemsHeading: 'Sản phẩm, dịch vụ & địa điểm liên kết',
    relatedItemsCount: (n: number) => `${n} mục đã duyệt`,
    emptyListings:
      'Doanh nghiệp này chưa có sản phẩm, dịch vụ hoặc địa điểm liên kết công khai.',
    searchLabel: 'Tìm trong danh sách mục liên kết',
    searchPlaceholder: 'Tìm theo tên sản phẩm, dịch vụ, danh mục, địa chỉ...',
    searchSubmit: 'Tìm',
    clearSearchAria: 'Xóa từ khóa tìm kiếm',
    roleFilterLabel: 'Lọc theo vai trò doanh nghiệp',
    kindFilterLabel: 'Lọc theo loại & danh mục',
    sortLabel: 'Sắp xếp danh sách',
    allOption: 'Tất cả',
    sortOptions: Object.freeze({
      newest: 'Mới nhất',
      rating: 'Đánh giá cao',
      reviews: 'Nhiều đánh giá',
      price_asc: 'Giá / lãi suất thấp đến cao',
      price_desc: 'Giá / lãi suất cao đến thấp',
      name: 'Tên A-Z',
    }),
    resultsSummary: (shown: number, total: number) =>
      `Đang hiển thị ${shown} trên ${total} mục đã duyệt`,
    resetFilters: 'Đặt lại bộ lọc',
    noMatchesTitle: 'Không có mục nào khớp với bộ lọc hiện tại',
    noMatchesDescription:
      'Thử đổi từ khóa tìm kiếm hoặc đặt lại bộ lọc vai trò và danh mục để xem toàn bộ danh sách.',
  }),
  en: Object.freeze({
    relatedItemsHeading: 'Related Items & Listings',
    relatedItemsCount: (n: number) =>
      n === 1 ? '1 approved listing' : `${n} approved listings`,
    emptyListings:
      'This verified business does not have any public approved listings yet.',
    searchLabel: 'Search related listings',
    searchPlaceholder: 'Search by product, service, category, or location...',
    searchSubmit: 'Search',
    clearSearchAria: 'Clear search query',
    roleFilterLabel: 'Filter by business role',
    kindFilterLabel: 'Filter by type & category',
    sortLabel: 'Sort listings',
    allOption: 'All',
    sortOptions: Object.freeze({
      newest: 'Newest',
      rating: 'Highest rated',
      reviews: 'Most reviewed',
      price_asc: 'Price / rate: Low to High',
      price_desc: 'Price / rate: High to Low',
      name: 'Name A-Z',
    }),
    resultsSummary: (shown: number, total: number) =>
      `Showing ${shown} of ${total} approved listings`,
    resetFilters: 'Reset filters',
    noMatchesTitle: 'No listings match your current filters',
    noMatchesDescription:
      'Try another search keyword or reset the role and category filters to view all approved listings.',
  }),
  cs: Object.freeze({
    relatedItemsHeading: 'Související položky a nabídky',
    relatedItemsCount: (n: number) =>
      n === 1
        ? '1 schválená položka'
        : n >= 2 && n <= 4
          ? `${n} schválené položky`
          : `${n} schválených položek`,
    emptyListings:
      'Tato ověřená firma zatím nemá žádné veřejně schválené položky.',
    searchLabel: 'Hledat v propojených položkách',
    searchPlaceholder: 'Hledat podle názvu, kategorie nebo lokality...',
    searchSubmit: 'Hledat',
    clearSearchAria: 'Vymazat vyhledávání',
    roleFilterLabel: 'Filtrovat podle role firmy',
    kindFilterLabel: 'Filtrovat podle typu a kategorie',
    sortLabel: 'Řazení položek',
    allOption: 'Vše',
    sortOptions: Object.freeze({
      newest: 'Nejnovější',
      rating: 'Nejlépe hodnocené',
      reviews: 'Nejvíce recenzí',
      price_asc: 'Cena / sazba: od nejnižší',
      price_desc: 'Cena / sazba: od nejvyšší',
      name: 'Název A-Z',
    }),
    resultsSummary: (shown: number, total: number) =>
      `Zobrazeno ${shown} z ${total} schválených položek`,
    resetFilters: 'Obnovit filtry',
    noMatchesTitle: 'Aktuálním filtrům neodpovídá žádná položka',
    noMatchesDescription:
      'Zkuste jiné klíčové slovo nebo obnovte filtry rolí a kategorií pro zobrazení všech položek.',
  }),
});
