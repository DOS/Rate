'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { IntentLink } from '@/components/elementary/IntentLink';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  MAX_EXTERNAL_HTTP_URL_CODE_POINTS,
  safeExternalHttpUrl,
} from '@/lib/client-guards';
import { REVIEW_IMAGES_MAX } from '@/lib/rate-domain-shell';
import type { PlacePhotoItem } from '@/lib/place-photo-urls';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

const MAX_UPLOAD_BYTES = 5_242_880;
const ACCEPTED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const REPORT_REASONS = [
  'inappropriate',
  'wrong_place',
  'copyright',
  'privacy',
  'spam',
] as const;
type ReportReason = (typeof REPORT_REASONS)[number];

const CLAIM_METHODS = ['domain_email', 'dns_txt', 'manual_docs'] as const;
type ClaimMethod = (typeof CLAIM_METHODS)[number];

interface PlaceClaimSummary {
  readonly id: string;
  readonly business_email: string | null;
  readonly verification_method: string;
  readonly status: 'pending' | 'verified' | 'rejected' | 'revoked';
  readonly created_at: string;
}

interface PlaceClaimState {
  readonly has_verified_owner: boolean;
  readonly is_verified_owner: boolean;
  readonly website_host: string | null;
  readonly my_claim: PlaceClaimSummary | null;
}

export interface PlacePhotoGallerySectionProps {
  readonly placeId: string;
  readonly placeName: string;
  readonly locale: string;
  readonly initialPhotos: readonly PlacePhotoItem[];
  readonly initialOwnPhotoCount: number;
}

interface GalleryCopy {
  eyebrow: string;
  heading: string;
  photoCount: (n: number) => string;
  emptyState: string;
  ownerBadge: string;
  primaryBadge: string;
  photoBy: (name: string) => string;
  reportButton: string;
  deleteButton: string;
  deletingButton: string;
  setPrimaryButton: string;
  settingPrimaryButton: string;
  myPendingHeading: string;
  statusPending: string;
  statusRejected: string;
  uploadHeading: string;
  uploadHint: string;
  selectFilesLabel: string;
  selectedCount: (n: number) => string;
  uploadSourceLegend: string;
  uploadSourceOwner: string;
  uploadSourceReview: string;
  rightsLabel: string;
  moderationNote: string;
  ownerModerationNote: string;
  uploadSubmit: string;
  uploadingSubmit: string;
  uploadSuccess: (n: number) => string;
  ownerUploadSuccess: (n: number) => string;
  signInRequired: string;
  signInLink: string;
  maxFilesError: string;
  invalidFileError: string;
  genericError: string;
  reportModalTitle: string;
  reportModalDescription: string;
  reportReasonLegend: string;
  reportNoteLabel: string;
  reportNotePlaceholder: string;
  reportSubmit: string;
  reportSubmitting: string;
  reportSuccess: string;
  reportAlreadyReported: string;
  closeLabel: string;
  reasons: Record<ReportReason, string>;
  claimTrigger: string;
  claimVerifiedPill: string;
  claimPendingPill: string;
  claimModalTitle: string;
  claimModalDescription: string;
  claimMethodLegend: string;
  claimMethodLabels: Record<ClaimMethod, string>;
  claimMethodHints: Record<ClaimMethod, (host: string | null) => string>;
  claimEmailLabel: string;
  claimEmailPlaceholder: (host: string | null) => string;
  claimNoteLabel: string;
  claimNotePlaceholder: string;
  claimSubmit: string;
  claimSubmitting: string;
  claimSuccess: string;
  claimSignInRequired: string;
  claimDnsHeading: string;
  claimDnsInstructions: (host: string | null) => string;
  claimAuthExpiredNotice: string;
  claimVerifyDnsButton: string;
  claimVerifyingDnsButton: string;
  claimDnsVerifiedSuccess: string;
  claimDnsNotVerified: string;
}

const COPY_BY_LOCALE: Record<'vi' | 'en' | 'cs', GalleryCopy> = {
  vi: {
    eyebrow: 'Hình ảnh thực tế',
    heading: 'Ảnh từ người dùng và chủ địa điểm',
    photoCount: (n) => `${n} ảnh`,
    emptyState:
      'Chưa có ảnh nào được duyệt cho địa điểm này. Hãy là người đầu tiên chia sẻ ảnh thực tế.',
    ownerBadge: 'Chủ địa điểm',
    primaryBadge: 'Ảnh chính',
    photoBy: (name) => `Ảnh bởi ${name}`,
    reportButton: 'Báo cáo',
    deleteButton: 'Xóa',
    deletingButton: 'Đang xóa...',
    setPrimaryButton: 'Đặt làm ảnh đại diện',
    settingPrimaryButton: 'Đang cập nhật...',
    myPendingHeading: 'Ảnh của bạn đang chờ duyệt',
    statusPending: 'Chờ duyệt',
    statusRejected: 'Từ chối',
    uploadHeading: 'Thêm ảnh thực tế',
    uploadHint:
      'Tối đa 6 ảnh mỗi lần (JPEG, PNG, WebP, tối đa 5 MB/ảnh). Dữ liệu vị trí GPS và EXIF sẽ được xóa tự động.',
    selectFilesLabel: 'Chọn ảnh (JPEG, PNG, WebP)',
    selectedCount: (n) => `Đã chọn ${n} ảnh`,
    uploadSourceLegend: 'Vai trò tải ảnh',
    uploadSourceOwner: 'Chủ địa điểm (hiển thị ngay)',
    uploadSourceReview: 'Người đánh giá (chờ duyệt)',
    rightsLabel:
      'Tôi xác nhận mình là tác giả hoặc có quyền sử dụng các ảnh này và đồng ý cho Rate hiển thị công khai.',
    moderationNote:
      'Ảnh từ người đánh giá sẽ ở trạng thái chờ kiểm duyệt trước khi hiển thị công khai.',
    ownerModerationNote:
      'Ảnh do chủ địa điểm đã xác minh tải lên sẽ được hiển thị công khai ngay lập tức.',
    uploadSubmit: 'Tải ảnh lên',
    uploadingSubmit: 'Đang tải lên...',
    uploadSuccess: (n) =>
      `Đã tải lên ${n} ảnh thành công. Ảnh đang chờ kiểm duyệt trước khi hiển thị công khai.`,
    ownerUploadSuccess: (n) =>
      `Đã tải lên ${n} ảnh chủ địa điểm thành công và hiển thị công khai ngay.`,
    signInRequired: 'Vui lòng đăng nhập để tải ảnh lên hoặc báo cáo ảnh.',
    signInLink: 'Đăng nhập',
    maxFilesError: `Chỉ được chọn tối đa ${REVIEW_IMAGES_MAX} ảnh mỗi lần.`,
    invalidFileError:
      'Chỉ chấp nhận ảnh JPEG, PNG hoặc WebP với dung lượng tối đa 5 MB.',
    genericError: 'Không thể hoàn tất yêu cầu. Vui lòng thử lại.',
    reportModalTitle: 'Báo cáo ảnh địa điểm',
    reportModalDescription:
      'Cho chúng tôi biết lý do ảnh này không phù hợp với địa điểm.',
    reportReasonLegend: 'Chọn lý do báo cáo',
    reportNoteLabel: 'Ghi chú thêm (không bắt buộc, tối đa 280 ký tự)',
    reportNotePlaceholder: 'Mô tả ngắn gọn vấn đề...',
    reportSubmit: 'Gửi báo cáo',
    reportSubmitting: 'Đang gửi...',
    reportSuccess: 'Đã gửi báo cáo. Cảm ơn bạn đã đóng góp.',
    reportAlreadyReported: 'Bạn đã báo cáo ảnh này trước đó.',
    closeLabel: 'Đóng',
    reasons: {
      inappropriate: 'Nội dung không phù hợp',
      wrong_place: 'Không đúng địa điểm này',
      copyright: 'Vi phạm bản quyền',
      privacy: 'Lộ thông tin cá nhân / quyền riêng tư',
      spam: 'Quảng cáo / spam',
    },
    claimTrigger: 'Chủ địa điểm? Xác minh quyền sở hữu',
    claimVerifiedPill: 'Chủ địa điểm đã xác minh',
    claimPendingPill: 'Yêu cầu xác minh đang chờ duyệt',
    claimModalTitle: 'Xác minh quyền sở hữu địa điểm',
    claimModalDescription:
      'Gửi yêu cầu xác minh để đăng ảnh chính thức và chọn ảnh đại diện cho địa điểm này.',
    claimMethodLegend: 'Phương thức xác minh',
    claimMethodLabels: {
      domain_email: 'Email theo tên miền website',
      dns_txt: 'Bản ghi DNS TXT',
      manual_docs: 'Hồ sơ xác minh thủ công',
    },
    claimMethodHints: {
      domain_email: (host) =>
        host
          ? `Sử dụng email thuộc tên miền ${host}.`
          : 'Địa điểm chưa có website, hãy chọn DNS TXT hoặc hồ sơ thủ công.',
      dns_txt: (host) =>
        host
          ? `Thêm bản ghi TXT được cấp vào DNS của tên miền ${host}.`
          : 'Thêm bản ghi TXT được cấp vào DNS tên miền doanh nghiệp của bạn.',
      manual_docs: () =>
        'Đội ngũ kiểm duyệt sẽ liên hệ qua email doanh nghiệp để xác nhận giấy tờ.',
    },
    claimEmailLabel: 'Email doanh nghiệp',
    claimEmailPlaceholder: (host) =>
      host ? `owner@${host}` : 'owner@domain.vn',
    claimNoteLabel: 'Ghi chú bổ sung (không bắt buộc, tối đa 500 ký tự)',
    claimNotePlaceholder:
      'Ví dụ: vai trò của bạn, số điện thoại liên hệ hoặc đường dẫn trang chính thức...',
    claimSubmit: 'Gửi yêu cầu xác minh',
    claimSubmitting: 'Đang gửi...',
    claimSuccess:
      'Đã gửi yêu cầu xác minh quyền sở hữu. Yêu cầu của bạn đang chờ xét duyệt.',
    claimSignInRequired:
      'Vui lòng đăng nhập để gửi yêu cầu xác minh quyền sở hữu địa điểm.',
    claimDnsHeading: 'Bản ghi DNS TXT của bạn (chỉ hiển thị một lần)',
    claimDnsInstructions: (host) =>
      host
        ? `Hãy thêm bản ghi TXT dưới đây vào cấu hình DNS của ${host} và giữ nguyên cho đến khi quá trình xác minh hoàn tất.`
        : 'Hãy thêm bản ghi TXT dưới đây vào cấu hình DNS tên miền của bạn và giữ nguyên cho đến khi quá trình xác minh hoàn tất.',
    claimAuthExpiredNotice:
      'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại để xem trạng thái quyền sở hữu địa điểm.',
    claimVerifyDnsButton: 'Kiểm tra DNS TXT ngay',
    claimVerifyingDnsButton: 'Đang kiểm tra DNS...',
    claimDnsVerifiedSuccess:
      'Đã xác minh bản ghi DNS TXT thành công! Bạn đã là chủ địa điểm được xác minh.',
    claimDnsNotVerified:
      'Chưa tìm thấy bản ghi DNS TXT khớp. Vui lòng kiểm tra lại cấu hình DNS và thử lại sau vài phút.',
  },
  en: {
    eyebrow: 'Community & owner photos',
    heading: 'Photos for this place',
    photoCount: (n) => `${n} ${n === 1 ? 'photo' : 'photos'}`,
    emptyState:
      'No approved photos yet for this place. Be the first to share a real photo.',
    ownerBadge: 'Verified owner',
    primaryBadge: 'Primary',
    photoBy: (name) => `Photo by ${name}`,
    reportButton: 'Report',
    deleteButton: 'Delete',
    deletingButton: 'Deleting...',
    setPrimaryButton: 'Set as primary',
    settingPrimaryButton: 'Updating...',
    myPendingHeading: 'Your pending or rejected uploads',
    statusPending: 'Pending review',
    statusRejected: 'Rejected',
    uploadHeading: 'Upload photos',
    uploadHint:
      'Up to 6 photos at once (JPEG, PNG, or WebP, max 5 MB each). EXIF and GPS metadata are stripped automatically.',
    selectFilesLabel: 'Choose photos (JPEG, PNG, WebP)',
    selectedCount: (n) => `${n} ${n === 1 ? 'file' : 'files'} selected`,
    uploadSourceLegend: 'Upload as',
    uploadSourceOwner: 'Verified owner (published immediately)',
    uploadSourceReview: 'Reviewer (pending moderation)',
    rightsLabel:
      'I confirm that I hold the rights to these photos and grant Rate permission to display them publicly.',
    moderationNote:
      'Reviewer uploads enter a pending moderation queue before appearing publicly.',
    ownerModerationNote:
      'Verified owner uploads are published immediately without waiting for moderation.',
    uploadSubmit: 'Upload photos',
    uploadingSubmit: 'Uploading...',
    uploadSuccess: (n) =>
      `Uploaded ${n} ${n === 1 ? 'photo' : 'photos'}. Reviewer uploads will appear publicly after moderation.`,
    ownerUploadSuccess: (n) =>
      `Uploaded ${n} owner ${n === 1 ? 'photo' : 'photos'} and published immediately.`,
    signInRequired: 'Please sign in to upload or report place photos.',
    signInLink: 'Sign in',
    maxFilesError: `You can upload at most ${REVIEW_IMAGES_MAX} photos at a time.`,
    invalidFileError:
      'Only JPEG, PNG, or WebP images up to 5 MB each are accepted.',
    genericError: 'Could not complete your request. Please try again.',
    reportModalTitle: 'Report place photo',
    reportModalDescription:
      'Tell us why this photo does not belong on this place page.',
    reportReasonLegend: 'Select a reason',
    reportNoteLabel: 'Additional note (optional, max 280 characters)',
    reportNotePlaceholder: 'Briefly describe the issue...',
    reportSubmit: 'Submit report',
    reportSubmitting: 'Submitting...',
    reportSuccess:
      'Report submitted. Thank you for helping keep Rate accurate.',
    reportAlreadyReported: 'You have already reported this photo.',
    closeLabel: 'Close',
    reasons: {
      inappropriate: 'Inappropriate content',
      wrong_place: 'Wrong place or location',
      copyright: 'Copyright infringement',
      privacy: 'Privacy concern',
      spam: 'Spam or promotion',
    },
    claimTrigger: 'Own this place? Verify ownership',
    claimVerifiedPill: 'Verified owner',
    claimPendingPill: 'Ownership claim pending',
    claimModalTitle: 'Verify place ownership',
    claimModalDescription:
      'Submit an ownership claim to upload official owner photos and choose the primary cover photo.',
    claimMethodLegend: 'Verification method',
    claimMethodLabels: {
      domain_email: 'Domain email',
      dns_txt: 'DNS TXT record',
      manual_docs: 'Manual documents',
    },
    claimMethodHints: {
      domain_email: (host) =>
        host
          ? `Use an email address on ${host}.`
          : 'No website is on file for this place; choose DNS TXT or manual documents.',
      dns_txt: (host) =>
        host
          ? `Add the generated TXT record to DNS for ${host}.`
          : 'Add the generated TXT record to your business domain DNS.',
      manual_docs: () =>
        'Our review team will follow up via your business email to verify documentation.',
    },
    claimEmailLabel: 'Business email',
    claimEmailPlaceholder: (host) =>
      host ? `owner@${host}` : 'owner@example.com',
    claimNoteLabel: 'Evidence note (optional, max 500 characters)',
    claimNotePlaceholder:
      'Share your role, contact phone, or link to an official business listing...',
    claimSubmit: 'Submit claim',
    claimSubmitting: 'Submitting...',
    claimSuccess:
      'Ownership claim submitted. Your request is now pending review.',
    claimSignInRequired: 'Please sign in to submit a place ownership claim.',
    claimDnsHeading: 'Your DNS TXT record (shown once)',
    claimDnsInstructions: (host) =>
      host
        ? `Add the TXT record below to DNS for ${host} and keep it in place until verification completes.`
        : 'Add the TXT record below to your domain DNS and keep it in place until verification completes.',
    claimAuthExpiredNotice:
      'Your session has expired. Please sign in again to check your place ownership status.',
    claimVerifyDnsButton: 'Verify DNS TXT now',
    claimVerifyingDnsButton: 'Checking DNS...',
    claimDnsVerifiedSuccess:
      'DNS TXT record verified! You are now the verified owner of this place.',
    claimDnsNotVerified:
      'Matching DNS TXT record was not found yet. Confirm your DNS record is published and try again shortly.',
  },
  cs: {
    eyebrow: 'Fotky komunity a majitele',
    heading: 'Fotky tohoto místa',
    photoCount: (n) => `${n} fotek`,
    emptyState:
      'Pro toto místo zatím nejsou schválené fotky. Nahrajte první reálnou fotku.',
    ownerBadge: 'Ověřený majitel',
    primaryBadge: 'Hlavní',
    photoBy: (name) => `Autor: ${name}`,
    reportButton: 'Nahlásit',
    deleteButton: 'Smazat',
    deletingButton: 'Mazání...',
    setPrimaryButton: 'Nastavit jako hlavní',
    settingPrimaryButton: 'Aktualizace...',
    myPendingHeading: 'Vaše nahrané fotky čekající na schválení',
    statusPending: 'Čeká na schválení',
    statusRejected: 'Zamítnuto',
    uploadHeading: 'Nahrát fotky',
    uploadHint:
      'Až 6 fotek najednou (JPEG, PNG nebo WebP, max 5 MB). EXIF a GPS metadata jsou automaticky odstraněna.',
    selectFilesLabel: 'Vybrat fotky (JPEG, PNG, WebP)',
    selectedCount: (n) => `Vybráno souborů: ${n}`,
    uploadSourceLegend: 'Nahrát jako',
    uploadSourceOwner: 'Ověřený majitel (ihned veřejné)',
    uploadSourceReview: 'Recenzent (čeká na schválení)',
    rightsLabel:
      'Potvrzuji, že mám práva k těmto fotkám a uděluji Rate souhlas k jejich veřejnému zobrazení.',
    moderationNote:
      'Fotky od recenzentů čekají na schválení moderátora před veřejným zobrazením.',
    ownerModerationNote:
      'Fotky nahrané ověřeným majitelem se zobrazí veřejně okamžitě.',
    uploadSubmit: 'Nahrát fotky',
    uploadingSubmit: 'Nahrávání...',
    uploadSuccess: (n) =>
      `Nahráno ${n} fotek. Po schválení se zobrazí veřejně.`,
    ownerUploadSuccess: (n) =>
      `Nahráno ${n} fotek majitele. Jsou ihned veřejné.`,
    signInRequired: 'Pro nahrání nebo nahlášení fotek se prosím přihlaste.',
    signInLink: 'Přihlásit se',
    maxFilesError: `Najednou lze nahrát maximálně ${REVIEW_IMAGES_MAX} fotek.`,
    invalidFileError:
      'Povolené jsou pouze obrázky JPEG, PNG nebo WebP do velikosti 5 MB.',
    genericError: 'Požadavek se nepodařilo dokončit. Zkuste to prosím znovu.',
    reportModalTitle: 'Nahlásit fotku místa',
    reportModalDescription:
      'Napište nám, proč tato fotka nepatří na tuto stránku.',
    reportReasonLegend: 'Vyberte důvod',
    reportNoteLabel: 'Poznámka (volitelné, max 280 znaků)',
    reportNotePlaceholder: 'Stručně popište problém...',
    reportSubmit: 'Odeslat hlášení',
    reportSubmitting: 'Odesílání...',
    reportSuccess: 'Hlášení bylo odesláno. Děkujeme.',
    reportAlreadyReported: 'Tuto fotku jste již nahlásili.',
    closeLabel: 'Zavřít',
    reasons: {
      inappropriate: 'Nevhodný obsah',
      wrong_place: 'Jiné místo',
      copyright: 'Porušení autorských práv',
      privacy: 'Soukromí / osobní údaje',
      spam: 'Spam nebo reklama',
    },
    claimTrigger: 'Vlastníte toto místo? Ověřit vlastnictví',
    claimVerifiedPill: 'Ověřený majitel',
    claimPendingPill: 'Žádost o ověření čeká na schválení',
    claimModalTitle: 'Ověření vlastnictví místa',
    claimModalDescription:
      'Odešlete žádost o ověření, abyste mohli nahrávat oficiální fotky majitele a nastavit hlavní fotku.',
    claimMethodLegend: 'Způsob ověření',
    claimMethodLabels: {
      domain_email: 'Firemní e-mail na doméně webu',
      dns_txt: 'DNS TXT záznam',
      manual_docs: 'Ruční ověření dokumentů',
    },
    claimMethodHints: {
      domain_email: (host) =>
        host
          ? `Použijte e-mailovou adresu na doméně ${host}.`
          : 'Místo nemá evidovaný web; zvolte DNS TXT nebo ruční ověření.',
      dns_txt: (host) =>
        host
          ? `Přidejte vygenerovaný TXT záznam do DNS pro ${host}.`
          : 'Přidejte vygenerovaný TXT záznam do DNS vaší domény.',
      manual_docs: () =>
        'Náš tým vás kontaktuje na firemním e-mailu pro doložení dokumentů.',
    },
    claimEmailLabel: 'Firemní e-mail',
    claimEmailPlaceholder: (host) =>
      host ? `majitel@${host}` : 'majitel@domena.cz',
    claimNoteLabel: 'Poznámka (volitelné, max 500 znaků)',
    claimNotePlaceholder:
      'Uveďte vaši roli, kontaktní telefon nebo odkaz na oficiální profil...',
    claimSubmit: 'Odeslat žádost',
    claimSubmitting: 'Odesílání...',
    claimSuccess:
      'Žádost o ověření vlastnictví byla odeslána a čeká na schválení.',
    claimSignInRequired:
      'Pro odeslání žádosti o ověření vlastnictví se prosím přihlaste.',
    claimDnsHeading: 'Váš DNS TXT záznam (zobrazen pouze jednou)',
    claimDnsInstructions: (host) =>
      host
        ? `Přidejte níže uvedený TXT záznam do DNS domény ${host} a ponechte jej aktivní do dokončení ověření.`
        : 'Přidejte níže uvedený TXT záznam do DNS vaší domény a ponechte jej aktivní do dokončení ověření.',
    claimAuthExpiredNotice:
      'Vaše relace vypršela. Přihlaste se prosím znovu pro zobrazení stavu vlastnictví místa.',
    claimVerifyDnsButton: 'Ověřit DNS TXT nyní',
    claimVerifyingDnsButton: 'Ověřování DNS...',
    claimDnsVerifiedSuccess:
      'DNS TXT záznam byl úspěšně ověřen! Nyní jste ověřeným majitelem tohoto místa.',
    claimDnsNotVerified:
      'Odpovídající DNS TXT záznam zatím nebyl nalezen. Zkontrolujte publikování v DNS a zkuste to znovu.',
  },
};

function resolveCopy(locale: string): GalleryCopy {
  if (locale === 'en') return COPY_BY_LOCALE.en;
  if (locale === 'cs') return COPY_BY_LOCALE.cs;
  return COPY_BY_LOCALE.vi;
}

const SAFE_RELATIVE_PHOTO_PATH_RE = /^\/(?!\/)[^\s\\]+$/;

function safePlacePhotoUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (HAS_LONE_SURROGATE_RE.test(raw) || HAS_CONTROL_CHAR_RE.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  if (
    trimmed.startsWith('/') &&
    trimmed.length <= MAX_EXTERNAL_HTTP_URL_CODE_POINTS &&
    SAFE_RELATIVE_PHOTO_PATH_RE.test(trimmed)
  ) {
    return trimmed;
  }
  return safeExternalHttpUrl(raw);
}

export default function PlacePhotoGallerySection({
  placeId,
  placeName,
  locale,
  initialPhotos,
  initialOwnPhotoCount,
}: PlacePhotoGallerySectionProps) {
  const copy = resolveCopy(locale);
  const formId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [photos, setPhotos] =
    useState<readonly PlacePhotoItem[]>(initialPhotos);
  const [ownPhotoCount, setOwnPhotoCount] =
    useState<number>(initialOwnPhotoCount);
  const [myPhotos, setMyPhotos] = useState<readonly PlacePhotoItem[]>([]);

  const [claimState, setClaimState] = useState<PlaceClaimState | null>(null);
  const [claimAuthExpired, setClaimAuthExpired] = useState(false);
  const [verifyingDns, setVerifyingDns] = useState(false);
  const [dnsVerifyFeedback, setDnsVerifyFeedback] = useState<{
    kind: 'success' | 'error' | 'auth';
    message: string;
  } | null>(null);
  const [uploadSource, setUploadSource] = useState<'review' | 'owner'>(
    'review'
  );
  const [settingPrimaryId, setSettingPrimaryId] = useState<string | null>(null);

  const [claimModalOpen, setClaimModalOpen] = useState(false);
  const [claimMethod, setClaimMethod] = useState<ClaimMethod>('domain_email');
  const [claimEmail, setClaimEmail] = useState('');
  const [claimNote, setClaimNote] = useState('');
  const [claimSubmitting, setClaimSubmitting] = useState(false);
  const [claimDnsRecord, setClaimDnsRecord] = useState<string | null>(null);
  const [claimFeedback, setClaimFeedback] = useState<{
    kind: 'success' | 'error' | 'auth';
    message: string;
  } | null>(null);

  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [rightsGranted, setRightsGranted] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error' | 'auth';
    message: string;
  } | null>(null);

  const [reportingPhoto, setReportingPhoto] = useState<PlacePhotoItem | null>(
    null
  );
  const [reportReason, setReportReason] = useState<ReportReason>('wrong_place');
  const [reportNote, setReportNote] = useState('');
  const [reportSubmitting, setReportSubmitting] = useState(false);
  const [reportFeedback, setReportFeedback] = useState<{
    kind: 'success' | 'error' | 'auth';
    message: string;
  } | null>(null);

  const isVerifiedOwner = claimState?.is_verified_owner === true;

  const refreshPhotos = useCallback(async () => {
    try {
      const res = await fetch(
        `/api/v1/rate/places/${encodeURIComponent(placeId)}/photos`,
        { credentials: 'include', redirect: 'error' }
      );
      if (!res.ok) return;
      const json = (await res.json()) as {
        ok?: boolean;
        data?: {
          photos?: PlacePhotoItem[];
          own_photo_count?: number;
          my_photos?: PlacePhotoItem[];
        };
      };
      if (json?.ok && json.data) {
        if (Array.isArray(json.data.photos)) {
          setPhotos(json.data.photos);
        }
        if (typeof json.data.own_photo_count === 'number') {
          setOwnPhotoCount(json.data.own_photo_count);
        }
        if (Array.isArray(json.data.my_photos)) {
          setMyPhotos(json.data.my_photos);
        }
      }
    } catch {
      // Fail open on background refresh.
    }
  }, [placeId]);

  const refreshClaimStatus = useCallback(async () => {
    try {
      const res = await fetch(
        `/api/v1/rate/places/${encodeURIComponent(placeId)}/claim`,
        { credentials: 'include', redirect: 'error' }
      );
      if (res.status === 401) {
        setClaimAuthExpired(true);
        setClaimState(null);
        return;
      }
      if (!res.ok) return;
      setClaimAuthExpired(false);
      const json = (await res.json()) as {
        ok?: boolean;
        data?: {
          has_verified_owner?: boolean;
          is_verified_owner?: boolean;
          website_host?: string | null;
          my_claim?: PlaceClaimSummary | null;
        };
      };
      if (json?.ok && json.data) {
        const nextState: PlaceClaimState = {
          has_verified_owner: json.data.has_verified_owner === true,
          is_verified_owner: json.data.is_verified_owner === true,
          website_host:
            typeof json.data.website_host === 'string'
              ? json.data.website_host
              : null,
          my_claim: json.data.my_claim ?? null,
        };
        setClaimState(nextState);
        if (nextState.is_verified_owner) {
          setUploadSource('owner');
        }
      }
    } catch {
      // Fail open on background claim status fetch.
    }
  }, [placeId]);

  useEffect(() => {
    void refreshPhotos();
    void refreshClaimStatus();
  }, [refreshPhotos, refreshClaimStatus]);

  const handleOpenClaimModal = () => {
    const defaultMethod: ClaimMethod = claimState?.website_host
      ? 'domain_email'
      : 'manual_docs';
    setClaimMethod(defaultMethod);
    setClaimEmail('');
    setClaimNote('');
    setClaimDnsRecord(null);
    setClaimFeedback(null);
    setClaimModalOpen(true);
  };

  const handleSubmitClaim = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (claimSubmitting) return;
    setClaimSubmitting(true);
    setClaimFeedback(null);
    setClaimDnsRecord(null);

    try {
      const res = await fetch(
        `/api/v1/rate/places/${encodeURIComponent(placeId)}/claim`,
        {
          method: 'POST',
          credentials: 'include',
          redirect: 'error',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            verification_method: claimMethod,
            business_email: claimEmail.trim(),
            evidence_note: claimNote.trim() || undefined,
          }),
        }
      );

      if (res.status === 401) {
        setClaimFeedback({ kind: 'auth', message: copy.claimSignInRequired });
        return;
      }

      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        error?: string;
        data?: {
          claim?: PlaceClaimSummary;
          dns_txt_record?: string;
        };
      } | null;

      if (!res.ok) {
        setClaimFeedback({
          kind: 'error',
          message: json?.error || copy.genericError,
        });
        return;
      }

      if (typeof json?.data?.dns_txt_record === 'string') {
        setClaimDnsRecord(json.data.dns_txt_record);
      }
      setClaimFeedback({ kind: 'success', message: copy.claimSuccess });
      await refreshClaimStatus();
    } catch {
      setClaimFeedback({ kind: 'error', message: copy.genericError });
    } finally {
      setClaimSubmitting(false);
    }
  };

  const handleVerifyDnsTxt = async () => {
    if (verifyingDns) return;
    setVerifyingDns(true);
    setDnsVerifyFeedback(null);

    try {
      const res = await fetch(
        `/api/v1/rate/places/${encodeURIComponent(placeId)}/claim`,
        {
          method: 'PATCH',
          credentials: 'include',
          redirect: 'error',
        }
      );

      if (res.status === 401) {
        setClaimAuthExpired(true);
        setDnsVerifyFeedback({
          kind: 'auth',
          message: copy.claimAuthExpiredNotice,
        });
        return;
      }

      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        code?: string;
        error?: string;
      } | null;

      if (!res.ok) {
        setDnsVerifyFeedback({
          kind: 'error',
          message:
            json?.code === 'DNS_TXT_NOT_VERIFIED'
              ? copy.claimDnsNotVerified
              : json?.error || copy.genericError,
        });
        return;
      }

      setDnsVerifyFeedback({
        kind: 'success',
        message: copy.claimDnsVerifiedSuccess,
      });
      await refreshClaimStatus();
    } catch {
      setDnsVerifyFeedback({ kind: 'error', message: copy.genericError });
    } finally {
      setVerifyingDns(false);
    }
  };

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    setFeedback(null);
    const list = event.target.files ? Array.from(event.target.files) : [];
    if (list.length > REVIEW_IMAGES_MAX) {
      setFeedback({ kind: 'error', message: copy.maxFilesError });
      setSelectedFiles(list.slice(0, REVIEW_IMAGES_MAX));
      return;
    }
    const invalid = list.find(
      (f) =>
        (f.type && !ACCEPTED_TYPES.has(f.type)) ||
        f.size === 0 ||
        f.size > MAX_UPLOAD_BYTES
    );
    if (invalid) {
      setFeedback({ kind: 'error', message: copy.invalidFileError });
      setSelectedFiles([]);
      return;
    }
    setSelectedFiles(list);
  };

  const handleUploadSubmit = async (
    event: React.FormEvent<HTMLFormElement>
  ) => {
    event.preventDefault();
    if (selectedFiles.length === 0 || !rightsGranted || uploading) return;

    const effectiveSource: 'review' | 'owner' = isVerifiedOwner
      ? uploadSource
      : 'review';
    setUploading(true);
    setFeedback(null);

    let uploadedCount = 0;
    try {
      for (const file of selectedFiles) {
        const formData = new FormData();
        formData.set('file', file);
        formData.set('rights_granted', 'true');
        formData.set('source', effectiveSource);

        const res = await fetch(
          `/api/v1/rate/places/${encodeURIComponent(placeId)}/photos`,
          {
            method: 'POST',
            credentials: 'include',
            redirect: 'error',
            body: formData,
          }
        );

        if (res.status === 401) {
          setFeedback({ kind: 'auth', message: copy.signInRequired });
          return;
        }

        if (!res.ok) {
          const errJson = (await res.json().catch(() => null)) as {
            error?: string;
          } | null;
          setFeedback({
            kind: 'error',
            message: errJson?.error || copy.genericError,
          });
          return;
        }
        uploadedCount += 1;
      }

      setSelectedFiles([]);
      setRightsGranted(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
      setFeedback({
        kind: 'success',
        message:
          effectiveSource === 'owner'
            ? copy.ownerUploadSuccess(uploadedCount)
            : copy.uploadSuccess(uploadedCount),
      });
      await refreshPhotos();
    } catch {
      setFeedback({ kind: 'error', message: copy.genericError });
    } finally {
      setUploading(false);
    }
  };

  const handleSetPrimaryPhoto = async (photoId: string) => {
    if (settingPrimaryId || !isVerifiedOwner) return;
    setSettingPrimaryId(photoId);
    setFeedback(null);
    try {
      const res = await fetch(
        `/api/v1/rate/places/${encodeURIComponent(placeId)}/photos/${encodeURIComponent(photoId)}`,
        {
          method: 'PATCH',
          credentials: 'include',
          redirect: 'error',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ is_primary: true }),
        }
      );
      if (res.status === 401) {
        setFeedback({ kind: 'auth', message: copy.signInRequired });
        return;
      }
      if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        setFeedback({
          kind: 'error',
          message: errJson?.error || copy.genericError,
        });
        return;
      }
      await refreshPhotos();
    } catch {
      setFeedback({ kind: 'error', message: copy.genericError });
    } finally {
      setSettingPrimaryId(null);
    }
  };

  const handleDeletePhoto = async (photoId: string) => {
    if (deletingId) return;
    setDeletingId(photoId);
    setFeedback(null);
    try {
      const res = await fetch(
        `/api/v1/rate/places/${encodeURIComponent(placeId)}/photos/${encodeURIComponent(photoId)}`,
        {
          method: 'DELETE',
          credentials: 'include',
          redirect: 'error',
        }
      );
      if (res.status === 401) {
        setFeedback({ kind: 'auth', message: copy.signInRequired });
        return;
      }
      if (!res.ok) {
        setFeedback({ kind: 'error', message: copy.genericError });
        return;
      }
      await refreshPhotos();
    } catch {
      setFeedback({ kind: 'error', message: copy.genericError });
    } finally {
      setDeletingId(null);
    }
  };

  const handleOpenReport = (photo: PlacePhotoItem) => {
    setReportingPhoto(photo);
    setReportReason('wrong_place');
    setReportNote('');
    setReportFeedback(null);
  };

  const handleSubmitReport = async () => {
    if (!reportingPhoto || reportSubmitting) return;
    setReportSubmitting(true);
    setReportFeedback(null);
    try {
      const res = await fetch(
        `/api/v1/rate/places/${encodeURIComponent(placeId)}/photos/${encodeURIComponent(reportingPhoto.id)}/report`,
        {
          method: 'POST',
          credentials: 'include',
          redirect: 'error',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            reason: reportReason,
            note: reportNote.trim() || undefined,
          }),
        }
      );
      if (res.status === 401) {
        setReportFeedback({ kind: 'auth', message: copy.signInRequired });
        return;
      }
      if (res.status === 409) {
        setReportFeedback({
          kind: 'error',
          message: copy.reportAlreadyReported,
        });
        return;
      }
      if (!res.ok) {
        setReportFeedback({ kind: 'error', message: copy.genericError });
        return;
      }
      setReportFeedback({ kind: 'success', message: copy.reportSuccess });
    } catch {
      setReportFeedback({ kind: 'error', message: copy.genericError });
    } finally {
      setReportSubmitting(false);
    }
  };

  const showClaimTrigger =
    !claimAuthExpired &&
    claimState !== null &&
    !claimState.is_verified_owner &&
    !claimState.has_verified_owner &&
    claimState.my_claim?.status !== 'pending';

  const showVerifyDnsButton =
    !claimAuthExpired &&
    !isVerifiedOwner &&
    claimState?.my_claim?.status === 'pending' &&
    claimState.my_claim.verification_method === 'dns_txt';

  return (
    <Card
      id="place-photos-section"
      data-testid="place-photos-section"
      data-own-photo-count={ownPhotoCount}
      className="mb-[32px] p-[20px] shadow-xs md:p-[32px]"
    >
      <div className="mb-[20px] flex flex-wrap items-center justify-between gap-[12px]">
        <div>
          <span className="rate-eyebrow mb-[4px] inline-block! w-fit text-fg-secondary!">
            {copy.eyebrow}
          </span>
          <h2 className="m-[0px]! text-[22px]! leading-[1.3]! font-bold! text-fg-primary! sm:text-[24px]!">
            {copy.heading}
          </h2>
        </div>
        <div className="flex flex-wrap items-center gap-[8px]">
          {isVerifiedOwner && (
            <Badge variant="default" data-testid="place-claim-verified-pill">
              {copy.claimVerifiedPill}
            </Badge>
          )}
          {!isVerifiedOwner && claimState?.my_claim?.status === 'pending' && (
            <Badge variant="secondary" data-testid="place-claim-pending-pill">
              {copy.claimPendingPill}
            </Badge>
          )}
          {showVerifyDnsButton && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="place-claim-verify-dns"
              disabled={verifyingDns}
              onClick={() => void handleVerifyDnsTxt()}
            >
              {verifyingDns
                ? copy.claimVerifyingDnsButton
                : copy.claimVerifyDnsButton}
            </Button>
          )}
          {showClaimTrigger && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="place-claim-trigger"
              onClick={handleOpenClaimModal}
            >
              {copy.claimTrigger}
            </Button>
          )}
          <Badge variant="secondary">{copy.photoCount(ownPhotoCount)}</Badge>
        </div>
      </div>

      {claimAuthExpired && (
        <div
          role="status"
          data-testid="place-claim-auth-expired"
          className="mb-[16px] rounded-[10px] border-[1px] border-solid border-border-default bg-bg-elevated px-[14px] py-[10px] text-[13px] text-fg-primary"
        >
          <span>{copy.claimAuthExpiredNotice}</span>{' '}
          <IntentLink href="/login" className="font-semibold underline">
            {copy.signInLink}
          </IntentLink>
        </div>
      )}

      {dnsVerifyFeedback && (
        <div
          role="status"
          data-testid="place-claim-dns-feedback"
          className="mb-[16px] rounded-[10px] border-[1px] border-solid border-border-default bg-bg-elevated px-[14px] py-[10px] text-[13px] text-fg-primary"
        >
          <span>{dnsVerifyFeedback.message}</span>
          {dnsVerifyFeedback.kind === 'auth' && (
            <>
              {' '}
              <IntentLink href="/login" className="font-semibold underline">
                {copy.signInLink}
              </IntentLink>
            </>
          )}
        </div>
      )}

      {photos.length === 0 ? (
        <p className="mb-[20px] rounded-[10px] border-[1px] border-solid border-border-default bg-bg-elevated px-[14px] py-[12px] text-[14px] text-fg-secondary">
          {copy.emptyState}
        </p>
      ) : (
        <div className="mb-[24px] grid grid-cols-1 gap-[14px] sm:grid-cols-2 lg:grid-cols-3">
          {photos.map((photo) => {
            const safeUrl = safePlacePhotoUrl(photo.url);
            const safeThumbUrl = safePlacePhotoUrl(photo.thumb_url);
            const imageEl = safeThumbUrl ? (
              <img
                src={safeThumbUrl}
                alt={`${placeName} - ${copy.photoBy(photo.uploader_display_name)}`}
                width={photo.width || 480}
                height={photo.height || 360}
                loading="lazy"
                decoding="async"
                className="h-full w-full object-cover"
              />
            ) : null;
            return (
              <figure
                key={photo.id}
                className="m-0 flex flex-col overflow-hidden rounded-[12px] border-[1px] border-solid border-border-default bg-bg-elevated"
              >
                {safeUrl && imageEl ? (
                  <a
                    href={safeUrl}
                    target="_blank"
                    rel="noopener noreferrer nofollow"
                    className="block aspect-[4/3] w-full overflow-hidden bg-bg-subtle"
                  >
                    {imageEl}
                  </a>
                ) : imageEl ? (
                  <div className="block aspect-[4/3] w-full overflow-hidden bg-bg-subtle">
                    {imageEl}
                  </div>
                ) : null}
                <figcaption className="flex flex-wrap items-center justify-between gap-[8px] px-[12px] py-[10px] text-[12px] text-fg-secondary">
                  <div className="flex min-w-0 flex-wrap items-center gap-[6px]">
                    <span className="truncate font-medium text-fg-primary">
                      {copy.photoBy(photo.uploader_display_name)}
                    </span>
                    {photo.is_primary && (
                      <Badge variant="default">{copy.primaryBadge}</Badge>
                    )}
                    {photo.source === 'owner' && (
                      <Badge variant="secondary">{copy.ownerBadge}</Badge>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-[6px]">
                    {isVerifiedOwner && !photo.is_primary && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid="place-photo-set-primary"
                        disabled={settingPrimaryId === photo.id}
                        onClick={() => void handleSetPrimaryPhoto(photo.id)}
                      >
                        {settingPrimaryId === photo.id
                          ? copy.settingPrimaryButton
                          : copy.setPrimaryButton}
                      </Button>
                    )}
                    {photo.is_own && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={deletingId === photo.id}
                        onClick={() => void handleDeletePhoto(photo.id)}
                      >
                        {deletingId === photo.id
                          ? copy.deletingButton
                          : copy.deleteButton}
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => handleOpenReport(photo)}
                    >
                      {copy.reportButton}
                    </Button>
                  </div>
                </figcaption>
              </figure>
            );
          })}
        </div>
      )}

      {myPhotos.length > 0 && (
        <div className="mb-[24px] rounded-[10px] border-[1px] border-solid border-border-default bg-bg-elevated p-[14px]">
          <h3 className="mt-0 mb-[10px] text-[14px] font-semibold text-fg-primary">
            {copy.myPendingHeading}
          </h3>
          <div className="flex flex-col gap-[10px]">
            {myPhotos.map((photo) => {
              const safeThumbUrl = safePlacePhotoUrl(photo.thumb_url);
              return (
                <div
                  key={photo.id}
                  className="flex flex-wrap items-center justify-between gap-[10px] rounded-[8px] border-[1px] border-solid border-border-default bg-bg-surface px-[10px] py-[8px]"
                >
                  <div className="flex items-center gap-[10px]">
                    {safeThumbUrl ? (
                      <img
                        src={safeThumbUrl}
                        alt={placeName}
                        width={64}
                        height={48}
                        loading="lazy"
                        decoding="async"
                        className="h-[48px] w-[64px] rounded-[6px] object-cover"
                      />
                    ) : null}
                    <div className="flex flex-col gap-[2px] text-[12px]">
                      <Badge variant="secondary">
                        {photo.status === 'rejected'
                          ? copy.statusRejected
                          : copy.statusPending}
                      </Badge>
                      {photo.moderation_reason && (
                        <span className="text-fg-secondary">
                          {photo.moderation_reason}
                        </span>
                      )}
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={deletingId === photo.id}
                    onClick={() => void handleDeletePhoto(photo.id)}
                  >
                    {deletingId === photo.id
                      ? copy.deletingButton
                      : copy.deleteButton}
                  </Button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <form
        onSubmit={(e) => void handleUploadSubmit(e)}
        className="rounded-[12px] border-[1px] border-solid border-border-default bg-bg-elevated p-[16px]"
      >
        <h3 className="mt-0 mb-[6px] text-[16px] font-semibold text-fg-primary">
          {copy.uploadHeading}
        </h3>
        <p className="mt-0 mb-[12px] text-[13px] text-fg-secondary">
          {copy.uploadHint}
        </p>

        {isVerifiedOwner && (
          <fieldset className="mb-[12px] border-0 p-0">
            <legend className="mb-[6px] text-[13px] font-medium text-fg-primary">
              {copy.uploadSourceLegend}
            </legend>
            <div className="flex flex-wrap gap-[10px]">
              <label className="flex cursor-pointer items-center gap-[6px] rounded-[8px] border-[1px] border-solid border-border-default bg-bg-surface px-[10px] py-[6px] text-[13px] text-fg-primary">
                <input
                  type="radio"
                  name={`${formId}-upload-source`}
                  value="owner"
                  checked={uploadSource === 'owner'}
                  onChange={() => setUploadSource('owner')}
                />
                <span>{copy.uploadSourceOwner}</span>
              </label>
              <label className="flex cursor-pointer items-center gap-[6px] rounded-[8px] border-[1px] border-solid border-border-default bg-bg-surface px-[10px] py-[6px] text-[13px] text-fg-primary">
                <input
                  type="radio"
                  name={`${formId}-upload-source`}
                  value="review"
                  checked={uploadSource === 'review'}
                  onChange={() => setUploadSource('review')}
                />
                <span>{copy.uploadSourceReview}</span>
              </label>
            </div>
          </fieldset>
        )}

        <div className="mb-[12px]">
          <label
            htmlFor={`${formId}-files`}
            className="mb-[6px] block text-[13px] font-medium text-fg-primary"
          >
            {copy.selectFilesLabel}
          </label>
          <input
            ref={fileInputRef}
            id={`${formId}-files`}
            type="file"
            accept="image/jpeg,image/png,image/webp"
            multiple
            onChange={handleFileChange}
            className="block w-full text-[13px] text-fg-primary"
          />
          {selectedFiles.length > 0 && (
            <p className="mt-[6px] mb-0 text-[12px] text-fg-secondary">
              {copy.selectedCount(selectedFiles.length)}
            </p>
          )}
        </div>

        <label className="mb-[10px] flex cursor-pointer items-start gap-[8px] text-[13px] text-fg-primary">
          <input
            type="checkbox"
            checked={rightsGranted}
            onChange={(e) => setRightsGranted(e.target.checked)}
            className="mt-[3px]"
          />
          <span>{copy.rightsLabel}</span>
        </label>

        <p className="mt-0 mb-[12px] text-[12px] text-fg-secondary">
          {isVerifiedOwner && uploadSource === 'owner'
            ? copy.ownerModerationNote
            : copy.moderationNote}
        </p>

        {feedback && (
          <div
            role="status"
            className="mb-[12px] rounded-[8px] border-[1px] border-solid border-border-default bg-bg-surface px-[12px] py-[8px] text-[13px] text-fg-primary"
          >
            <span>{feedback.message}</span>
            {feedback.kind === 'auth' && (
              <>
                {' '}
                <IntentLink href="/login" className="font-semibold underline">
                  {copy.signInLink}
                </IntentLink>
              </>
            )}
          </div>
        )}

        <Button
          type="submit"
          disabled={uploading || selectedFiles.length === 0 || !rightsGranted}
        >
          {uploading ? copy.uploadingSubmit : copy.uploadSubmit}
        </Button>
      </form>

      <Dialog
        open={claimModalOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setClaimModalOpen(false);
        }}
        data-testid="place-claim-modal"
        className="w-[min(500px,calc(100vw-2rem))]"
      >
        <DialogHeader className="flex-row items-start justify-between gap-[12px]">
          <div>
            <DialogTitle className="text-[16px]">
              {copy.claimModalTitle}
            </DialogTitle>
            <DialogDescription className="mt-[4px] text-[13px]">
              {copy.claimModalDescription}
            </DialogDescription>
          </div>
          <DialogClose
            aria-label={copy.closeLabel}
            className="h-auto w-auto rounded-[6px] border-[1px] border-solid border-border-default px-[8px] py-[4px] text-[12px]"
          >
            X
          </DialogClose>
        </DialogHeader>

        <form
          onSubmit={(e) => void handleSubmitClaim(e)}
          className="flex min-h-0 flex-1 flex-col"
        >
          <div className="min-h-0 flex-1 overflow-y-auto px-[20px] py-[16px]">
            <fieldset className="mb-[14px] border-0 p-0">
              <legend className="mb-[8px] text-[13px] font-semibold text-fg-primary">
                {copy.claimMethodLegend}
              </legend>
              <div className="flex flex-col gap-[8px]">
                {CLAIM_METHODS.map((method) => {
                  const methodInputId = `${formId}-claim-method-${method}`;
                  return (
                    <div
                      key={method}
                      className="flex items-start gap-[8px] rounded-[8px] border-[1px] border-solid border-border-default bg-bg-elevated px-[10px] py-[8px] text-[13px] text-fg-primary"
                    >
                      <input
                        id={methodInputId}
                        type="radio"
                        name={`${formId}-claim-method`}
                        value={method}
                        checked={claimMethod === method}
                        onChange={() => setClaimMethod(method)}
                        className="mt-[3px]"
                      />
                      <div className="flex flex-col gap-[2px]">
                        <label
                          htmlFor={methodInputId}
                          className="cursor-pointer font-medium text-fg-primary"
                        >
                          {copy.claimMethodLabels[method]}
                        </label>
                        <span className="text-[12px] text-fg-secondary">
                          {copy.claimMethodHints[method](
                            claimState?.website_host ?? null
                          )}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </fieldset>

            <div className="mb-[12px]">
              <label
                htmlFor={`${formId}-claim-email`}
                className="mb-[6px] block text-[13px] font-medium text-fg-primary"
              >
                {copy.claimEmailLabel}
              </label>
              <input
                id={`${formId}-claim-email`}
                type="email"
                required
                value={claimEmail}
                onChange={(e) => setClaimEmail(e.target.value)}
                placeholder={copy.claimEmailPlaceholder(
                  claimState?.website_host ?? null
                )}
                className="w-full rounded-[8px] border-[1px] border-solid border-border-default bg-bg-elevated px-[10px] py-[8px] text-[13px] text-fg-primary"
              />
            </div>

            <div className="mb-[12px]">
              <label
                htmlFor={`${formId}-claim-note`}
                className="mb-[6px] block text-[13px] font-medium text-fg-primary"
              >
                {copy.claimNoteLabel}
              </label>
              <textarea
                id={`${formId}-claim-note`}
                value={claimNote}
                onChange={(e) => setClaimNote(e.target.value.slice(0, 500))}
                maxLength={500}
                rows={3}
                placeholder={copy.claimNotePlaceholder}
                className="w-full rounded-[8px] border-[1px] border-solid border-border-default bg-bg-elevated px-[10px] py-[8px] text-[13px] text-fg-primary"
              />
            </div>

            {claimDnsRecord && (
              <div
                data-testid="place-claim-dns-record"
                className="mb-[12px] rounded-[8px] border-[1px] border-solid border-border-default bg-bg-elevated p-[12px] text-[13px] text-fg-primary"
              >
                <p className="mt-0 mb-[6px] font-semibold">
                  {copy.claimDnsHeading}
                </p>
                <p className="mt-0 mb-[8px] text-[12px] text-fg-secondary">
                  {copy.claimDnsInstructions(claimState?.website_host ?? null)}
                </p>
                <code className="block break-all rounded-[6px] border-[1px] border-solid border-border-default bg-bg-surface px-[10px] py-[8px] font-mono text-[12px] text-fg-primary">
                  {claimDnsRecord}
                </code>
              </div>
            )}

            {claimFeedback && (
              <div
                role="status"
                className="rounded-[8px] border-[1px] border-solid border-border-default bg-bg-elevated px-[10px] py-[8px] text-[13px] text-fg-primary"
              >
                <span>{claimFeedback.message}</span>
                {claimFeedback.kind === 'auth' && (
                  <>
                    {' '}
                    <IntentLink
                      href="/login"
                      className="font-semibold underline"
                    >
                      {copy.signInLink}
                    </IntentLink>
                  </>
                )}
              </div>
            )}
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => setClaimModalOpen(false)}
            >
              {copy.closeLabel}
            </Button>
            <Button
              type="submit"
              data-testid="place-claim-submit"
              disabled={claimSubmitting || !claimEmail.trim()}
            >
              {claimSubmitting ? copy.claimSubmitting : copy.claimSubmit}
            </Button>
          </DialogFooter>
        </form>
      </Dialog>

      <Dialog
        open={reportingPhoto !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setReportingPhoto(null);
        }}
        data-testid="place-photo-report-modal"
        className="w-[min(460px,calc(100vw-2rem))]"
      >
        <DialogHeader className="flex-row items-start justify-between gap-[12px]">
          <div>
            <DialogTitle className="text-[16px]">
              {copy.reportModalTitle}
            </DialogTitle>
            <DialogDescription className="mt-[4px] text-[13px]">
              {copy.reportModalDescription}
            </DialogDescription>
          </div>
          <DialogClose
            aria-label={copy.closeLabel}
            className="h-auto w-auto rounded-[6px] border-[1px] border-solid border-border-default px-[8px] py-[4px] text-[12px]"
          >
            X
          </DialogClose>
        </DialogHeader>

        <div className="min-h-0 flex-1 overflow-y-auto px-[20px] py-[16px]">
          <fieldset className="mb-[12px] border-0 p-0">
            <legend className="mb-[8px] text-[13px] font-semibold text-fg-primary">
              {copy.reportReasonLegend}
            </legend>
            <div className="flex flex-col gap-[8px]">
              {REPORT_REASONS.map((reason) => (
                <label
                  key={reason}
                  className="flex cursor-pointer items-center gap-[8px] rounded-[8px] border-[1px] border-solid border-border-default bg-bg-elevated px-[10px] py-[8px] text-[13px] text-fg-primary"
                >
                  <input
                    type="radio"
                    name={`${formId}-report-reason`}
                    value={reason}
                    checked={reportReason === reason}
                    onChange={() => setReportReason(reason)}
                  />
                  <span>{copy.reasons[reason]}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <div className="mb-[12px]">
            <label
              htmlFor={`${formId}-report-note`}
              className="mb-[6px] block text-[13px] font-medium text-fg-primary"
            >
              {copy.reportNoteLabel}
            </label>
            <textarea
              id={`${formId}-report-note`}
              value={reportNote}
              onChange={(e) => setReportNote(e.target.value.slice(0, 280))}
              maxLength={280}
              rows={3}
              placeholder={copy.reportNotePlaceholder}
              className="w-full rounded-[8px] border-[1px] border-solid border-border-default bg-bg-elevated px-[10px] py-[8px] text-[13px] text-fg-primary"
            />
          </div>

          {reportFeedback && (
            <div
              role="status"
              className="rounded-[8px] border-[1px] border-solid border-border-default bg-bg-elevated px-[10px] py-[8px] text-[13px] text-fg-primary"
            >
              <span>{reportFeedback.message}</span>
              {reportFeedback.kind === 'auth' && (
                <>
                  {' '}
                  <IntentLink href="/login" className="font-semibold underline">
                    {copy.signInLink}
                  </IntentLink>
                </>
              )}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            onClick={() => setReportingPhoto(null)}
          >
            {copy.closeLabel}
          </Button>
          <Button
            type="button"
            disabled={reportSubmitting}
            onClick={() => void handleSubmitReport()}
          >
            {reportSubmitting ? copy.reportSubmitting : copy.reportSubmit}
          </Button>
        </DialogFooter>
      </Dialog>
    </Card>
  );
}
