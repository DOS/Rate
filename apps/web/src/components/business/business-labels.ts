import type {
  BusinessListingStatus,
  BusinessMemberRole,
  BusinessType,
  BusinessVerificationStatus,
  ListingKind,
  ListingRelationshipRole,
} from '@/lib/business-directory';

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
