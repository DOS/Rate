'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link } from '@/lib/navigation';
import { REVIEW_IMAGES_MAX } from '@/lib/rate-domain';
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
  myPendingHeading: string;
  statusPending: string;
  statusRejected: string;
  uploadHeading: string;
  uploadHint: string;
  selectFilesLabel: string;
  selectedCount: (n: number) => string;
  rightsLabel: string;
  moderationNote: string;
  uploadSubmit: string;
  uploadingSubmit: string;
  uploadSuccess: (n: number) => string;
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
    myPendingHeading: 'Ảnh của bạn đang chờ duyệt',
    statusPending: 'Chờ duyệt',
    statusRejected: 'Từ chối',
    uploadHeading: 'Thêm ảnh thực tế',
    uploadHint:
      'Tối đa 6 ảnh mỗi lần (JPEG, PNG, WebP, tối đa 5 MB/ảnh). Dữ liệu vị trí GPS và EXIF sẽ được xóa tự động.',
    selectFilesLabel: 'Chọn ảnh (JPEG, PNG, WebP)',
    selectedCount: (n) => `Đã chọn ${n} ảnh`,
    rightsLabel:
      'Tôi xác nhận mình là tác giả hoặc có quyền sử dụng các ảnh này và đồng ý cho Rate hiển thị công khai.',
    moderationNote:
      'Ảnh từ người đánh giá sẽ ở trạng thái chờ kiểm duyệt trước khi hiển thị công khai.',
    uploadSubmit: 'Tải ảnh lên',
    uploadingSubmit: 'Đang tải lên...',
    uploadSuccess: (n) =>
      `Đã tải lên ${n} ảnh thành công. Ảnh đang chờ kiểm duyệt trước khi hiển thị công khai.`,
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
    myPendingHeading: 'Your pending or rejected uploads',
    statusPending: 'Pending review',
    statusRejected: 'Rejected',
    uploadHeading: 'Upload photos',
    uploadHint:
      'Up to 6 photos at once (JPEG, PNG, or WebP, max 5 MB each). EXIF and GPS metadata are stripped automatically.',
    selectFilesLabel: 'Choose photos (JPEG, PNG, WebP)',
    selectedCount: (n) => `${n} ${n === 1 ? 'file' : 'files'} selected`,
    rightsLabel:
      'I confirm that I hold the rights to these photos and grant Rate permission to display them publicly.',
    moderationNote:
      'Reviewer uploads enter a pending moderation queue before appearing publicly.',
    uploadSubmit: 'Upload photos',
    uploadingSubmit: 'Uploading...',
    uploadSuccess: (n) =>
      `Uploaded ${n} ${n === 1 ? 'photo' : 'photos'}. Reviewer uploads will appear publicly after moderation.`,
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
    myPendingHeading: 'Vaše nahrané fotky čekající na schválení',
    statusPending: 'Čeká na schválení',
    statusRejected: 'Zamítnuto',
    uploadHeading: 'Nahrát fotky',
    uploadHint:
      'Až 6 fotek najednou (JPEG, PNG nebo WebP, max 5 MB). EXIF a GPS metadata jsou automaticky odstraněna.',
    selectFilesLabel: 'Vybrat fotky (JPEG, PNG, WebP)',
    selectedCount: (n) => `Vybráno souborů: ${n}`,
    rightsLabel:
      'Potvrzuji, že mám práva k těmto fotkám a uděluji Rate souhlas k jejich veřejnému zobrazení.',
    moderationNote:
      'Fotky od recenzentů čekají na schválení moderátora před veřejným zobrazením.',
    uploadSubmit: 'Nahrát fotky',
    uploadingSubmit: 'Nahrávání...',
    uploadSuccess: (n) =>
      `Nahráno ${n} fotek. Po schválení se zobrazí veřejně.`,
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
  },
};

function resolveCopy(locale: string): GalleryCopy {
  if (locale === 'en') return COPY_BY_LOCALE.en;
  if (locale === 'cs') return COPY_BY_LOCALE.cs;
  return COPY_BY_LOCALE.vi;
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

  useEffect(() => {
    void refreshPhotos();
  }, [refreshPhotos]);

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

    setUploading(true);
    setFeedback(null);

    let uploadedCount = 0;
    try {
      for (const file of selectedFiles) {
        const formData = new FormData();
        formData.set('file', file);
        formData.set('rights_granted', 'true');
        formData.set('source', 'review');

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
        message: copy.uploadSuccess(uploadedCount),
      });
      await refreshPhotos();
    } catch {
      setFeedback({ kind: 'error', message: copy.genericError });
    } finally {
      setUploading(false);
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
        <Badge variant="secondary">{copy.photoCount(ownPhotoCount)}</Badge>
      </div>

      {photos.length === 0 ? (
        <p className="mb-[20px] rounded-[10px] border-[1px] border-solid border-border-default bg-bg-elevated px-[14px] py-[12px] text-[14px] text-fg-secondary">
          {copy.emptyState}
        </p>
      ) : (
        <div className="mb-[24px] grid grid-cols-1 gap-[14px] sm:grid-cols-2 lg:grid-cols-3">
          {photos.map((photo) => (
            <figure
              key={photo.id}
              className="m-0 flex flex-col overflow-hidden rounded-[12px] border-[1px] border-solid border-border-default bg-bg-elevated"
            >
              <a
                href={photo.url}
                target="_blank"
                rel="noopener noreferrer"
                className="block aspect-[4/3] w-full overflow-hidden bg-bg-subtle"
              >
                <img
                  src={photo.thumb_url}
                  alt={`${placeName} - ${copy.photoBy(photo.uploader_display_name)}`}
                  width={photo.width || 480}
                  height={photo.height || 360}
                  loading="lazy"
                  decoding="async"
                  className="h-full w-full object-cover"
                />
              </a>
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
                <div className="flex items-center gap-[6px]">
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
          ))}
        </div>
      )}

      {myPhotos.length > 0 && (
        <div className="mb-[24px] rounded-[10px] border-[1px] border-solid border-border-default bg-bg-elevated p-[14px]">
          <h3 className="mt-0 mb-[10px] text-[14px] font-semibold text-fg-primary">
            {copy.myPendingHeading}
          </h3>
          <div className="flex flex-col gap-[10px]">
            {myPhotos.map((photo) => (
              <div
                key={photo.id}
                className="flex flex-wrap items-center justify-between gap-[10px] rounded-[8px] border-[1px] border-solid border-border-default bg-bg-surface px-[10px] py-[8px]"
              >
                <div className="flex items-center gap-[10px]">
                  <img
                    src={photo.thumb_url}
                    alt={placeName}
                    width={64}
                    height={48}
                    loading="lazy"
                    decoding="async"
                    className="h-[48px] w-[64px] rounded-[6px] object-cover"
                  />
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
            ))}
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
          {copy.moderationNote}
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
                <Link href="/auth/sign-in" className="font-semibold underline">
                  {copy.signInLink}
                </Link>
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
                  <Link
                    href="/auth/sign-in"
                    className="font-semibold underline"
                  >
                    {copy.signInLink}
                  </Link>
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
