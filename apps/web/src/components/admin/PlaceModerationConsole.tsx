'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  BsArrowClockwise,
  BsCheckCircle,
  BsExclamationTriangle,
  BsImage,
  BsLock,
  BsPatchCheck,
  BsShieldLock,
  BsTrash,
  BsX,
  BsXCircle,
} from 'react-icons/bs';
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

const SESSION_STORAGE_KEY = 'rate.admin.moderation.secret.v1';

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

type ActiveTab = 'photos' | 'claims';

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
  readonly rememberLabel: string;
  readonly rememberHint: string;
  readonly unlockButton: string;
  readonly unlockingButton: string;
  readonly lockSessionButton: string;
  readonly refreshButton: string;
  readonly refreshingButton: string;
  readonly tabPhotos: string;
  readonly tabClaims: string;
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
    rememberLabel: 'Ghi nhớ trong phiên tab hiện tại (sessionStorage)',
    rememberHint:
      'Mặc định tắt. Khi bật, mã sẽ tự xóa khi đóng tab hoặc khi bấm Khóa phiên.',
    unlockButton: 'Mở khóa bảng kiểm duyệt',
    unlockingButton: 'Đang xác thực...',
    lockSessionButton: 'Khóa phiên',
    refreshButton: 'Làm mới',
    refreshingButton: 'Đang tải...',
    tabPhotos: 'Ảnh địa điểm',
    tabClaims: 'Xác minh chủ địa điểm',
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
    rememberLabel: 'Remember in current browser tab (sessionStorage)',
    rememberHint:
      'Off by default. When checked, the secret is cleared when the tab closes or when you click Lock Session.',
    unlockButton: 'Unlock Console',
    unlockingButton: 'Verifying...',
    lockSessionButton: 'Lock Session',
    refreshButton: 'Refresh',
    refreshingButton: 'Loading...',
    tabPhotos: 'Place Photos',
    tabClaims: 'Owner Claims',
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
    rememberLabel: 'Zapamatovat v aktuální kartě prohlížeče (sessionStorage)',
    rememberHint:
      'Ve výchozím stavu vypnuto. Při zapnutí se klíč smaže po zavření karty nebo kliknutí na Zamknout relaci.',
    unlockButton: 'Odemknout konzoli',
    unlockingButton: 'Ověřování...',
    lockSessionButton: 'Zamknout relaci',
    refreshButton: 'Obnovit',
    refreshingButton: 'Načítání...',
    tabPhotos: 'Fotky míst',
    tabClaims: 'Žádosti majitelů',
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

function readStoredSessionSecret(): string {
  if (typeof window === 'undefined') return '';
  try {
    return window.sessionStorage.getItem(SESSION_STORAGE_KEY)?.trim() ?? '';
  } catch {
    return '';
  }
}

function writeStoredSessionSecret(secret: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(SESSION_STORAGE_KEY, secret);
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

function clearStoredSessionSecret(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage restrictions.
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
  const idPrefix = useId();
  const photosTabRef = useRef<HTMLButtonElement | null>(null);
  const claimsTabRef = useRef<HTMLButtonElement | null>(null);

  const [secretInput, setSecretInput] = useState('');
  const [rememberInTab, setRememberInTab] = useState(false);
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

  const lockWithError = useCallback((message: string | null) => {
    clearStoredSessionSecret();
    setActiveSecret(null);
    setPhotos([]);
    setClaims([]);
    setPreviewPhoto(null);
    setConfirmDeletePhoto(null);
    setConfirmRevokeClaim(null);
    setRevokeReasonInput('');
    setAuthError(message);
  }, []);

  const handleLockSession = useCallback(() => {
    lockWithError(null);
    setSecretInput('');
    setRememberInTab(false);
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

  const unlockWithSecret = useCallback(
    async (candidateSecret: string, persistInSession: boolean) => {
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
        ]);
        if (photosOk && claimsOk) {
          setActiveSecret(cleaned);
          setSecretInput('');
          if (persistInSession) {
            writeStoredSessionSecret(cleaned);
          } else {
            clearStoredSessionSecret();
          }
        }
      } finally {
        setUnlocking(false);
      }
    },
    [
      claimFilter,
      copy.secretRequiredError,
      fetchClaimsQueue,
      fetchPhotosQueue,
      photoFilter,
    ]
  );

  useEffect(() => {
    const stored = readStoredSessionSecret();
    if (!stored) return;
    setRememberInTab(true);
    void unlockWithSecret(stored, true);
    // Only auto-restore on initial mount when user opted into sessionStorage.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleUnlockSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (unlocking) return;
    void unlockWithSecret(secretInput, rememberInTab);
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

  const handleRefreshActive = () => {
    if (!activeSecret) return;
    setStatusNotice(null);
    if (activeTab === 'photos') {
      void fetchPhotosQueue(activeSecret, photoFilter);
    } else {
      void fetchClaimsQueue(activeSecret, claimFilter);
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
    if (
      event.key !== 'ArrowLeft' &&
      event.key !== 'ArrowRight' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }
    event.preventDefault();
    const nextTab: ActiveTab =
      event.key === 'Home'
        ? 'photos'
        : event.key === 'End'
          ? 'claims'
          : activeTab === 'photos'
            ? 'claims'
            : 'photos';
    setActiveTab(nextTab);
    if (nextTab === 'photos') {
      photosTabRef.current?.focus();
    } else {
      claimsTabRef.current?.focus();
    }
  };

  const photosTabId = `${idPrefix}-tab-photos`;
  const claimsTabId = `${idPrefix}-tab-claims`;
  const photosPanelId = `${idPrefix}-panel-photos`;
  const claimsPanelId = `${idPrefix}-panel-claims`;
  const isLoadingActive =
    activeTab === 'photos' ? loadingPhotos : loadingClaims;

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

              <div className="flex items-start gap-[8px] text-[13px] text-fg-primary">
                <input
                  id={`${idPrefix}-remember`}
                  type="checkbox"
                  checked={rememberInTab}
                  onChange={(event) => setRememberInTab(event.target.checked)}
                  disabled={unlocking}
                  className="mt-[3px]"
                  data-testid="moderation-remember-checkbox"
                />
                <label
                  htmlFor={`${idPrefix}-remember`}
                  className="flex cursor-pointer flex-col gap-[2px]"
                >
                  <span className="font-medium text-fg-primary">
                    {copy.rememberLabel}
                  </span>
                  <span className="text-[12px] text-fg-secondary">
                    {copy.rememberHint}
                  </span>
                </label>
              </div>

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
                              alt={`${photo.uploader_display_name} - ${photo.place_id}`}
                              loading="lazy"
                              className="h-full w-full object-cover"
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
