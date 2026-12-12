'use client';

import { useCallback, useId, useRef, useState } from 'react';
import {
  BsArrowClockwise,
  BsBuilding,
  BsCheckCircle,
  BsExclamationTriangle,
  BsGlobe2,
  BsImage,
  BsLock,
  BsPatchCheck,
  BsShieldLock,
  BsTrash,
  BsX,
  BsXCircle,
} from 'react-icons/bs';
import type {
  AdminBusinessListingRow,
  AdminBusinessRow,
  AdminBusinessTransitionStatus,
  AdminListingTransitionStatus,
  BusinessListingStatus,
  BusinessVerificationStatus,
} from '@/lib/business-directory';
import {
  BUSINESS_LABELS_BY_LOCALE,
  listingStatusBadgeVariant,
  normalizeBusinessUiLocale,
  verificationStatusBadgeVariant,
} from '@/components/business/business-labels';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

const PHOTO_FILTERS = [
  'queue',
  'pending',
  'reported',
  'approved',
  'rejected',
] as const;
type PhotoFilter = (typeof PHOTO_FILTERS)[number];

const CLAIM_STATUS_FILTERS = [
  'pending',
  'verified',
  'rejected',
  'revoked',
] as const;
type ClaimStatusFilter = (typeof CLAIM_STATUS_FILTERS)[number];

const BUSINESS_STATUS_FILTERS: readonly BusinessVerificationStatus[] = [
  'pending',
  'verified',
  'suspended',
  'revoked',
];

const BUSINESS_LISTING_STATUS_FILTERS: readonly BusinessListingStatus[] = [
  'pending_review',
  'approved',
  'rejected',
  'archived',
];

type ActiveTab = 'photos' | 'claims' | 'businesses';
type BusinessSubView = 'businesses' | 'listings';

interface AdminPlacePhoto {
  readonly id: string;
  readonly place_id: string;
  readonly uploader_display_name: string;
  readonly source: 'owner' | 'review';
  readonly review_id: string | null;
  readonly url: string;
  readonly thumb_url: string;
  readonly width: number;
  readonly height: number;
  readonly status: 'pending' | 'approved' | 'rejected';
  readonly is_primary: boolean;
  readonly moderation_reason?: string | null;
  readonly report_count?: number;
  readonly created_at: string;
}

interface AdminPlaceClaim {
  readonly id: string;
  readonly item_id: string;
  readonly merchant_id: string | null;
  readonly claimant_user_id?: string;
  readonly business_email: string | null;
  readonly verification_method:
    'domain_email' | 'dns_txt' | 'manual_docs' | 'platform_oauth';
  readonly status: ClaimStatusFilter;
  readonly verified_at: string | null;
  readonly revoked_at: string | null;
  readonly reviewed_by: string | null;
  readonly metadata: Record<string, unknown> | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface ApiErrorPayload {
  readonly ok?: boolean;
  readonly error?: string;
  readonly code?: string;
}

interface ModerationCopy {
  readonly eyebrow: string;
  readonly pageTitle: string;
  readonly pageSubtitle: string;
  readonly unlockTitle: string;
  readonly unlockDescription: string;
  readonly secretLabel: string;
  readonly secretPlaceholder: string;
  readonly memoryOnlyHint: string;
  readonly unlockButton: string;
  readonly unlockingButton: string;
  readonly lockSessionButton: string;
  readonly refreshButton: string;
  readonly refreshingButton: string;
  readonly tabPhotos: string;
  readonly tabClaims: string;
  readonly tabBusinesses: string;
  readonly businessSubTabBusinesses: string;
  readonly businessSubTabListings: string;
  readonly emptyBusinesses: string;
  readonly emptyBusinessListings: string;
  readonly verifyBusinessWithDomainButton: string;
  readonly verifyBusinessButton: string;
  readonly suspendBusinessButton: string;
  readonly domainVerifiedBadge: string;
  readonly optionalLinkItemIdLabel: string;
  readonly optionalLinkItemIdPlaceholder: string;
  readonly listingNotePlaceholder: string;
  readonly approveListingButton: string;
  readonly archiveListingButton: string;
  readonly businessUpdatedSuccess: string;
  readonly businessListingUpdatedSuccess: string;
  readonly businessDomainConflictError: string;
  readonly listingExclusiveRoleConflictError: string;
  readonly contactLabel: string;
  readonly taxIdLabel: string;
  readonly businessDomainLabel: string;
  readonly photoFilterLabels: Record<PhotoFilter, string>;
  readonly claimFilterLabels: Record<ClaimStatusFilter, string>;
  readonly photoStatusLabels: Record<AdminPlacePhoto['status'], string>;
  readonly photoSourceLabels: Record<AdminPlacePhoto['source'], string>;
  readonly claimStatusLabels: Record<ClaimStatusFilter, string>;
  readonly claimMethodLabels: Record<
    AdminPlaceClaim['verification_method'],
    string
  >;
  readonly primaryBadge: string;
  readonly reportCountBadge: (n: number) => string;
  readonly placeIdLabel: string;
  readonly uploaderLabel: string;
  readonly dimensionsLabel: string;
  readonly createdAtLabel: string;
  readonly verifiedAtLabel: string;
  readonly revokedAtLabel: string;
  readonly reviewedByLabel: string;
  readonly itemIdLabel: string;
  readonly claimantUserLabel: string;
  readonly dnsHostLabel: string;
  readonly dnsVerifiedBadge: string;
  readonly evidenceNoteLabel: string;
  readonly reviewNoteLabel: string;
  readonly moderationReasonLabel: string;
  readonly moderationReasonPlaceholder: string;
  readonly claimNotePlaceholder: string;
  readonly approveButton: string;
  readonly rejectButton: string;
  readonly deleteButton: string;
  readonly verifyButton: string;
  readonly revokeButton: string;
  readonly terminalBadge: string;
  readonly workingButton: string;
  readonly previewOpenAria: string;
  readonly previewTitle: string;
  readonly closeLabel: string;
  readonly cancelLabel: string;
  readonly deleteDialogTitle: string;
  readonly deleteDialogDescription: string;
  readonly deleteConfirmButton: string;
  readonly revokeDialogTitle: string;
  readonly revokeDialogDescription: string;
  readonly revokeReasonLabel: string;
  readonly revokeReasonPlaceholder: string;
  readonly revokeConfirmButton: string;
  readonly emptyPhotos: string;
  readonly emptyClaims: string;
  readonly loadingQueue: string;
  readonly secretRequiredError: string;
  readonly unauthorizedError: string;
  readonly notConfiguredError: string;
  readonly genericError: string;
  readonly photoApprovedSuccess: string;
  readonly photoRejectedSuccess: string;
  readonly photoDeletedSuccess: string;
  readonly claimVerifiedSuccess: string;
  readonly claimRejectedSuccess: string;
  readonly claimRevokedSuccess: string;
  readonly claimDnsNotVerifiedError: string;
  readonly claimAlreadyVerifiedError: string;
  readonly claimInvalidTransitionError: string;
  readonly claimStateConflictError: string;
  readonly sessionLockedNotice: string;
  readonly countLabel: (n: number) => string;
}

const COPY_BY_LOCALE: Record<'vi' | 'en' | 'cs', ModerationCopy> = {
  vi: {
    eyebrow: 'Kiểm duyệt nội bộ Rate',
    pageTitle: 'Bảng kiểm duyệt ảnh địa điểm và xác minh chủ sở hữu',
    pageSubtitle:
      'Quản lý hàng đợi ảnh cộng đồng, ảnh bị báo cáo và yêu cầu xác minh quyền sở hữu địa điểm.',
    unlockTitle: 'Mở khóa phiên kiểm duyệt',
    unlockDescription:
      'Nhập mã bí mật kiểm duyệt để tải hàng đợi. Mã chỉ được gửi qua tiêu đề X-Rate-Moderation-Secret và không bao giờ lưu trên URL.',
    secretLabel: 'Mã bí mật kiểm duyệt',
    secretPlaceholder: 'Nhập mã bí mật kiểm duyệt...',
    memoryOnlyHint:
      'Mã chỉ lưu tạm trong bộ nhớ phiên trang hiện tại (không ghi vào trình duyệt) và tự xóa khi tải lại trang, đóng tab hoặc bấm Khóa phiên.',
    unlockButton: 'Mở khóa bảng kiểm duyệt',
    unlockingButton: 'Đang xác thực...',
    lockSessionButton: 'Khóa phiên',
    refreshButton: 'Làm mới',
    refreshingButton: 'Đang tải...',
    tabPhotos: 'Ảnh địa điểm',
    tabClaims: 'Xác minh chủ địa điểm',
    tabBusinesses: 'Doanh nghiệp & Listing',
    businessSubTabBusinesses: 'Hồ sơ doanh nghiệp',
    businessSubTabListings: 'Mục liên kết (Listings)',
    emptyBusinesses: 'Không có hồ sơ doanh nghiệp nào trong bộ lọc hiện tại.',
    emptyBusinessListings:
      'Không có mục liên kết doanh nghiệp nào trong bộ lọc hiện tại.',
    verifyBusinessWithDomainButton: 'Xác minh + Tên miền',
    verifyBusinessButton: 'Xác minh hồ sơ',
    suspendBusinessButton: 'Tạm đình chỉ',
    domainVerifiedBadge: 'Tên miền đã xác thực',
    optionalLinkItemIdLabel: 'Mã UUID mục danh mục (tùy chọn)',
    optionalLinkItemIdPlaceholder: 'UUID mục danh mục cần gắn (tùy chọn)...',
    listingNotePlaceholder: 'Ghi chú kiểm duyệt listing (tùy chọn)...',
    approveListingButton: 'Duyệt mục',
    archiveListingButton: 'Lưu trữ',
    businessUpdatedSuccess: 'Đã cập nhật trạng thái doanh nghiệp thành công.',
    businessListingUpdatedSuccess:
      'Đã cập nhật trạng thái mục doanh nghiệp thành công.',
    businessDomainConflictError:
      'Tên miền này đã được xác minh cho một doanh nghiệp khác (409 DOMAIN_ALREADY_VERIFIED).',
    listingExclusiveRoleConflictError:
      'Vai trò độc quyền này đã thuộc về doanh nghiệp khác trên cùng mục (409 EXCLUSIVE_ROLE_CONFLICT).',
    contactLabel: 'Liên hệ',
    taxIdLabel: 'Mã số thuế',
    businessDomainLabel: 'Tên miền chính',
    photoFilterLabels: {
      queue: 'Hàng đợi xử lý',
      pending: 'Chờ duyệt',
      reported: 'Bị báo cáo',
      approved: 'Đã duyệt',
      rejected: 'Đã từ chối',
    },
    claimFilterLabels: {
      pending: 'Chờ duyệt',
      verified: 'Đã xác minh',
      rejected: 'Đã từ chối',
      revoked: 'Đã thu hồi',
    },
    photoStatusLabels: {
      pending: 'Chờ duyệt',
      approved: 'Đã duyệt',
      rejected: 'Đã từ chối',
    },
    photoSourceLabels: {
      owner: 'Chủ địa điểm',
      review: 'Người đánh giá',
    },
    claimStatusLabels: {
      pending: 'Chờ duyệt',
      verified: 'Đã xác minh',
      rejected: 'Đã từ chối',
      revoked: 'Đã thu hồi',
    },
    claimMethodLabels: {
      domain_email: 'Email tên miền',
      dns_txt: 'Bản ghi DNS TXT',
      manual_docs: 'Hồ sơ thủ công',
      platform_oauth: 'Xác thực nền tảng',
    },
    primaryBadge: 'Ảnh chính',
    reportCountBadge: (n) => `${n} báo cáo`,
    placeIdLabel: 'Mã địa điểm',
    uploaderLabel: 'Người tải lên',
    dimensionsLabel: 'Kích thước',
    createdAtLabel: 'Tạo lúc',
    verifiedAtLabel: 'Xác minh lúc',
    revokedAtLabel: 'Thu hồi lúc',
    reviewedByLabel: 'Người duyệt',
    itemIdLabel: 'Mã mục gốc',
    claimantUserLabel: 'Người gửi yêu cầu',
    dnsHostLabel: 'Tên miền DNS TXT',
    dnsVerifiedBadge: 'Đã xác thực DNS TXT',
    evidenceNoteLabel: 'Ghi chú bằng chứng',
    reviewNoteLabel: 'Ghi chú kiểm duyệt',
    moderationReasonLabel: 'Lý do kiểm duyệt (tùy chọn)',
    moderationReasonPlaceholder: 'Nhập lý do từ chối hoặc ghi chú nội bộ...',
    claimNotePlaceholder: 'Nhập ghi chú kiểm duyệt (tùy chọn)...',
    approveButton: 'Duyệt ảnh',
    rejectButton: 'Từ chối',
    deleteButton: 'Xóa ảnh',
    verifyButton: 'Xác minh',
    revokeButton: 'Thu hồi quyền',
    terminalBadge: 'Trạng thái kết thúc (chỉ đọc)',
    workingButton: 'Đang xử lý...',
    previewOpenAria: 'Xem ảnh kích thước đầy đủ',
    previewTitle: 'Xem trước ảnh địa điểm',
    closeLabel: 'Đóng',
    cancelLabel: 'Hủy',
    deleteDialogTitle: 'Xác nhận xóa vĩnh viễn ảnh',
    deleteDialogDescription:
      'Thao tác này sẽ xóa bản ghi ảnh và toàn bộ tệp lưu trữ gốc lẫn ảnh thu nhỏ. Không thể hoàn tác.',
    deleteConfirmButton: 'Xóa vĩnh viễn',
    revokeDialogTitle: 'Xác nhận thu hồi quyền chủ địa điểm',
    revokeDialogDescription:
      'Chủ sở hữu sẽ mất trạng thái đã xác minh và chuyển sang trạng thái thu hồi vĩnh viễn.',
    revokeReasonLabel: 'Lý do thu hồi (tùy chọn)',
    revokeReasonPlaceholder: 'Nhập lý do thu hồi quyền sở hữu...',
    revokeConfirmButton: 'Thu hồi ngay',
    emptyPhotos: 'Không có ảnh nào trong bộ lọc hiện tại.',
    emptyClaims: 'Không có yêu cầu xác minh nào trong bộ lọc hiện tại.',
    loadingQueue: 'Đang tải dữ liệu hàng đợi...',
    secretRequiredError: 'Vui lòng nhập mã bí mật kiểm duyệt.',
    unauthorizedError:
      'Mã bí mật kiểm duyệt không hợp lệ hoặc đã hết hiệu lực (401). Vui lòng kiểm tra lại.',
    notConfiguredError:
      'Hệ thống chưa cấu hình mã bí mật kiểm duyệt trên máy chủ (503).',
    genericError: 'Không thể hoàn tất yêu cầu. Vui lòng thử lại.',
    photoApprovedSuccess: 'Đã duyệt ảnh và hiển thị công khai.',
    photoRejectedSuccess: 'Đã từ chối ảnh và ẩn khỏi trang địa điểm.',
    photoDeletedSuccess: 'Đã xóa vĩnh viễn ảnh và tệp lưu trữ.',
    claimVerifiedSuccess: 'Đã xác minh quyền sở hữu địa điểm thành công.',
    claimRejectedSuccess: 'Đã từ chối yêu cầu xác minh quyền sở hữu.',
    claimRevokedSuccess: 'Đã thu hồi quyền sở hữu địa điểm.',
    claimDnsNotVerifiedError:
      'Chưa tìm thấy bản ghi DNS TXT hợp lệ cho tên miền này (409 DNS_TXT_NOT_VERIFIED). Hãy yêu cầu chủ địa điểm xuất bản bản ghi trước khi duyệt.',
    claimAlreadyVerifiedError:
      'Địa điểm này đã có chủ sở hữu khác được xác minh (409 ALREADY_VERIFIED). Hãy thu hồi quyền cũ trước nếu cần chuyển giao.',
    claimInvalidTransitionError:
      'Không thể chuyển đổi trạng thái yêu cầu này (409 INVALID_STATE_TRANSITION). Vui lòng làm mới danh sách.',
    claimStateConflictError:
      'Trạng thái yêu cầu vừa thay đổi bởi phiên khác (409). Vui lòng làm mới danh sách.',
    sessionLockedNotice:
      'Đã khóa phiên và xóa mã bí mật khỏi bộ nhớ trình duyệt.',
    countLabel: (n) => `${n} mục`,
  },
  en: {
    eyebrow: 'Rate Internal Moderation',
    pageTitle: 'Place Photos & Owner Claims Moderation Console',
    pageSubtitle:
      'Review pending or reported place photos and manage business ownership verification claims.',
    unlockTitle: 'Unlock Moderation Session',
    unlockDescription:
      'Enter the moderation secret to access the queues. The secret is sent only in the X-Rate-Moderation-Secret header and never stored in URLs.',
    secretLabel: 'Moderation secret',
    secretPlaceholder: 'Enter moderation secret...',
    memoryOnlyHint:
      'Kept in page memory only (never written to browser storage) and cleared on refresh, tab close, or when you click Lock Session.',
    unlockButton: 'Unlock Console',
    unlockingButton: 'Verifying...',
    lockSessionButton: 'Lock Session',
    refreshButton: 'Refresh',
    refreshingButton: 'Loading...',
    tabPhotos: 'Place Photos',
    tabClaims: 'Owner Claims',
    tabBusinesses: 'Businesses & Listings',
    businessSubTabBusinesses: 'Business Profiles',
    businessSubTabListings: 'Business Listings',
    emptyBusinesses: 'No business profiles match this status filter.',
    emptyBusinessListings: 'No business listings match this status filter.',
    verifyBusinessWithDomainButton: 'Verify + Domain',
    verifyBusinessButton: 'Verify Profile',
    suspendBusinessButton: 'Suspend',
    domainVerifiedBadge: 'Domain Verified',
    optionalLinkItemIdLabel: 'Catalog Item UUID (optional)',
    optionalLinkItemIdPlaceholder: 'Optional catalog item UUID to link...',
    listingNotePlaceholder: 'Optional moderation note for this listing...',
    approveListingButton: 'Approve Listing',
    archiveListingButton: 'Archive',
    businessUpdatedSuccess: 'Business verification status updated.',
    businessListingUpdatedSuccess: 'Business listing status updated.',
    businessDomainConflictError:
      'This website domain is already verified for another business (409 DOMAIN_ALREADY_VERIFIED).',
    listingExclusiveRoleConflictError:
      'Another verified business already holds this exclusive role on the same item (409 EXCLUSIVE_ROLE_CONFLICT).',
    contactLabel: 'Contact',
    taxIdLabel: 'Tax ID',
    businessDomainLabel: 'Primary Domain',
    photoFilterLabels: {
      queue: 'Action queue',
      pending: 'Pending',
      reported: 'Reported',
      approved: 'Approved',
      rejected: 'Rejected',
    },
    claimFilterLabels: {
      pending: 'Pending',
      verified: 'Verified',
      rejected: 'Rejected',
      revoked: 'Revoked',
    },
    photoStatusLabels: {
      pending: 'Pending',
      approved: 'Approved',
      rejected: 'Rejected',
    },
    photoSourceLabels: {
      owner: 'Owner',
      review: 'Reviewer',
    },
    claimStatusLabels: {
      pending: 'Pending',
      verified: 'Verified',
      rejected: 'Rejected',
      revoked: 'Revoked',
    },
    claimMethodLabels: {
      domain_email: 'Domain email',
      dns_txt: 'DNS TXT',
      manual_docs: 'Manual docs',
      platform_oauth: 'Platform OAuth',
    },
    primaryBadge: 'Primary',
    reportCountBadge: (n) => `${n} ${n === 1 ? 'report' : 'reports'}`,
    placeIdLabel: 'Place ID',
    uploaderLabel: 'Uploader',
    dimensionsLabel: 'Dimensions',
    createdAtLabel: 'Created',
    verifiedAtLabel: 'Verified',
    revokedAtLabel: 'Revoked',
    reviewedByLabel: 'Reviewed by',
    itemIdLabel: 'Item ID',
    claimantUserLabel: 'Claimant user',
    dnsHostLabel: 'DNS TXT host',
    dnsVerifiedBadge: 'DNS TXT verified',
    evidenceNoteLabel: 'Evidence note',
    reviewNoteLabel: 'Review note',
    moderationReasonLabel: 'Moderation reason (optional)',
    moderationReasonPlaceholder: 'Reason for rejection or internal note...',
    claimNotePlaceholder: 'Optional review note...',
    approveButton: 'Approve',
    rejectButton: 'Reject',
    deleteButton: 'Delete',
    verifyButton: 'Verify',
    revokeButton: 'Revoke',
    terminalBadge: 'Terminal state (read-only)',
    workingButton: 'Working...',
    previewOpenAria: 'Open full-size photo preview',
    previewTitle: 'Place photo preview',
    closeLabel: 'Close',
    cancelLabel: 'Cancel',
    deleteDialogTitle: 'Permanently delete photo?',
    deleteDialogDescription:
      'This deletes the database row and removes both the full image and thumbnail from storage. This action cannot be undone.',
    deleteConfirmButton: 'Delete permanently',
    revokeDialogTitle: 'Revoke verified ownership claim?',
    revokeDialogDescription:
      'The claimant will lose verified owner status and the claim moves to a terminal revoked state.',
    revokeReasonLabel: 'Revocation note (optional)',
    revokeReasonPlaceholder: 'Reason for revoking ownership...',
    revokeConfirmButton: 'Revoke claim',
    emptyPhotos: 'No place photos match this filter.',
    emptyClaims: 'No owner claims match this filter.',
    loadingQueue: 'Loading moderation queue...',
    secretRequiredError: 'Please enter the moderation secret.',
    unauthorizedError:
      'Invalid or unauthorized moderation secret (401). Please try again.',
    notConfiguredError:
      'Moderation secret is not configured on the server (503).',
    genericError: 'Could not complete the request. Please try again.',
    photoApprovedSuccess: 'Photo approved and published.',
    photoRejectedSuccess: 'Photo rejected and hidden from public pages.',
    photoDeletedSuccess: 'Photo and storage files permanently deleted.',
    claimVerifiedSuccess: 'Owner claim verified successfully.',
    claimRejectedSuccess: 'Owner claim rejected.',
    claimRevokedSuccess: 'Owner claim revoked.',
    claimDnsNotVerifiedError:
      'Required DNS TXT record was not found for this domain (409 DNS_TXT_NOT_VERIFIED). Confirm DNS propagation before verifying.',
    claimAlreadyVerifiedError:
      'Another verified owner claim already exists for this place (409 ALREADY_VERIFIED). Revoke the existing claim first.',
    claimInvalidTransitionError:
      'Cannot transition this claim from its current state (409 INVALID_STATE_TRANSITION). Refresh the queue.',
    claimStateConflictError:
      'This claim changed concurrently (409). Refresh and try again.',
    sessionLockedNotice: 'Session locked and secret cleared from browser.',
    countLabel: (n) => `${n} ${n === 1 ? 'item' : 'items'}`,
  },
  cs: {
    eyebrow: 'Interní moderace Rate',
    pageTitle: 'Konzole moderace fotek míst a žádostí majitelů',
    pageSubtitle:
      'Správa fronty nahraných i nahlášených fotek míst a ověřování žádostí majitelů podniků.',
    unlockTitle: 'Odemknout moderační relaci',
    unlockDescription:
      'Zadejte moderační tajný klíč pro přístup k frontám. Klíč se posílá pouze v hlavičce X-Rate-Moderation-Secret a nikdy v URL.',
    secretLabel: 'Moderační klíč',
    secretPlaceholder: 'Zadejte moderační klíč...',
    memoryOnlyHint:
      'Klíč zůstává pouze v paměti aktuální stránky (neukládá se do úložiště prohlížeče) a smaže se po obnovení, zavření karty nebo kliknutí na Zamknout relaci.',
    unlockButton: 'Odemknout konzoli',
    unlockingButton: 'Ověřování...',
    lockSessionButton: 'Zamknout relaci',
    refreshButton: 'Obnovit',
    refreshingButton: 'Načítání...',
    tabPhotos: 'Fotky míst',
    tabClaims: 'Žádosti majitelů',
    tabBusinesses: 'Firmy a nabídky',
    businessSubTabBusinesses: 'Firemní profily',
    businessSubTabListings: 'Firemní položky',
    emptyBusinesses: 'Pro tento filtr nejsou žádné firemní profily.',
    emptyBusinessListings: 'Pro tento filtr nejsou žádné firemní položky.',
    verifyBusinessWithDomainButton: 'Ověřit + Doménu',
    verifyBusinessButton: 'Ověřit profil',
    suspendBusinessButton: 'Pozastavit',
    domainVerifiedBadge: 'Doména ověřena',
    optionalLinkItemIdLabel: 'UUID položky katalogu (volitelné)',
    optionalLinkItemIdPlaceholder: 'Volitelné UUID položky k propojení...',
    listingNotePlaceholder: 'Volitelná poznámka moderátora...',
    approveListingButton: 'Schválit položku',
    archiveListingButton: 'Archivovat',
    businessUpdatedSuccess: 'Stav ověření firmy byl aktualizován.',
    businessListingUpdatedSuccess: 'Stav firemní položky byl aktualizován.',
    businessDomainConflictError:
      'Tato doména je již ověřena pro jinou firmu (409 DOMAIN_ALREADY_VERIFIED).',
    listingExclusiveRoleConflictError:
      'Tato výhradní role je již schválena pro jinou firmu u stejné položky (409 EXCLUSIVE_ROLE_CONFLICT).',
    contactLabel: 'Kontakt',
    taxIdLabel: 'DIČ / IČO',
    businessDomainLabel: 'Hlavní doména',
    photoFilterLabels: {
      queue: 'Ke zpracování',
      pending: 'Čeká na schválení',
      reported: 'Nahlášené',
      approved: 'Schválené',
      rejected: 'Zamítnuté',
    },
    claimFilterLabels: {
      pending: 'Čeká na schválení',
      verified: 'Ověřené',
      rejected: 'Zamítnuté',
      revoked: 'Odvolané',
    },
    photoStatusLabels: {
      pending: 'Čeká',
      approved: 'Schváleno',
      rejected: 'Zamítnuto',
    },
    photoSourceLabels: {
      owner: 'Majitel',
      review: 'Recenzent',
    },
    claimStatusLabels: {
      pending: 'Čeká',
      verified: 'Ověřeno',
      rejected: 'Zamítnuto',
      revoked: 'Odvoláno',
    },
    claimMethodLabels: {
      domain_email: 'Doménový e-mail',
      dns_txt: 'DNS TXT záznam',
      manual_docs: 'Ruční dokumenty',
      platform_oauth: 'Platform OAuth',
    },
    primaryBadge: 'Hlavní fotka',
    reportCountBadge: (n) => `Hlášení: ${n}`,
    placeIdLabel: 'ID místa',
    uploaderLabel: 'Nahrál',
    dimensionsLabel: 'Rozměry',
    createdAtLabel: 'Vytvořeno',
    verifiedAtLabel: 'Ověřeno',
    revokedAtLabel: 'Odvoláno',
    reviewedByLabel: 'Zkontroloval',
    itemIdLabel: 'ID položky',
    claimantUserLabel: 'Žadatel',
    dnsHostLabel: 'Doména DNS TXT',
    dnsVerifiedBadge: 'DNS TXT ověřeno',
    evidenceNoteLabel: 'Poznámka žadatele',
    reviewNoteLabel: 'Poznámka moderátora',
    moderationReasonLabel: 'Důvod moderace (volitelné)',
    moderationReasonPlaceholder: 'Důvod zamítnutí nebo interní poznámka...',
    claimNotePlaceholder: 'Volitelná poznámka ke schválení...',
    approveButton: 'Schválit',
    rejectButton: 'Zamítnout',
    deleteButton: 'Smazat',
    verifyButton: 'Ověřit',
    revokeButton: 'Odvolat',
    terminalBadge: 'Konečný stav (pouze pro čtení)',
    workingButton: 'Zpracování...',
    previewOpenAria: 'Zobrazit fotku v plné velikosti',
    previewTitle: 'Náhled fotky místa',
    closeLabel: 'Zavřít',
    cancelLabel: 'Zrušit',
    deleteDialogTitle: 'Trvale smazat fotku?',
    deleteDialogDescription:
      'Tato akce odstraní záznam z databáze i soubory z úložiště a nelze ji vrátit zpět.',
    deleteConfirmButton: 'Trvale smazat',
    revokeDialogTitle: 'Odvolat ověřené vlastnictví?',
    revokeDialogDescription:
      'Majitel ztratí ověřený status a žádost přejde do konečného odvolaného stavu.',
    revokeReasonLabel: 'Důvod odvolání (volitelné)',
    revokeReasonPlaceholder: 'Uveďte důvod odvolání vlastnictví...',
    revokeConfirmButton: 'Odvolat vlastnictví',
    emptyPhotos: 'Pro tento filtr nejsou žádné fotky míst.',
    emptyClaims: 'Pro tento filtr nejsou žádné žádosti majitelů.',
    loadingQueue: 'Načítání moderační fronty...',
    secretRequiredError: 'Zadejte prosím moderační klíč.',
    unauthorizedError: 'Neplatný moderační klíč (401). Zkuste to prosím znovu.',
    notConfiguredError: 'Moderační klíč není na serveru nakonfigurován (503).',
    genericError: 'Požadavek se nepodařilo dokončit. Zkuste to prosím znovu.',
    photoApprovedSuccess: 'Fotka byla schválena a zveřejněna.',
    photoRejectedSuccess: 'Fotka byla zamítnuta a skryta.',
    photoDeletedSuccess: 'Fotka i soubory v úložišti byly trvale smazány.',
    claimVerifiedSuccess: 'Žádost o vlastnictví byla úspěšně ověřena.',
    claimRejectedSuccess: 'Žádost o vlastnictví byla zamítnuta.',
    claimRevokedSuccess: 'Vlastnictví místa bylo odvoláno.',
    claimDnsNotVerifiedError:
      'Požadovaný DNS TXT záznam nebyl u této domény nalezen (409 DNS_TXT_NOT_VERIFIED). Ověřte DNS před schválením.',
    claimAlreadyVerifiedError:
      'Pro toto místo již existuje jiný ověřený majitel (409 ALREADY_VERIFIED). Nejprve odvolejte předchozí žádost.',
    claimInvalidTransitionError:
      'Neplatný přechod stavu žádosti (409 INVALID_STATE_TRANSITION). Obnovte frontu.',
    claimStateConflictError:
      'Stav žádosti byl mezitím změněn (409). Obnovte frontu a zkuste to znovu.',
    sessionLockedNotice: 'Relace byla zamčena a klíč byl vymazán z prohlížeče.',
    countLabel: (n) => `${n} položek`,
  },
};

function resolveCopy(locale: string): ModerationCopy {
  if (locale === 'en') return COPY_BY_LOCALE.en;
  if (locale === 'cs') return COPY_BY_LOCALE.cs;
  return COPY_BY_LOCALE.vi;
}

function isSafeImageUrl(url: string): boolean {
  const trimmed = url.trim();
  return (
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('/')
  );
}

function readMetadataString(
  metadata: Record<string, unknown> | null,
  key: string
): string | null {
  if (!metadata || !Object.hasOwn(metadata, key)) return null;
  const value = metadata[key];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function formatTimestamp(iso: string | null, locale: string): string {
  if (!iso) return '-';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    const tag = locale === 'en' ? 'en-US' : locale === 'cs' ? 'cs-CZ' : 'vi-VN';
    return new Intl.DateTimeFormat(tag, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);
  } catch {
    return iso;
  }
}

function photoStatusBadgeVariant(
  status: AdminPlacePhoto['status']
): 'warning' | 'success' | 'danger' {
  if (status === 'approved') return 'success';
  if (status === 'rejected') return 'danger';
  return 'warning';
}

function claimStatusBadgeVariant(
  status: ClaimStatusFilter
): 'warning' | 'success' | 'danger' | 'secondary' {
  if (status === 'verified') return 'success';
  if (status === 'rejected') return 'danger';
  if (status === 'revoked') return 'secondary';
  return 'warning';
}

export interface PlaceModerationConsoleProps {
  readonly locale: string;
}

export default function PlaceModerationConsole({
  locale,
}: PlaceModerationConsoleProps) {
  const copy = resolveCopy(locale);
  const businessLabels =
    BUSINESS_LABELS_BY_LOCALE[normalizeBusinessUiLocale(locale)];
  const idPrefix = useId();
  const photosTabRef = useRef<HTMLButtonElement | null>(null);
  const claimsTabRef = useRef<HTMLButtonElement | null>(null);
  const businessesTabRef = useRef<HTMLButtonElement | null>(null);

  const [secretInput, setSecretInput] = useState('');
  const [activeSecret, setActiveSecret] = useState<string | null>(null);
  const [unlocking, setUnlocking] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<{
    readonly kind: 'success' | 'error' | 'info';
    readonly message: string;
  } | null>(null);

  const [activeTab, setActiveTab] = useState<ActiveTab>('photos');

  const [photoFilter, setPhotoFilter] = useState<PhotoFilter>('queue');
  const [photos, setPhotos] = useState<readonly AdminPlacePhoto[]>([]);
  const [loadingPhotos, setLoadingPhotos] = useState(false);
  const [photoReasons, setPhotoReasons] = useState<Record<string, string>>({});
  const [photoBusyId, setPhotoBusyId] = useState<string | null>(null);
  const [previewPhoto, setPreviewPhoto] = useState<AdminPlacePhoto | null>(
    null
  );
  const [confirmDeletePhoto, setConfirmDeletePhoto] =
    useState<AdminPlacePhoto | null>(null);

  const [claimFilter, setClaimFilter] = useState<ClaimStatusFilter>('pending');
  const [claims, setClaims] = useState<readonly AdminPlaceClaim[]>([]);
  const [loadingClaims, setLoadingClaims] = useState(false);
  const [claimNotes, setClaimNotes] = useState<Record<string, string>>({});
  const [claimBusyId, setClaimBusyId] = useState<string | null>(null);
  const [confirmRevokeClaim, setConfirmRevokeClaim] =
    useState<AdminPlaceClaim | null>(null);
  const [revokeReasonInput, setRevokeReasonInput] = useState('');

  const [businessSubView, setBusinessSubView] =
    useState<BusinessSubView>('businesses');
  const [businessFilter, setBusinessFilter] =
    useState<BusinessVerificationStatus>('pending');
  const [adminBusinesses, setAdminBusinesses] = useState<
    readonly AdminBusinessRow[]
  >([]);
  const [loadingBusinesses, setLoadingBusinesses] = useState(false);
  const [businessBusyId, setBusinessBusyId] = useState<string | null>(null);

  const [businessListingFilter, setBusinessListingFilter] =
    useState<BusinessListingStatus>('pending_review');
  const [adminBusinessListings, setAdminBusinessListings] = useState<
    readonly AdminBusinessListingRow[]
  >([]);
  const [loadingBusinessListings, setLoadingBusinessListings] = useState(false);
  const [businessListingNotes, setBusinessListingNotes] = useState<
    Record<string, string>
  >({});
  const [businessListingItemIds, setBusinessListingItemIds] = useState<
    Record<string, string>
  >({});
  const [businessListingBusyId, setBusinessListingBusyId] = useState<
    string | null
  >(null);

  const lockWithError = useCallback((message: string | null) => {
    setActiveSecret(null);
    setPhotos([]);
    setClaims([]);
    setAdminBusinesses([]);
    setAdminBusinessListings([]);
    setPreviewPhoto(null);
    setConfirmDeletePhoto(null);
    setConfirmRevokeClaim(null);
    setRevokeReasonInput('');
    setAuthError(message);
  }, []);

  const handleLockSession = useCallback(() => {
    lockWithError(null);
    setSecretInput('');
    setStatusNotice({ kind: 'info', message: copy.sessionLockedNotice });
  }, [copy.sessionLockedNotice, lockWithError]);

  const fetchPhotosQueue = useCallback(
    async (secret: string, filter: PhotoFilter): Promise<boolean> => {
      setLoadingPhotos(true);
      try {
        const res = await fetch(
          `/api/v1/rate/admin/place-photos?filter=${encodeURIComponent(filter)}&limit=50`,
          {
            method: 'GET',
            cache: 'no-store',
            redirect: 'error',
            headers: {
              'X-Rate-Moderation-Secret': secret,
            },
          }
        );

        if (res.status === 401) {
          lockWithError(copy.unauthorizedError);
          return false;
        }
        if (res.status === 503) {
          lockWithError(copy.notConfiguredError);
          return false;
        }

        const json = (await res.json().catch(() => null)) as
          | ({
              readonly ok?: boolean;
              readonly data?: { photos?: unknown };
            } & ApiErrorPayload)
          | null;

        if (!res.ok || !json?.ok) {
          setStatusNotice({
            kind: 'error',
            message: json?.error || copy.genericError,
          });
          return false;
        }

        const list = Array.isArray(json.data?.photos)
          ? (json.data.photos as AdminPlacePhoto[])
          : [];
        setPhotos(list);
        return true;
      } catch {
        setStatusNotice({ kind: 'error', message: copy.genericError });
        return false;
      } finally {
        setLoadingPhotos(false);
      }
    },
    [
      copy.genericError,
      copy.notConfiguredError,
      copy.unauthorizedError,
      lockWithError,
    ]
  );

  const fetchClaimsQueue = useCallback(
    async (secret: string, status: ClaimStatusFilter): Promise<boolean> => {
      setLoadingClaims(true);
      try {
        const res = await fetch(
          `/api/v1/rate/admin/place-claims?status=${encodeURIComponent(status)}&limit=50`,
          {
            method: 'GET',
            cache: 'no-store',
            redirect: 'error',
            headers: {
              'X-Rate-Moderation-Secret': secret,
            },
          }
        );

        if (res.status === 401) {
          lockWithError(copy.unauthorizedError);
          return false;
        }
        if (res.status === 503) {
          lockWithError(copy.notConfiguredError);
          return false;
        }

        const json = (await res.json().catch(() => null)) as
          | ({
              readonly ok?: boolean;
              readonly data?: { claims?: unknown };
            } & ApiErrorPayload)
          | null;

        if (!res.ok || !json?.ok) {
          setStatusNotice({
            kind: 'error',
            message: json?.error || copy.genericError,
          });
          return false;
        }

        const list = Array.isArray(json.data?.claims)
          ? (json.data.claims as AdminPlaceClaim[])
          : [];
        setClaims(list);
        return true;
      } catch {
        setStatusNotice({ kind: 'error', message: copy.genericError });
        return false;
      } finally {
        setLoadingClaims(false);
      }
    },
    [
      copy.genericError,
      copy.notConfiguredError,
      copy.unauthorizedError,
      lockWithError,
    ]
  );

  const fetchBusinessesQueue = useCallback(
    async (
      secret: string,
      status: BusinessVerificationStatus
    ): Promise<boolean> => {
      setLoadingBusinesses(true);
      try {
        const res = await fetch(
          `/api/v1/rate/admin/businesses?entity=businesses&status=${encodeURIComponent(status)}&limit=50`,
          {
            method: 'GET',
            cache: 'no-store',
            redirect: 'error',
            headers: {
              'X-Rate-Moderation-Secret': secret,
            },
          }
        );

        if (res.status === 401) {
          lockWithError(copy.unauthorizedError);
          return false;
        }
        if (res.status === 503) {
          lockWithError(copy.notConfiguredError);
          return false;
        }

        const json = (await res.json().catch(() => null)) as
          | ({
              readonly ok?: boolean;
              readonly data?: { businesses?: unknown };
            } & ApiErrorPayload)
          | null;

        if (!res.ok || !json?.ok) {
          setStatusNotice({
            kind: 'error',
            message: json?.error || copy.genericError,
          });
          return false;
        }

        const list = Array.isArray(json.data?.businesses)
          ? (json.data.businesses as AdminBusinessRow[])
          : [];
        setAdminBusinesses(list);
        return true;
      } catch {
        setStatusNotice({ kind: 'error', message: copy.genericError });
        return false;
      } finally {
        setLoadingBusinesses(false);
      }
    },
    [
      copy.genericError,
      copy.notConfiguredError,
      copy.unauthorizedError,
      lockWithError,
    ]
  );

  const fetchBusinessListingsQueue = useCallback(
    async (secret: string, status: BusinessListingStatus): Promise<boolean> => {
      setLoadingBusinessListings(true);
      try {
        const res = await fetch(
          `/api/v1/rate/admin/businesses?entity=listings&status=${encodeURIComponent(status)}&limit=50`,
          {
            method: 'GET',
            cache: 'no-store',
            redirect: 'error',
            headers: {
              'X-Rate-Moderation-Secret': secret,
            },
          }
        );

        if (res.status === 401) {
          lockWithError(copy.unauthorizedError);
          return false;
        }
        if (res.status === 503) {
          lockWithError(copy.notConfiguredError);
          return false;
        }

        const json = (await res.json().catch(() => null)) as
          | ({
              readonly ok?: boolean;
              readonly data?: { listings?: unknown };
            } & ApiErrorPayload)
          | null;

        if (!res.ok || !json?.ok) {
          setStatusNotice({
            kind: 'error',
            message: json?.error || copy.genericError,
          });
          return false;
        }

        const list = Array.isArray(json.data?.listings)
          ? (json.data.listings as AdminBusinessListingRow[])
          : [];
        setAdminBusinessListings(list);
        return true;
      } catch {
        setStatusNotice({ kind: 'error', message: copy.genericError });
        return false;
      } finally {
        setLoadingBusinessListings(false);
      }
    },
    [
      copy.genericError,
      copy.notConfiguredError,
      copy.unauthorizedError,
      lockWithError,
    ]
  );

  const unlockWithSecret = useCallback(
    async (candidateSecret: string) => {
      const cleaned = candidateSecret.trim();
      if (!cleaned) {
        setAuthError(copy.secretRequiredError);
        return;
      }
      setUnlocking(true);
      setAuthError(null);
      setStatusNotice(null);

      try {
        const [photosOk, claimsOk] = await Promise.all([
          fetchPhotosQueue(cleaned, photoFilter),
          fetchClaimsQueue(cleaned, claimFilter),
          fetchBusinessesQueue(cleaned, businessFilter),
          fetchBusinessListingsQueue(cleaned, businessListingFilter),
        ]);
        if (photosOk && claimsOk) {
          setActiveSecret(cleaned);
          setSecretInput('');
        }
      } finally {
        setUnlocking(false);
      }
    },
    [
      businessFilter,
      businessListingFilter,
      claimFilter,
      copy.secretRequiredError,
      fetchBusinessListingsQueue,
      fetchBusinessesQueue,
      fetchClaimsQueue,
      fetchPhotosQueue,
      photoFilter,
    ]
  );

  const handleUnlockSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (unlocking) return;
    void unlockWithSecret(secretInput);
  };

  const handleSelectPhotoFilter = (nextFilter: PhotoFilter) => {
    setPhotoFilter(nextFilter);
    setStatusNotice(null);
    if (activeSecret) {
      void fetchPhotosQueue(activeSecret, nextFilter);
    }
  };

  const handleSelectClaimFilter = (nextStatus: ClaimStatusFilter) => {
    setClaimFilter(nextStatus);
    setStatusNotice(null);
    if (activeSecret) {
      void fetchClaimsQueue(activeSecret, nextStatus);
    }
  };

  const handleSelectBusinessFilter = (
    nextStatus: BusinessVerificationStatus
  ) => {
    setBusinessFilter(nextStatus);
    setStatusNotice(null);
    if (activeSecret) {
      void fetchBusinessesQueue(activeSecret, nextStatus);
    }
  };

  const handleSelectBusinessListingFilter = (
    nextStatus: BusinessListingStatus
  ) => {
    setBusinessListingFilter(nextStatus);
    setStatusNotice(null);
    if (activeSecret) {
      void fetchBusinessListingsQueue(activeSecret, nextStatus);
    }
  };

  const handleRefreshActive = () => {
    if (!activeSecret) return;
    setStatusNotice(null);
    if (activeTab === 'photos') {
      void fetchPhotosQueue(activeSecret, photoFilter);
    } else if (activeTab === 'claims') {
      void fetchClaimsQueue(activeSecret, claimFilter);
    } else if (businessSubView === 'businesses') {
      void fetchBusinessesQueue(activeSecret, businessFilter);
    } else {
      void fetchBusinessListingsQueue(activeSecret, businessListingFilter);
    }
  };

  const handleModerateBusiness = async (
    business: AdminBusinessRow,
    nextStatus: AdminBusinessTransitionStatus,
    verifyDomain: boolean
  ) => {
    if (!activeSecret || businessBusyId) return;
    setBusinessBusyId(business.id);
    setStatusNotice(null);

    try {
      const res = await fetch('/api/v1/rate/admin/businesses', {
        method: 'PATCH',
        cache: 'no-store',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'X-Rate-Moderation-Secret': activeSecret,
        },
        body: JSON.stringify({
          entity: 'business',
          business_id: business.id,
          status: nextStatus,
          verify_domain: verifyDomain,
        }),
      });

      if (res.status === 401) {
        lockWithError(copy.unauthorizedError);
        return;
      }
      if (res.status === 503) {
        lockWithError(copy.notConfiguredError);
        return;
      }

      const json = (await res
        .json()
        .catch(() => null)) as ApiErrorPayload | null;
      if (!res.ok || !json?.ok) {
        const message =
          res.status === 409 && json?.code === 'DOMAIN_ALREADY_VERIFIED'
            ? copy.businessDomainConflictError
            : json?.error || copy.genericError;
        setStatusNotice({ kind: 'error', message });
        return;
      }

      setStatusNotice({
        kind: 'success',
        message: copy.businessUpdatedSuccess,
      });
      await fetchBusinessesQueue(activeSecret, businessFilter);
    } catch {
      setStatusNotice({ kind: 'error', message: copy.genericError });
    } finally {
      setBusinessBusyId(null);
    }
  };

  const handleModerateBusinessListing = async (
    listing: AdminBusinessListingRow,
    nextStatus: AdminListingTransitionStatus
  ) => {
    if (!activeSecret || businessListingBusyId) return;
    setBusinessListingBusyId(listing.id);
    setStatusNotice(null);

    try {
      const note = (businessListingNotes[listing.id] ?? '').trim();
      const itemId = (businessListingItemIds[listing.id] ?? '').trim();
      const body: Record<string, unknown> = {
        entity: 'listing',
        listing_id: listing.id,
        status: nextStatus,
      };
      if (note.length > 0) {
        body.moderation_note = note.slice(0, 1000);
      }
      if (itemId.length > 0) {
        body.item_id = itemId;
      }

      const res = await fetch('/api/v1/rate/admin/businesses', {
        method: 'PATCH',
        cache: 'no-store',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'X-Rate-Moderation-Secret': activeSecret,
        },
        body: JSON.stringify(body),
      });

      if (res.status === 401) {
        lockWithError(copy.unauthorizedError);
        return;
      }
      if (res.status === 503) {
        lockWithError(copy.notConfiguredError);
        return;
      }

      const json = (await res
        .json()
        .catch(() => null)) as ApiErrorPayload | null;
      if (!res.ok || !json?.ok) {
        const message =
          res.status === 409 && json?.code === 'EXCLUSIVE_ROLE_CONFLICT'
            ? copy.listingExclusiveRoleConflictError
            : json?.error || copy.genericError;
        setStatusNotice({ kind: 'error', message });
        return;
      }

      setStatusNotice({
        kind: 'success',
        message: copy.businessListingUpdatedSuccess,
      });
      await fetchBusinessListingsQueue(activeSecret, businessListingFilter);
    } catch {
      setStatusNotice({ kind: 'error', message: copy.genericError });
    } finally {
      setBusinessListingBusyId(null);
    }
  };

  const handlePhotoAction = async (
    photo: AdminPlacePhoto,
    action: 'approve' | 'reject' | 'delete'
  ) => {
    if (!activeSecret || photoBusyId) return;
    setPhotoBusyId(photo.id);
    setStatusNotice(null);

    try {
      const reason = (photoReasons[photo.id] ?? '').trim();
      const body: Record<string, unknown> = {
        photo_id: photo.id,
        action,
      };
      if (action === 'reject' && reason.length > 0) {
        body.moderation_reason = reason.slice(0, 500);
      }

      const res = await fetch('/api/v1/rate/admin/place-photos', {
        method: 'PATCH',
        cache: 'no-store',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'X-Rate-Moderation-Secret': activeSecret,
        },
        body: JSON.stringify(body),
      });

      if (res.status === 401) {
        lockWithError(copy.unauthorizedError);
        return;
      }
      if (res.status === 503) {
        lockWithError(copy.notConfiguredError);
        return;
      }

      const json = (await res
        .json()
        .catch(() => null)) as ApiErrorPayload | null;
      if (!res.ok || !json?.ok) {
        setStatusNotice({
          kind: 'error',
          message: json?.error || copy.genericError,
        });
        return;
      }

      if (action === 'delete') {
        setConfirmDeletePhoto(null);
        setStatusNotice({ kind: 'success', message: copy.photoDeletedSuccess });
      } else if (action === 'approve') {
        setStatusNotice({
          kind: 'success',
          message: copy.photoApprovedSuccess,
        });
      } else {
        setStatusNotice({
          kind: 'success',
          message: copy.photoRejectedSuccess,
        });
      }

      await fetchPhotosQueue(activeSecret, photoFilter);
    } catch {
      setStatusNotice({ kind: 'error', message: copy.genericError });
    } finally {
      setPhotoBusyId(null);
    }
  };

  const mapClaimError = (
    status: number,
    payload: ApiErrorPayload | null
  ): string => {
    const code = payload?.code;
    if (status === 409) {
      if (code === 'DNS_TXT_NOT_VERIFIED') return copy.claimDnsNotVerifiedError;
      if (code === 'ALREADY_VERIFIED') return copy.claimAlreadyVerifiedError;
      if (code === 'INVALID_STATE_TRANSITION') {
        return copy.claimInvalidTransitionError;
      }
      if (code === 'CLAIM_STATE_CONFLICT') return copy.claimStateConflictError;
    }
    return payload?.error || copy.genericError;
  };

  const handleClaimAction = async (
    claim: AdminPlaceClaim,
    nextStatus: 'verified' | 'rejected' | 'revoked',
    explicitNote?: string
  ) => {
    if (!activeSecret || claimBusyId) return;
    setClaimBusyId(claim.id);
    setStatusNotice(null);

    try {
      const noteValue = (explicitNote ?? claimNotes[claim.id] ?? '').trim();
      const body: Record<string, unknown> = {
        claim_id: claim.id,
        status: nextStatus,
      };
      if (noteValue.length > 0) {
        body.note = noteValue.slice(0, 500);
      }

      const res = await fetch('/api/v1/rate/admin/place-claims', {
        method: 'PATCH',
        cache: 'no-store',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'X-Rate-Moderation-Secret': activeSecret,
        },
        body: JSON.stringify(body),
      });

      if (res.status === 401) {
        lockWithError(copy.unauthorizedError);
        return;
      }
      if (res.status === 503) {
        lockWithError(copy.notConfiguredError);
        return;
      }

      const json = (await res
        .json()
        .catch(() => null)) as ApiErrorPayload | null;
      if (!res.ok || !json?.ok) {
        setStatusNotice({
          kind: 'error',
          message: mapClaimError(res.status, json),
        });
        return;
      }

      if (nextStatus === 'revoked') {
        setConfirmRevokeClaim(null);
        setRevokeReasonInput('');
        setStatusNotice({ kind: 'success', message: copy.claimRevokedSuccess });
      } else if (nextStatus === 'verified') {
        setStatusNotice({
          kind: 'success',
          message: copy.claimVerifiedSuccess,
        });
      } else {
        setStatusNotice({
          kind: 'success',
          message: copy.claimRejectedSuccess,
        });
      }

      await fetchClaimsQueue(activeSecret, claimFilter);
    } catch {
      setStatusNotice({ kind: 'error', message: copy.genericError });
    } finally {
      setClaimBusyId(null);
    }
  };

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const order: readonly ActiveTab[] = ['photos', 'claims', 'businesses'];
    const currentIdx = order.indexOf(activeTab);
    let nextTab: ActiveTab | null = null;
    if (event.key === 'Home') {
      nextTab = 'photos';
    } else if (event.key === 'End') {
      nextTab = 'businesses';
    } else if (event.key === 'ArrowRight') {
      nextTab = order[(currentIdx + 1) % order.length] ?? 'photos';
    } else if (event.key === 'ArrowLeft') {
      nextTab =
        order[(currentIdx - 1 + order.length) % order.length] ?? 'photos';
    }
    if (!nextTab) {
      return;
    }
    event.preventDefault();
    setActiveTab(nextTab);
    if (nextTab === 'photos') {
      photosTabRef.current?.focus();
    } else if (nextTab === 'claims') {
      claimsTabRef.current?.focus();
    } else {
      businessesTabRef.current?.focus();
    }
  };

  const photosTabId = `${idPrefix}-tab-photos`;
  const claimsTabId = `${idPrefix}-tab-claims`;
  const businessesTabId = `${idPrefix}-tab-businesses`;
  const photosPanelId = `${idPrefix}-panel-photos`;
  const claimsPanelId = `${idPrefix}-panel-claims`;
  const businessesPanelId = `${idPrefix}-panel-businesses`;
  const isLoadingActive =
    activeTab === 'photos'
      ? loadingPhotos
      : activeTab === 'claims'
        ? loadingClaims
        : businessSubView === 'businesses'
          ? loadingBusinesses
          : loadingBusinessListings;

  return (
    <section className="mx-auto w-full max-w-[1200px] px-[16px] py-[32px]! sm:px-[24px]">
      <header className="mb-[24px] flex flex-wrap items-start justify-between gap-[16px]">
        <div className="min-w-0 flex-1">
          <div className="mb-[8px] flex items-center gap-[8px]">
            <Badge variant="brand">
              <BsShieldLock aria-hidden="true" />
              <span>{copy.eyebrow}</span>
            </Badge>
          </div>
          <h1 className="m-[0px]! text-[26px]! leading-[1.25]! font-bold! text-fg-primary! sm:text-[30px]!">
            {copy.pageTitle}
          </h1>
          <p className="mt-[8px]! mb-[0px]! text-[14px]! leading-[1.55]! text-fg-secondary!">
            {copy.pageSubtitle}
          </p>
        </div>

        {activeSecret && (
          <div className="flex flex-wrap items-center gap-[8px]">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleRefreshActive}
              disabled={isLoadingActive}
              data-testid="moderation-refresh-btn"
            >
              <BsArrowClockwise aria-hidden="true" />
              <span>
                {isLoadingActive ? copy.refreshingButton : copy.refreshButton}
              </span>
            </Button>
            <Button
              type="button"
              variant="outline-primary"
              size="sm"
              onClick={handleLockSession}
              data-testid="moderation-lock-btn"
            >
              <BsLock aria-hidden="true" />
              <span>{copy.lockSessionButton}</span>
            </Button>
          </div>
        )}
      </header>

      {statusNotice && (
        <div
          role="status"
          data-testid="moderation-status-notice"
          className={
            statusNotice.kind === 'error'
              ? 'mb-[16px] rounded-[10px] border-[1px] border-solid border-status-bad-fg/35 bg-status-bad-bg px-[14px] py-[10px] text-[13px] font-medium text-status-bad-fg'
              : statusNotice.kind === 'success'
                ? 'mb-[16px] rounded-[10px] border-[1px] border-solid border-status-good-fg/35 bg-status-good-bg px-[14px] py-[10px] text-[13px] font-medium text-status-good-fg'
                : 'mb-[16px] rounded-[10px] border-[1px] border-solid border-status-info-fg/35 bg-status-info-bg px-[14px] py-[10px] text-[13px] font-medium text-status-info-fg'
          }
        >
          {statusNotice.message}
        </div>
      )}

      {!activeSecret ? (
        <Card
          className="mx-auto max-w-[540px]"
          data-testid="moderation-unlock-card"
        >
          <CardHeader className="border-b-[1px] border-solid border-border-subtle">
            <h2 className="m-[0px]! text-[18px]! leading-[1.35]! font-bold! text-fg-primary!">
              {copy.unlockTitle}
            </h2>
            <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
              {copy.unlockDescription}
            </p>
          </CardHeader>
          <CardContent>
            <form
              onSubmit={handleUnlockSubmit}
              className="flex flex-col gap-[14px]"
              data-testid="moderation-unlock-form"
            >
              <div>
                <label
                  htmlFor={`${idPrefix}-secret`}
                  className="mb-[6px] block text-[13px] font-semibold text-fg-primary"
                >
                  {copy.secretLabel}
                </label>
                <Input
                  id={`${idPrefix}-secret`}
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={secretInput}
                  onChange={(event) => setSecretInput(event.target.value)}
                  placeholder={copy.secretPlaceholder}
                  disabled={unlocking}
                  data-testid="moderation-secret-input"
                />
              </div>

              <p
                className="m-[0px]! text-[12px] leading-[1.45] text-fg-secondary"
                data-testid="moderation-memory-hint"
              >
                {copy.memoryOnlyHint}
              </p>

              {authError && (
                <div
                  role="alert"
                  data-testid="moderation-auth-error"
                  className="rounded-[8px] border-[1px] border-solid border-status-bad-fg/35 bg-status-bad-bg px-[12px] py-[8px] text-[13px] font-medium text-status-bad-fg"
                >
                  {authError}
                </div>
              )}

              <div>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={unlocking}
                  data-testid="moderation-unlock-submit"
                >
                  <BsShieldLock aria-hidden="true" />
                  <span>
                    {unlocking ? copy.unlockingButton : copy.unlockButton}
                  </span>
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      ) : (
        <div className="flex flex-col gap-[20px]">
          <TabsList
            aria-label={copy.pageTitle}
            onKeyDown={handleTabKeyDown}
            data-testid="moderation-tabs"
          >
            <TabsTrigger
              ref={photosTabRef}
              id={photosTabId}
              aria-controls={photosPanelId}
              active={activeTab === 'photos'}
              onClick={() => setActiveTab('photos')}
              data-testid="moderation-tab-photos"
            >
              <BsImage aria-hidden="true" />
              <span>{copy.tabPhotos}</span>
              <Badge variant="secondary">{photos.length}</Badge>
            </TabsTrigger>
            <TabsTrigger
              ref={claimsTabRef}
              id={claimsTabId}
              aria-controls={claimsPanelId}
              active={activeTab === 'claims'}
              onClick={() => setActiveTab('claims')}
              data-testid="moderation-tab-claims"
            >
              <BsPatchCheck aria-hidden="true" />
              <span>{copy.tabClaims}</span>
              <Badge variant="secondary">{claims.length}</Badge>
            </TabsTrigger>
            <TabsTrigger
              ref={businessesTabRef}
              id={businessesTabId}
              aria-controls={businessesPanelId}
              active={activeTab === 'businesses'}
              onClick={() => setActiveTab('businesses')}
              data-testid="moderation-tab-businesses"
            >
              <BsBuilding aria-hidden="true" />
              <span>{copy.tabBusinesses}</span>
              <Badge variant="secondary">
                {adminBusinesses.length + adminBusinessListings.length}
              </Badge>
            </TabsTrigger>
          </TabsList>

          <TabsContent
            id={photosPanelId}
            aria-labelledby={photosTabId}
            active={activeTab === 'photos'}
          >
            <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[10px]">
              <div
                className="flex flex-wrap items-center gap-[8px]"
                data-testid="photo-status-filters"
              >
                {PHOTO_FILTERS.map((filter) => (
                  <Button
                    key={filter}
                    type="button"
                    size="sm"
                    variant={photoFilter === filter ? 'primary' : 'outline'}
                    onClick={() => handleSelectPhotoFilter(filter)}
                    aria-pressed={photoFilter === filter}
                    data-testid={`photo-filter-${filter}`}
                  >
                    {copy.photoFilterLabels[filter]}
                  </Button>
                ))}
              </div>
              <Badge variant="secondary">
                {copy.countLabel(photos.length)}
              </Badge>
            </div>

            {loadingPhotos ? (
              <Card>
                <CardContent className="py-[32px] text-center text-[14px] text-fg-secondary">
                  {copy.loadingQueue}
                </CardContent>
              </Card>
            ) : photos.length === 0 ? (
              <Card>
                <CardContent className="py-[32px] text-center text-[14px] text-fg-secondary">
                  {copy.emptyPhotos}
                </CardContent>
              </Card>
            ) : (
              <div className="flex flex-col gap-[14px]">
                {photos.map((photo) => {
                  const isBusy = photoBusyId === photo.id;
                  const reportCount = photo.report_count ?? 0;
                  const safeThumb = isSafeImageUrl(photo.thumb_url)
                    ? photo.thumb_url
                    : '';
                  return (
                    <Card key={photo.id} data-testid={`photo-row-${photo.id}`}>
                      <CardContent className="flex flex-col gap-[14px] sm:flex-row">
                        <button
                          type="button"
                          onClick={() => setPreviewPhoto(photo)}
                          aria-label={copy.previewOpenAria}
                          className="h-[116px] w-full shrink-0 cursor-pointer overflow-hidden rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[0px] sm:w-[156px]"
                        >
                          {safeThumb ? (
                            <img
                              src={safeThumb}
                              alt=""
                              loading="lazy"
                              className="h-full w-full object-contain"
                            />
                          ) : (
                            <span className="flex h-full w-full items-center justify-center text-fg-muted">
                              <BsImage aria-hidden="true" size={24} />
                            </span>
                          )}
                        </button>

                        <div className="flex min-w-0 flex-1 flex-col gap-[10px]">
                          <div className="flex flex-wrap items-center gap-[6px]">
                            <Badge
                              variant={photoStatusBadgeVariant(photo.status)}
                            >
                              {copy.photoStatusLabels[photo.status]}
                            </Badge>
                            <Badge
                              variant={
                                photo.source === 'owner' ? 'info' : 'secondary'
                              }
                            >
                              {copy.photoSourceLabels[photo.source]}
                            </Badge>
                            {photo.is_primary && (
                              <Badge variant="brand">{copy.primaryBadge}</Badge>
                            )}
                            {reportCount > 0 && (
                              <Badge variant="warning">
                                <BsExclamationTriangle aria-hidden="true" />
                                <span>
                                  {copy.reportCountBadge(reportCount)}
                                </span>
                              </Badge>
                            )}
                          </div>

                          <dl className="m-[0px] grid grid-cols-1 gap-x-[16px] gap-y-[6px] text-[13px] sm:grid-cols-2">
                            <div>
                              <dt className="inline font-semibold text-fg-secondary">
                                {copy.uploaderLabel}:{' '}
                              </dt>
                              <dd className="m-[0px] inline text-fg-primary">
                                {photo.uploader_display_name}
                              </dd>
                            </div>
                            <div>
                              <dt className="inline font-semibold text-fg-secondary">
                                {copy.dimensionsLabel}:{' '}
                              </dt>
                              <dd className="rate-tabular m-[0px] inline text-fg-primary">
                                {photo.width} x {photo.height}
                              </dd>
                            </div>
                            <div className="min-w-0 break-all">
                              <dt className="inline font-semibold text-fg-secondary">
                                {copy.placeIdLabel}:{' '}
                              </dt>
                              <dd className="rate-mono m-[0px] inline text-fg-primary">
                                {photo.place_id}
                              </dd>
                            </div>
                            <div>
                              <dt className="inline font-semibold text-fg-secondary">
                                {copy.createdAtLabel}:{' '}
                              </dt>
                              <dd className="m-[0px] inline text-fg-primary">
                                {formatTimestamp(photo.created_at, locale)}
                              </dd>
                            </div>
                          </dl>

                          {photo.moderation_reason && (
                            <p className="m-[0px]! rounded-[8px] border-[1px] border-solid border-border-subtle bg-elevated px-[10px] py-[6px] text-[12px]! leading-[1.45]! text-fg-secondary!">
                              <strong className="text-fg-primary">
                                {copy.moderationReasonLabel}:{' '}
                              </strong>
                              {photo.moderation_reason}
                            </p>
                          )}

                          <div className="flex flex-col gap-[8px] sm:flex-row sm:items-center">
                            <Input
                              type="text"
                              maxLength={500}
                              aria-label={copy.moderationReasonLabel}
                              placeholder={copy.moderationReasonPlaceholder}
                              value={photoReasons[photo.id] ?? ''}
                              onChange={(event) =>
                                setPhotoReasons((prev) => ({
                                  ...prev,
                                  [photo.id]: event.target.value,
                                }))
                              }
                              disabled={isBusy}
                              className="h-9 flex-1 text-[13px]"
                            />
                            <div className="flex flex-wrap items-center gap-[8px]">
                              {photo.status !== 'approved' && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="success"
                                  disabled={isBusy}
                                  onClick={() =>
                                    void handlePhotoAction(photo, 'approve')
                                  }
                                >
                                  <BsCheckCircle aria-hidden="true" />
                                  <span>
                                    {isBusy
                                      ? copy.workingButton
                                      : copy.approveButton}
                                  </span>
                                </Button>
                              )}
                              {photo.status !== 'rejected' && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="warning"
                                  disabled={isBusy}
                                  onClick={() =>
                                    void handlePhotoAction(photo, 'reject')
                                  }
                                >
                                  <BsXCircle aria-hidden="true" />
                                  <span>
                                    {isBusy
                                      ? copy.workingButton
                                      : copy.rejectButton}
                                  </span>
                                </Button>
                              )}
                              <Button
                                type="button"
                                size="sm"
                                variant="outline-primary"
                                disabled={isBusy}
                                onClick={() => setConfirmDeletePhoto(photo)}
                              >
                                <BsTrash aria-hidden="true" />
                                <span>{copy.deleteButton}</span>
                              </Button>
                            </div>
                          </div>
                        </div>
                      </CardContent>
                    </Card>
                  );
                })}
              </div>
            )}
          </TabsContent>

          <TabsContent
            id={claimsPanelId}
            aria-labelledby={claimsTabId}
            active={activeTab === 'claims'}
          >
            <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[10px]">
              <div
                className="flex flex-wrap items-center gap-[8px]"
                data-testid="claim-status-filters"
              >
                {CLAIM_STATUS_FILTERS.map((status) => (
                  <Button
                    key={status}
                    type="button"
                    size="sm"
                    variant={claimFilter === status ? 'primary' : 'outline'}
                    onClick={() => handleSelectClaimFilter(status)}
                    aria-pressed={claimFilter === status}
                    data-testid={`claim-filter-${status}`}
                  >
                    {copy.claimFilterLabels[status]}
                  </Button>
                ))}
              </div>
              <Badge variant="secondary">
                {copy.countLabel(claims.length)}
              </Badge>
            </div>

            {loadingClaims ? (
              <Card>
                <CardContent className="py-[32px] text-center text-[14px] text-fg-secondary">
                  {copy.loadingQueue}
                </CardContent>
              </Card>
            ) : claims.length === 0 ? (
              <Card>
                <CardContent className="py-[32px] text-center text-[14px] text-fg-secondary">
                  {copy.emptyClaims}
                </CardContent>
              </Card>
            ) : (
              <div className="flex flex-col gap-[14px]">
                {claims.map((claim) => {
                  const isBusy = claimBusyId === claim.id;
                  const dnsHost =
                    readMetadataString(claim.metadata, 'dns_txt_host') ??
                    readMetadataString(claim.metadata, 'website_host');
                  const dnsVerifiedAt = readMetadataString(
                    claim.metadata,
                    'dns_txt_verified_at'
                  );
                  const evidenceNote = readMetadataString(
                    claim.metadata,
                    'evidence_note'
                  );
                  const reviewNote = readMetadataString(
                    claim.metadata,
                    'review_note'
                  );
                  const isTerminal =
                    claim.status === 'rejected' || claim.status === 'revoked';

                  return (
                    <Card key={claim.id} data-testid={`claim-row-${claim.id}`}>
                      <CardContent className="flex flex-col gap-[12px]">
                        <div className="flex flex-wrap items-center justify-between gap-[8px]">
                          <div className="flex flex-wrap items-center gap-[6px]">
                            <Badge
                              variant={claimStatusBadgeVariant(claim.status)}
                            >
                              {copy.claimStatusLabels[claim.status]}
                            </Badge>
                            <Badge variant="info">
                              {
                                copy.claimMethodLabels[
                                  claim.verification_method
                                ]
                              }
                            </Badge>
                            {dnsVerifiedAt && (
                              <Badge variant="success">
                                <BsCheckCircle aria-hidden="true" />
                                <span>{copy.dnsVerifiedBadge}</span>
                              </Badge>
                            )}
                          </div>
                          <span className="text-[13px] font-semibold text-fg-primary">
                            {claim.business_email ?? '-'}
                          </span>
                        </div>

                        <dl className="m-[0px] grid grid-cols-1 gap-x-[16px] gap-y-[6px] text-[13px] sm:grid-cols-2">
                          <div className="min-w-0 break-all">
                            <dt className="inline font-semibold text-fg-secondary">
                              {copy.itemIdLabel}:{' '}
                            </dt>
                            <dd className="rate-mono m-[0px] inline text-fg-primary">
                              {claim.item_id}
                            </dd>
                          </div>
                          {claim.claimant_user_id && (
                            <div className="min-w-0 break-all">
                              <dt className="inline font-semibold text-fg-secondary">
                                {copy.claimantUserLabel}:{' '}
                              </dt>
                              <dd className="rate-mono m-[0px] inline text-fg-primary">
                                {claim.claimant_user_id}
                              </dd>
                            </div>
                          )}
                          {dnsHost && (
                            <div>
                              <dt className="inline font-semibold text-fg-secondary">
                                {copy.dnsHostLabel}:{' '}
                              </dt>
                              <dd className="rate-mono m-[0px] inline text-fg-primary">
                                {dnsHost}
                              </dd>
                            </div>
                          )}
                          <div>
                            <dt className="inline font-semibold text-fg-secondary">
                              {copy.createdAtLabel}:{' '}
                            </dt>
                            <dd className="m-[0px] inline text-fg-primary">
                              {formatTimestamp(claim.created_at, locale)}
                            </dd>
                          </div>
                          {claim.verified_at && (
                            <div>
                              <dt className="inline font-semibold text-fg-secondary">
                                {copy.verifiedAtLabel}:{' '}
                              </dt>
                              <dd className="m-[0px] inline text-fg-primary">
                                {formatTimestamp(claim.verified_at, locale)}
                              </dd>
                            </div>
                          )}
                          {claim.revoked_at && (
                            <div>
                              <dt className="inline font-semibold text-fg-secondary">
                                {copy.revokedAtLabel}:{' '}
                              </dt>
                              <dd className="m-[0px] inline text-fg-primary">
                                {formatTimestamp(claim.revoked_at, locale)}
                              </dd>
                            </div>
                          )}
                          {claim.reviewed_by && (
                            <div>
                              <dt className="inline font-semibold text-fg-secondary">
                                {copy.reviewedByLabel}:{' '}
                              </dt>
                              <dd className="m-[0px] inline text-fg-primary">
                                {claim.reviewed_by}
                              </dd>
                            </div>
                          )}
                        </dl>

                        {evidenceNote && (
                          <p className="m-[0px]! rounded-[8px] border-[1px] border-solid border-border-subtle bg-elevated px-[10px] py-[6px] text-[12px]! leading-[1.45]! text-fg-secondary!">
                            <strong className="text-fg-primary">
                              {copy.evidenceNoteLabel}:{' '}
                            </strong>
                            {evidenceNote}
                          </p>
                        )}

                        {reviewNote && (
                          <p className="m-[0px]! rounded-[8px] border-[1px] border-solid border-border-subtle bg-elevated px-[10px] py-[6px] text-[12px]! leading-[1.45]! text-fg-secondary!">
                            <strong className="text-fg-primary">
                              {copy.reviewNoteLabel}:{' '}
                            </strong>
                            {reviewNote}
                          </p>
                        )}

                        {claim.status === 'pending' && (
                          <div className="flex flex-col gap-[8px] sm:flex-row sm:items-center">
                            <Input
                              type="text"
                              maxLength={500}
                              aria-label={copy.reviewNoteLabel}
                              placeholder={copy.claimNotePlaceholder}
                              value={claimNotes[claim.id] ?? ''}
                              onChange={(event) =>
                                setClaimNotes((prev) => ({
                                  ...prev,
                                  [claim.id]: event.target.value,
                                }))
                              }
                              disabled={isBusy}
                              className="h-9 flex-1 text-[13px]"
                            />
                            <div className="flex flex-wrap items-center gap-[8px]">
                              <Button
                                type="button"
                                size="sm"
                                variant="success"
                                disabled={isBusy}
                                onClick={() =>
                                  void handleClaimAction(claim, 'verified')
                                }
                              >
                                <BsPatchCheck aria-hidden="true" />
                                <span>
                                  {isBusy
                                    ? copy.workingButton
                                    : copy.verifyButton}
                                </span>
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="warning"
                                disabled={isBusy}
                                onClick={() =>
                                  void handleClaimAction(claim, 'rejected')
                                }
                              >
                                <BsXCircle aria-hidden="true" />
                                <span>
                                  {isBusy
                                    ? copy.workingButton
                                    : copy.rejectButton}
                                </span>
                              </Button>
                            </div>
                          </div>
                        )}

                        {claim.status === 'verified' && (
                          <div className="flex flex-wrap items-center justify-end gap-[8px]">
                            <Button
                              type="button"
                              size="sm"
                              variant="outline-primary"
                              disabled={isBusy}
                              onClick={() => {
                                setRevokeReasonInput('');
                                setConfirmRevokeClaim(claim);
                              }}
                            >
                              <BsXCircle aria-hidden="true" />
                              <span>{copy.revokeButton}</span>
                            </Button>
                          </div>
                        )}

                        {isTerminal && (
                          <div>
                            <Badge variant="outline">
                              {copy.terminalBadge}
                            </Badge>
                          </div>
                        )}
                      </CardContent>
                    </Card>
                  );
                })}
              </div>
            )}
          </TabsContent>

          <TabsContent
            id={businessesPanelId}
            aria-labelledby={businessesTabId}
            active={activeTab === 'businesses'}
          >
            <div className="mb-[14px] flex flex-wrap items-center gap-[8px]">
              <Button
                type="button"
                size="sm"
                variant={
                  businessSubView === 'businesses' ? 'primary' : 'outline'
                }
                aria-pressed={businessSubView === 'businesses'}
                onClick={() => setBusinessSubView('businesses')}
                data-testid="moderation-subtab-businesses"
              >
                <BsBuilding aria-hidden="true" />
                <span>
                  {copy.businessSubTabBusinesses} ({adminBusinesses.length})
                </span>
              </Button>
              <Button
                type="button"
                size="sm"
                variant={businessSubView === 'listings' ? 'primary' : 'outline'}
                aria-pressed={businessSubView === 'listings'}
                onClick={() => setBusinessSubView('listings')}
                data-testid="moderation-subtab-listings"
              >
                <span>
                  {copy.businessSubTabListings} ({adminBusinessListings.length})
                </span>
              </Button>
            </div>

            {businessSubView === 'businesses' ? (
              <>
                <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[10px]">
                  <div
                    className="flex flex-wrap items-center gap-[8px]"
                    data-testid="business-status-filters"
                  >
                    {BUSINESS_STATUS_FILTERS.map((statusKey) => (
                      <Button
                        key={statusKey}
                        type="button"
                        size="sm"
                        variant={
                          businessFilter === statusKey ? 'primary' : 'outline'
                        }
                        aria-pressed={businessFilter === statusKey}
                        onClick={() => handleSelectBusinessFilter(statusKey)}
                      >
                        {businessLabels.verificationStatuses[statusKey]}
                      </Button>
                    ))}
                  </div>
                  <Badge variant="secondary">
                    {copy.countLabel(adminBusinesses.length)}
                  </Badge>
                </div>

                {loadingBusinesses ? (
                  <Card>
                    <CardContent className="py-[32px] text-center text-[14px] text-fg-secondary">
                      {copy.loadingQueue}
                    </CardContent>
                  </Card>
                ) : adminBusinesses.length === 0 ? (
                  <Card>
                    <CardContent className="py-[32px] text-center text-[14px] text-fg-secondary">
                      {copy.emptyBusinesses}
                    </CardContent>
                  </Card>
                ) : (
                  <div className="flex flex-col gap-[14px]">
                    {adminBusinesses.map((biz) => {
                      const isBusy = businessBusyId === biz.id;
                      return (
                        <Card
                          key={biz.id}
                          data-testid={`admin-business-row-${biz.id}`}
                        >
                          <CardContent className="flex flex-col gap-[12px]">
                            <div className="flex flex-wrap items-center justify-between gap-[8px]">
                              <div className="flex flex-wrap items-center gap-[6px]">
                                <Badge
                                  variant={verificationStatusBadgeVariant(
                                    biz.verification_status
                                  )}
                                >
                                  {
                                    businessLabels.verificationStatuses[
                                      biz.verification_status
                                    ]
                                  }
                                </Badge>
                                {biz.domain_verified_at && (
                                  <Badge variant="info">
                                    <BsCheckCircle aria-hidden="true" />
                                    <span>{copy.domainVerifiedBadge}</span>
                                  </Badge>
                                )}
                                {biz.business_roles.map((role) => (
                                  <Badge key={role} variant="outline">
                                    {businessLabels.businessTypes[role]}
                                  </Badge>
                                ))}
                              </div>
                              <span className="text-[14px] font-bold text-fg-primary">
                                {biz.name}
                              </span>
                            </div>

                            <dl className="m-[0px] grid grid-cols-1 gap-x-[16px] gap-y-[6px] text-[13px] sm:grid-cols-2">
                              {biz.primary_domain && (
                                <div className="flex items-center gap-[6px]">
                                  <dt className="inline font-semibold text-fg-secondary">
                                    {copy.businessDomainLabel}:
                                  </dt>
                                  <dd className="rate-mono m-[0px] inline-flex items-center gap-[4px] font-semibold text-fg-primary">
                                    <BsGlobe2
                                      aria-hidden="true"
                                      className="text-brand"
                                    />
                                    <span>{biz.primary_domain}</span>
                                  </dd>
                                </div>
                              )}
                              {(biz.contact_email || biz.contact_phone) && (
                                <div>
                                  <dt className="inline font-semibold text-fg-secondary">
                                    {copy.contactLabel}:{' '}
                                  </dt>
                                  <dd className="m-[0px] inline text-fg-primary">
                                    {[biz.contact_email, biz.contact_phone]
                                      .filter(Boolean)
                                      .join(' - ')}
                                  </dd>
                                </div>
                              )}
                              {biz.tax_id && (
                                <div>
                                  <dt className="inline font-semibold text-fg-secondary">
                                    {copy.taxIdLabel}:{' '}
                                  </dt>
                                  <dd className="rate-mono m-[0px] inline text-fg-primary">
                                    {biz.tax_id}
                                  </dd>
                                </div>
                              )}
                              <div>
                                <dt className="inline font-semibold text-fg-secondary">
                                  {copy.createdAtLabel}:{' '}
                                </dt>
                                <dd className="m-[0px] inline text-fg-primary">
                                  {formatTimestamp(biz.created_at, locale)}
                                </dd>
                              </div>
                            </dl>

                            {biz.description && (
                              <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
                                {biz.description}
                              </p>
                            )}

                            <div className="flex flex-wrap items-center gap-[8px]">
                              {biz.verification_status !== 'verified' && (
                                <>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="success"
                                    disabled={isBusy}
                                    onClick={() =>
                                      void handleModerateBusiness(
                                        biz,
                                        'verified',
                                        Boolean(biz.primary_domain)
                                      )
                                    }
                                  >
                                    <BsPatchCheck aria-hidden="true" />
                                    <span>
                                      {isBusy
                                        ? copy.workingButton
                                        : copy.verifyBusinessWithDomainButton}
                                    </span>
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    disabled={isBusy}
                                    onClick={() =>
                                      void handleModerateBusiness(
                                        biz,
                                        'verified',
                                        false
                                      )
                                    }
                                  >
                                    <span>{copy.verifyBusinessButton}</span>
                                  </Button>
                                </>
                              )}
                              {biz.verification_status !== 'suspended' && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="warning"
                                  disabled={isBusy}
                                  onClick={() =>
                                    void handleModerateBusiness(
                                      biz,
                                      'suspended',
                                      false
                                    )
                                  }
                                >
                                  <span>{copy.suspendBusinessButton}</span>
                                </Button>
                              )}
                              {biz.verification_status !== 'revoked' && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline-primary"
                                  disabled={isBusy}
                                  onClick={() =>
                                    void handleModerateBusiness(
                                      biz,
                                      'revoked',
                                      false
                                    )
                                  }
                                >
                                  <BsXCircle aria-hidden="true" />
                                  <span>{copy.revokeButton}</span>
                                </Button>
                              )}
                            </div>
                          </CardContent>
                        </Card>
                      );
                    })}
                  </div>
                )}
              </>
            ) : (
              <>
                <div className="mb-[16px] flex flex-wrap items-center justify-between gap-[10px]">
                  <div
                    className="flex flex-wrap items-center gap-[8px]"
                    data-testid="business-listing-status-filters"
                  >
                    {BUSINESS_LISTING_STATUS_FILTERS.map((statusKey) => (
                      <Button
                        key={statusKey}
                        type="button"
                        size="sm"
                        variant={
                          businessListingFilter === statusKey
                            ? 'primary'
                            : 'outline'
                        }
                        aria-pressed={businessListingFilter === statusKey}
                        onClick={() =>
                          handleSelectBusinessListingFilter(statusKey)
                        }
                      >
                        {businessLabels.listingStatuses[statusKey]}
                      </Button>
                    ))}
                  </div>
                  <Badge variant="secondary">
                    {copy.countLabel(adminBusinessListings.length)}
                  </Badge>
                </div>

                {loadingBusinessListings ? (
                  <Card>
                    <CardContent className="py-[32px] text-center text-[14px] text-fg-secondary">
                      {copy.loadingQueue}
                    </CardContent>
                  </Card>
                ) : adminBusinessListings.length === 0 ? (
                  <Card>
                    <CardContent className="py-[32px] text-center text-[14px] text-fg-secondary">
                      {copy.emptyBusinessListings}
                    </CardContent>
                  </Card>
                ) : (
                  <div className="flex flex-col gap-[14px]">
                    {adminBusinessListings.map((listing) => {
                      const isBusy = businessListingBusyId === listing.id;
                      return (
                        <Card
                          key={listing.id}
                          data-testid={`admin-listing-row-${listing.id}`}
                        >
                          <CardContent className="flex flex-col gap-[12px]">
                            <div className="flex flex-wrap items-center justify-between gap-[8px]">
                              <div className="flex flex-wrap items-center gap-[6px]">
                                <Badge
                                  variant={listingStatusBadgeVariant(
                                    listing.status
                                  )}
                                >
                                  {
                                    businessLabels.listingStatuses[
                                      listing.status
                                    ]
                                  }
                                </Badge>
                                <Badge variant="brand">
                                  {
                                    businessLabels.relationshipRoles[
                                      listing.relationship_role
                                    ]
                                  }
                                </Badge>
                                <Badge variant="secondary">
                                  {
                                    businessLabels.listingKinds[
                                      listing.listing_kind
                                    ]
                                  }
                                </Badge>
                              </div>
                              <span className="text-[13px] font-semibold text-fg-secondary">
                                {listing.business_name ?? listing.business_id}
                                {listing.business_domain
                                  ? ` (${listing.business_domain})`
                                  : ''}
                              </span>
                            </div>

                            <h3 className="m-[0px]! text-[15px]! font-bold! text-fg-primary!">
                              {listing.title}
                            </h3>

                            {listing.summary && (
                              <p className="m-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
                                {listing.summary}
                              </p>
                            )}

                            <dl className="m-[0px] grid grid-cols-1 gap-x-[16px] gap-y-[6px] text-[12px] sm:grid-cols-2">
                              {listing.item_id && (
                                <div className="min-w-0 break-all">
                                  <dt className="inline font-semibold text-fg-secondary">
                                    {copy.itemIdLabel}:{' '}
                                  </dt>
                                  <dd className="rate-mono m-[0px] inline text-fg-primary">
                                    {listing.item_id}
                                  </dd>
                                </div>
                              )}
                              <div>
                                <dt className="inline font-semibold text-fg-secondary">
                                  {copy.createdAtLabel}:{' '}
                                </dt>
                                <dd className="m-[0px] inline text-fg-primary">
                                  {formatTimestamp(listing.created_at, locale)}
                                </dd>
                              </div>
                            </dl>

                            <div className="grid grid-cols-1 gap-[8px] sm:grid-cols-2">
                              <Input
                                type="text"
                                aria-label={copy.optionalLinkItemIdLabel}
                                placeholder={copy.optionalLinkItemIdPlaceholder}
                                value={
                                  businessListingItemIds[listing.id] ??
                                  listing.item_id ??
                                  ''
                                }
                                onChange={(event) =>
                                  setBusinessListingItemIds((prev) => ({
                                    ...prev,
                                    [listing.id]: event.target.value,
                                  }))
                                }
                                disabled={isBusy}
                                className="h-9 text-[13px]"
                              />
                              <Input
                                type="text"
                                maxLength={1000}
                                aria-label={copy.reviewNoteLabel}
                                placeholder={copy.listingNotePlaceholder}
                                value={businessListingNotes[listing.id] ?? ''}
                                onChange={(event) =>
                                  setBusinessListingNotes((prev) => ({
                                    ...prev,
                                    [listing.id]: event.target.value,
                                  }))
                                }
                                disabled={isBusy}
                                className="h-9 text-[13px]"
                              />
                            </div>

                            <div className="flex flex-wrap items-center gap-[8px]">
                              {listing.status !== 'approved' && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="success"
                                  disabled={isBusy}
                                  onClick={() =>
                                    void handleModerateBusinessListing(
                                      listing,
                                      'approved'
                                    )
                                  }
                                >
                                  <BsCheckCircle aria-hidden="true" />
                                  <span>
                                    {isBusy
                                      ? copy.workingButton
                                      : copy.approveListingButton}
                                  </span>
                                </Button>
                              )}
                              {listing.status !== 'rejected' && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="warning"
                                  disabled={isBusy}
                                  onClick={() =>
                                    void handleModerateBusinessListing(
                                      listing,
                                      'rejected'
                                    )
                                  }
                                >
                                  <BsXCircle aria-hidden="true" />
                                  <span>{copy.rejectButton}</span>
                                </Button>
                              )}
                              {listing.status !== 'archived' && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline-primary"
                                  disabled={isBusy}
                                  onClick={() =>
                                    void handleModerateBusinessListing(
                                      listing,
                                      'archived'
                                    )
                                  }
                                >
                                  <span>{copy.archiveListingButton}</span>
                                </Button>
                              )}
                            </div>
                          </CardContent>
                        </Card>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </TabsContent>
        </div>
      )}

      {/* Full-size place photo preview modal */}
      <Dialog
        open={previewPhoto !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setPreviewPhoto(null);
        }}
        className="w-[min(820px,calc(100vw-2rem))]"
        data-testid="moderation-photo-preview-dialog"
      >
        <DialogHeader className="flex-row items-start justify-between gap-[12px]">
          <div className="min-w-0">
            <DialogTitle>{copy.previewTitle}</DialogTitle>
            {previewPhoto && (
              <DialogDescription>
                {previewPhoto.uploader_display_name} ({previewPhoto.width} x{' '}
                {previewPhoto.height})
              </DialogDescription>
            )}
          </div>
          <DialogClose aria-label={copy.closeLabel}>
            <BsX aria-hidden="true" size={20} />
          </DialogClose>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-[20px] py-[16px]">
          {previewPhoto && isSafeImageUrl(previewPhoto.url) && (
            <img
              src={previewPhoto.url}
              alt={`${previewPhoto.uploader_display_name} - ${previewPhoto.place_id}`}
              className="mx-auto max-h-[65dvh] w-auto max-w-full rounded-[10px] border-[1px] border-solid border-border-subtle object-contain"
            />
          )}
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setPreviewPhoto(null)}
          >
            {copy.closeLabel}
          </Button>
        </DialogFooter>
      </Dialog>

      {/* Permanent photo delete confirmation modal */}
      <Dialog
        open={confirmDeletePhoto !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setConfirmDeletePhoto(null);
        }}
        data-testid="moderation-delete-photo-dialog"
      >
        <DialogHeader className="flex-row items-start justify-between gap-[12px]">
          <div className="min-w-0">
            <DialogTitle>{copy.deleteDialogTitle}</DialogTitle>
            <DialogDescription>
              {copy.deleteDialogDescription}
            </DialogDescription>
          </div>
          <DialogClose aria-label={copy.closeLabel}>
            <BsX aria-hidden="true" size={20} />
          </DialogClose>
        </DialogHeader>
        {confirmDeletePhoto && (
          <div className="min-h-0 flex-1 overflow-y-auto px-[20px] py-[14px] text-[13px] text-fg-secondary">
            <div className="rate-mono break-all text-fg-primary">
              {confirmDeletePhoto.id}
            </div>
          </div>
        )}
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            autoFocus
            onClick={() => setConfirmDeletePhoto(null)}
          >
            {copy.cancelLabel}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            disabled={
              !confirmDeletePhoto || photoBusyId === confirmDeletePhoto.id
            }
            onClick={() => {
              if (confirmDeletePhoto) {
                void handlePhotoAction(confirmDeletePhoto, 'delete');
              }
            }}
          >
            <BsTrash aria-hidden="true" />
            <span>
              {confirmDeletePhoto && photoBusyId === confirmDeletePhoto.id
                ? copy.workingButton
                : copy.deleteConfirmButton}
            </span>
          </Button>
        </DialogFooter>
      </Dialog>

      {/* Owner claim revoke confirmation modal */}
      <Dialog
        open={confirmRevokeClaim !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setConfirmRevokeClaim(null);
            setRevokeReasonInput('');
          }
        }}
        data-testid="moderation-revoke-claim-dialog"
      >
        <DialogHeader className="flex-row items-start justify-between gap-[12px]">
          <div className="min-w-0">
            <DialogTitle>{copy.revokeDialogTitle}</DialogTitle>
            <DialogDescription>
              {copy.revokeDialogDescription}
            </DialogDescription>
          </div>
          <DialogClose aria-label={copy.closeLabel}>
            <BsX aria-hidden="true" size={20} />
          </DialogClose>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-[20px] py-[16px]">
          {confirmRevokeClaim && (
            <p className="mt-[0px]! mb-[12px]! text-[13px]! font-semibold text-fg-primary!">
              {confirmRevokeClaim.business_email ?? confirmRevokeClaim.item_id}
            </p>
          )}
          <label
            htmlFor={`${idPrefix}-revoke-reason`}
            className="mb-[6px] block text-[13px] font-medium text-fg-primary"
          >
            {copy.revokeReasonLabel}
          </label>
          <Input
            id={`${idPrefix}-revoke-reason`}
            type="text"
            maxLength={500}
            value={revokeReasonInput}
            onChange={(event) => setRevokeReasonInput(event.target.value)}
            placeholder={copy.revokeReasonPlaceholder}
          />
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            autoFocus
            onClick={() => {
              setConfirmRevokeClaim(null);
              setRevokeReasonInput('');
            }}
          >
            {copy.cancelLabel}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            disabled={
              !confirmRevokeClaim || claimBusyId === confirmRevokeClaim.id
            }
            onClick={() => {
              if (confirmRevokeClaim) {
                void handleClaimAction(
                  confirmRevokeClaim,
                  'revoked',
                  revokeReasonInput
                );
              }
            }}
          >
            <BsXCircle aria-hidden="true" />
            <span>
              {confirmRevokeClaim && claimBusyId === confirmRevokeClaim.id
                ? copy.workingButton
                : copy.revokeConfirmButton}
            </span>
          </Button>
        </DialogFooter>
      </Dialog>
    </section>
  );
}
