'use client';

import React, {
  Component,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { RouteUiIcon } from '@/components/elementary/RouteUiIcon';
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
import {
  CONTROL_CHARS_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  appendItem,
  forEachOwnArrayEntry,
  isPlainRecord,
  readSafeOwnProp,
  safeIsArray,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse,
} from '@/lib/fetch-response';
import type ReviewModerationConsole from './ReviewModerationConsole';

type ReviewModerationConsoleModule = typeof import('./ReviewModerationConsole');

export type ReviewModerationConsoleLoader =
  () => Promise<ReviewModerationConsoleModule>;

export interface RetryableReviewModerationLoader {
  readonly load: ReviewModerationConsoleLoader;
  readonly reset: () => void;
  readonly getLazyComponent: () => React.LazyExoticComponent<
    typeof ReviewModerationConsole
  >;
}

/**
 * Deduplicated, retryable chunk loader for `ReviewModerationConsole`.
 * Keeps the community-reviews moderation panel out of the initial
 * `PlaceModerationConsole` chunk until the Reviews tab is activated, and
 * discards failed chunk promises so retry clicks fetch cleanly.
 */
export function createRetryableReviewModerationLoader(
  importer: ReviewModerationConsoleLoader
): RetryableReviewModerationLoader {
  let inFlightPromise: Promise<ReviewModerationConsoleModule> | null = null;
  let lazyComponent: React.LazyExoticComponent<
    typeof ReviewModerationConsole
  > | null = null;

  const load: ReviewModerationConsoleLoader = () => {
    if (!inFlightPromise) {
      const pending = importer().catch((err) => {
        if (inFlightPromise === pending) {
          inFlightPromise = null;
          lazyComponent = null;
        }
        throw err;
      });
      inFlightPromise = pending;
    }
    return inFlightPromise;
  };

  const reset = () => {
    inFlightPromise = null;
    lazyComponent = null;
  };

  const getLazyComponent = () => {
    if (!lazyComponent) {
      lazyComponent = React.lazy(load);
    }
    return lazyComponent;
  };

  return { load, reset, getLazyComponent };
}

const defaultReviewModerationLoader = createRetryableReviewModerationLoader(
  () => import('./ReviewModerationConsole')
);

let InnerReviewModerationConsole =
  defaultReviewModerationLoader.getLazyComponent();

function resetReviewModerationLoader(): void {
  defaultReviewModerationLoader.reset();
  InnerReviewModerationConsole =
    defaultReviewModerationLoader.getLazyComponent();
}

export function preloadReviewModerationConsole(): void {
  void defaultReviewModerationLoader.load().catch(() => {
    InnerReviewModerationConsole =
      defaultReviewModerationLoader.getLazyComponent();
  });
}

function reloadCurrentModerationPage(): void {
  if (
    typeof window !== 'undefined' &&
    typeof window.location?.reload === 'function'
  ) {
    try {
      window.location.reload();
    } catch {
      // Ignore reload errors in restricted test environments.
    }
  }
}

export interface ReviewModerationErrorBoundaryProps {
  readonly resetKey?: string;
  readonly title: string;
  readonly description: string;
  readonly repeatedDescription: string;
  readonly retryLabel: string;
  readonly reloadLabel: string;
  readonly onRetry?: () => void;
  readonly onReload?: () => void;
  readonly children?: ReactNode;
}

interface ReviewModerationErrorBoundaryState {
  readonly hasError: boolean;
  readonly retryCount: number;
}

/**
 * Local error boundary for the lazy `ReviewModerationConsole` tab chunk.
 * Supports in-place chunk retry and surfaces a full-page reload recovery CTA
 * after repeated failure (`retryCount >= 1`).
 */
export class ReviewModerationErrorBoundary extends Component<
  ReviewModerationErrorBoundaryProps,
  ReviewModerationErrorBoundaryState
> {
  state: ReviewModerationErrorBoundaryState = {
    hasError: false,
    retryCount: 0,
  };

  static getDerivedStateFromError(): Pick<
    ReviewModerationErrorBoundaryState,
    'hasError'
  > {
    return { hasError: true };
  }

  override componentDidUpdate(
    prevProps: ReviewModerationErrorBoundaryProps
  ): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.props.onRetry?.();
      this.setState({ hasError: false, retryCount: 0 });
    }
  }

  handleRetry = (): void => {
    this.props.onRetry?.();
    this.setState((prev) => ({
      hasError: false,
      retryCount: prev.retryCount + 1,
    }));
  };

  override render() {
    if (this.state.hasError) {
      const showReload = this.state.retryCount >= 1;
      return (
        <Card
          role="alert"
          data-testid="review-moderation-error-card"
          className="rounded-[14px] bg-surface"
        >
          <CardContent className="flex flex-col items-center gap-[12px] py-[32px] text-center">
            <RouteUiIcon
              name="exclamationTriangle"
              size={24}
              aria-hidden="true"
              className="text-status-warn-fg"
            />
            <h2 className="m-[0px]! text-[16px]! font-bold! text-fg-primary!">
              {this.props.title}
            </h2>
            <p className="m-[0px]! max-w-[460px] text-[13px]! leading-[1.55]! text-fg-secondary!">
              {showReload
                ? this.props.repeatedDescription
                : this.props.description}
            </p>
            <div className="flex flex-wrap items-center justify-center gap-[8px]">
              <Button
                type="button"
                size="sm"
                variant={showReload ? 'outline' : 'primary'}
                onClick={this.handleRetry}
                data-testid="review-moderation-retry-btn"
              >
                <RouteUiIcon name="arrowClockwise" aria-hidden="true" />
                <span>{this.props.retryLabel}</span>
              </Button>
              {showReload && (
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  onClick={this.props.onReload ?? reloadCurrentModerationPage}
                  data-testid="review-moderation-reload-btn"
                >
                  <span>{this.props.reloadLabel}</span>
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      );
    }
    return this.props.children;
  }
}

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

type ActiveTab = 'photos' | 'claims' | 'businesses' | 'reviews';
type BusinessSubView = 'businesses' | 'listings';

export type ModerationQueueScope =
  'photos' | 'claims' | 'businesses' | 'listings';
export type BatchModerationAction = 'approve' | 'reject';

export interface AdminPlacePhoto {
  readonly id: string;
  readonly place_id: string;
  readonly place_title?: string | null;
  readonly place_slug?: string | null;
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

export interface AdminPlaceClaim {
  readonly id: string;
  readonly item_id: string;
  readonly place_title?: string | null;
  readonly place_slug?: string | null;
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

export interface BatchItemOutcome {
  readonly ok: boolean;
  readonly authLocked?: boolean;
  readonly status?: number | null;
  readonly code?: string | null;
  readonly error?: string;
}

export interface BatchItemFailure {
  readonly id: string;
  readonly label: string;
  readonly status: number | null;
  readonly code: string | null;
  readonly error: string;
}

export interface BatchModerationSummary {
  readonly scope: ModerationQueueScope;
  readonly action: BatchModerationAction;
  readonly total: number;
  readonly succeededIds: readonly string[];
  readonly failed: readonly BatchItemFailure[];
  readonly unattemptedCount: number;
  readonly abortedByAuth: boolean;
  readonly abortedByCancel: boolean;
  readonly authErrorMessage: string | null;
}

interface PendingBatchRequest {
  readonly scope: ModerationQueueScope;
  readonly action: BatchModerationAction;
  readonly ids: readonly string[];
  readonly labels: readonly string[];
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
  readonly tabReviews: string;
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
  readonly queueLoadErrorTitle: string;
  readonly queueLoadErrorDescription: string;
  readonly retryQueueButton: string;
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
  readonly searchLabel: string;
  readonly searchPlaceholder: string;
  readonly searchClearButton: string;
  readonly searchClearAria: string;
  readonly searchMatchCount: (shown: number, total: number) => string;
  readonly searchEmptyMessage: (query: string) => string;
  readonly selectAllVisibleButton: string;
  readonly clearSelectionButton: string;
  readonly selectedCountLabel: (n: number) => string;
  readonly selectedCountWithHiddenLabel: (
    visible: number,
    total: number
  ) => string;
  readonly batchApproveButton: (n: number) => string;
  readonly batchRejectButton: (n: number) => string;
  readonly selectItemAria: (label: string) => string;
  readonly batchDialogApproveTitle: (n: number) => string;
  readonly batchDialogRejectTitle: (n: number) => string;
  readonly batchDialogDescription: (
    scope: ModerationQueueScope,
    action: BatchModerationAction
  ) => string;
  readonly batchNoteLabel: string;
  readonly batchNotePlaceholder: string;
  readonly batchConfirmApproveButton: string;
  readonly batchConfirmRejectButton: string;
  readonly batchProgressLabel: (completed: number, total: number) => string;
  readonly batchSummaryAllSucceeded: (
    action: BatchModerationAction,
    count: number
  ) => string;
  readonly batchSummaryPartialFailure: (
    succeeded: number,
    failed: number,
    total: number
  ) => string;
  readonly batchSummaryAuthAborted: (
    succeeded: number,
    failed: number,
    unattempted: number,
    total: number
  ) => string;
  readonly batchMoreItemsLabel: (n: number) => string;
  readonly batchFailedItemsHeading: string;
  readonly reviewsLoadingLabel: string;
  readonly reviewsLoadErrorTitle: string;
  readonly reviewsLoadErrorDescription: string;
  readonly reviewsRepeatedErrorHint: string;
  readonly reviewsRetryButton: string;
  readonly reviewsReloadPageButton: string;
}

const COPY_BY_LOCALE: Record<'vi' | 'en', ModerationCopy> = {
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
    tabReviews: 'Đánh giá cộng đồng',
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
    queueLoadErrorTitle: 'Không thể tải hàng đợi kiểm duyệt',
    queueLoadErrorDescription:
      'Dịch vụ kiểm duyệt đang tạm thời gián đoạn. Phiên kiểm duyệt vẫn được giữ mở - vui lòng thử tải lại.',
    retryQueueButton: 'Thử tải lại',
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
    searchLabel: 'Tìm kiếm trong hàng đợi kiểm duyệt',
    searchPlaceholder:
      'Lọc theo tên miền, doanh nghiệp, tiêu đề, slug, người gửi...',
    searchClearButton: 'Xóa bộ lọc',
    searchClearAria: 'Xóa từ khóa tìm kiếm',
    searchMatchCount: (shown, total) => `${shown} / ${total} mục khớp`,
    searchEmptyMessage: (query) =>
      `Không tìm thấy mục nào khớp với "${query}".`,
    selectAllVisibleButton: 'Chọn tất cả đang hiển thị',
    clearSelectionButton: 'Bỏ chọn',
    selectedCountLabel: (n) => `Đã chọn ${n}`,
    selectedCountWithHiddenLabel: (visible, total) =>
      `Đã chọn ${visible} (tổng ${total})`,
    batchApproveButton: (n) => `Duyệt đã chọn (${n})`,
    batchRejectButton: (n) => `Từ chối đã chọn (${n})`,
    selectItemAria: (label) => `Chọn ${label}`,
    batchDialogApproveTitle: (n) => `Xác nhận duyệt hàng loạt ${n} mục?`,
    batchDialogRejectTitle: (n) => `Xác nhận từ chối hàng loạt ${n} mục?`,
    batchDialogDescription: (scope, action) => {
      if (scope === 'businesses') {
        return action === 'approve'
          ? 'Các hồ sơ doanh nghiệp đã chọn sẽ được xác minh hồ sơ (không tự xác thực tên miền; xác thực tên miền thực hiện riêng trên từng dòng).'
          : 'Các hồ sơ doanh nghiệp đã chọn sẽ chuyển sang trạng thái tạm đình chỉ.';
      }
      if (scope === 'claims') {
        return action === 'approve'
          ? 'Các yêu cầu xác minh chủ sở hữu đang chờ sẽ được xác minh.'
          : 'Các yêu cầu xác minh chủ sở hữu đang chờ sẽ bị từ chối.';
      }
      if (scope === 'listings') {
        return action === 'approve'
          ? 'Các mục liên kết doanh nghiệp đã chọn sẽ được duyệt và hiển thị.'
          : 'Các mục liên kết doanh nghiệp đã chọn sẽ bị từ chối.';
      }
      return action === 'approve'
        ? 'Các ảnh địa điểm đã chọn sẽ được duyệt và hiển thị công khai.'
        : 'Các ảnh địa điểm đã chọn sẽ bị từ chối và ẩn khỏi trang địa điểm.';
    },
    batchNoteLabel: 'Ghi chú kiểm duyệt chung (tùy chọn)',
    batchNotePlaceholder: 'Áp dụng cho các mục chưa có ghi chú riêng...',
    batchConfirmApproveButton: 'Xác nhận duyệt',
    batchConfirmRejectButton: 'Xác nhận từ chối',
    batchProgressLabel: (completed, total) =>
      `Đang xử lý ${completed}/${total}...`,
    batchSummaryAllSucceeded: (action, count) =>
      action === 'approve'
        ? `Đã duyệt thành công ${count} mục.`
        : `Đã từ chối thành công ${count} mục.`,
    batchSummaryPartialFailure: (succeeded, failed, total) =>
      `Hoàn tất xử lý hàng loạt (${total} mục): ${succeeded} thành công, ${failed} thất bại. Các mục lỗi còn lại trong hàng đợi vẫn được giữ chọn.`,
    batchSummaryAuthAborted: (succeeded, failed, unattempted, total) =>
      `Phiên bị khóa giữa đợt xử lý (${total} mục): ${succeeded} đã thành công, ${failed} thất bại, ${unattempted} chưa gửi.`,
    batchMoreItemsLabel: (n) => `... và ${n} mục khác`,
    batchFailedItemsHeading: 'Chi tiết mục thất bại:',
    reviewsLoadingLabel: 'Đang tải bảng kiểm duyệt đánh giá cộng đồng...',
    reviewsLoadErrorTitle: 'Không thể tải bảng kiểm duyệt đánh giá',
    reviewsLoadErrorDescription:
      'Kết nối mạng bị gián đoạn hoặc tệp ứng dụng vừa được cập nhật. Vui lòng thử tải lại mục này.',
    reviewsRepeatedErrorHint:
      'Tải lại nhiều lần vẫn không thành công. Hãy tải lại toàn bộ trang để nhận phiên bản mới nhất.',
    reviewsRetryButton: 'Thử tải lại',
    reviewsReloadPageButton: 'Tải lại trang',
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
    tabReviews: 'Community Reviews',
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
    queueLoadErrorTitle: 'Could not load moderation queue',
    queueLoadErrorDescription:
      'The moderation service is temporarily unavailable. Your session remains unlocked - please retry loading this queue.',
    retryQueueButton: 'Retry',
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
    searchLabel: 'Search moderation queue',
    searchPlaceholder:
      'Filter by domain, business name, listing title, slug, claimant...',
    searchClearButton: 'Clear',
    searchClearAria: 'Clear search keyword',
    searchMatchCount: (shown, total) => `${shown} of ${total} matching`,
    searchEmptyMessage: (query) => `No items match "${query}".`,
    selectAllVisibleButton: 'Select All Visible',
    clearSelectionButton: 'Clear Selection',
    selectedCountLabel: (n) => `${n} selected`,
    selectedCountWithHiddenLabel: (visible, total) =>
      `${visible} selected (${total} total)`,
    batchApproveButton: (n) => `Approve Selected (${n})`,
    batchRejectButton: (n) => `Reject Selected (${n})`,
    selectItemAria: (label) => `Select ${label}`,
    batchDialogApproveTitle: (n) =>
      `Approve ${n} selected ${n === 1 ? 'item' : 'items'}?`,
    batchDialogRejectTitle: (n) =>
      `Reject ${n} selected ${n === 1 ? 'item' : 'items'}?`,
    batchDialogDescription: (scope, action) => {
      if (scope === 'businesses') {
        return action === 'approve'
          ? 'Selected business profiles will be verified (profile-only; verify primary domains individually per row).'
          : 'Selected business profiles will be moved to suspended status.';
      }
      if (scope === 'claims') {
        return action === 'approve'
          ? 'Selected pending owner claims will be marked verified.'
          : 'Selected pending owner claims will be rejected.';
      }
      if (scope === 'listings') {
        return action === 'approve'
          ? 'Selected business listings will be approved.'
          : 'Selected business listings will be rejected.';
      }
      return action === 'approve'
        ? 'Selected place photos will be approved and published.'
        : 'Selected place photos will be rejected and hidden from public pages.';
    },
    batchNoteLabel: 'Shared moderation note (optional)',
    batchNotePlaceholder: 'Applied to items without an individual note...',
    batchConfirmApproveButton: 'Confirm Approve',
    batchConfirmRejectButton: 'Confirm Reject',
    batchProgressLabel: (completed, total) =>
      `Processing ${completed}/${total}...`,
    batchSummaryAllSucceeded: (action, count) =>
      action === 'approve'
        ? `Approved ${count} ${count === 1 ? 'item' : 'items'} successfully.`
        : `Rejected ${count} ${count === 1 ? 'item' : 'items'} successfully.`,
    batchSummaryPartialFailure: (succeeded, failed, total) =>
      `Batch completed (${total} ${total === 1 ? 'item' : 'items'}): ${succeeded} succeeded, ${failed} failed. Any failed items still in this queue remain selected.`,
    batchSummaryAuthAborted: (succeeded, failed, unattempted, total) =>
      `Batch stopped because session locked (${total} ${total === 1 ? 'item' : 'items'}): ${succeeded} succeeded, ${failed} failed, ${unattempted} not attempted.`,
    batchMoreItemsLabel: (n) => `... and ${n} more`,
    batchFailedItemsHeading: 'Failed items:',
    reviewsLoadingLabel: 'Loading community reviews moderation panel...',
    reviewsLoadErrorTitle: 'Could not load the reviews moderation panel',
    reviewsLoadErrorDescription:
      'The network connection was interrupted or the app bundle was updated. Please retry loading this tab.',
    reviewsRepeatedErrorHint:
      'Loading failed again. Reload the full page to fetch the latest deployment assets.',
    reviewsRetryButton: 'Retry loading',
    reviewsReloadPageButton: 'Reload page',
  },
};

function resolveCopy(locale: string): ModerationCopy {
  if (locale === 'en') return COPY_BY_LOCALE.en;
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
    const tag = locale === 'en' ? 'en-US' : 'vi-VN';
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

const EMPTY_SELECTION_BY_SCOPE: Record<
  ModerationQueueScope,
  readonly string[]
> = {
  photos: [],
  claims: [],
  businesses: [],
  listings: [],
};

const EMPTY_QUEUE_LOAD_ERROR_BY_SCOPE: Record<ModerationQueueScope, boolean> = {
  photos: false,
  claims: false,
  businesses: false,
  listings: false,
};

const EMPTY_QUEUE_LOAD_ERROR_MESSAGE_BY_SCOPE: Record<
  ModerationQueueScope,
  string | null
> = {
  photos: null,
  claims: null,
  businesses: null,
  listings: null,
};

export type ModerationQueueViewState =
  'loading' | 'load_error' | 'empty' | 'search_empty' | 'ready';

export function resolveModerationQueueViewState(params: {
  readonly loading: boolean;
  readonly hasLoadError: boolean;
  readonly totalCount: number;
  readonly filteredCount: number;
}): ModerationQueueViewState {
  if (params.loading) return 'loading';
  if (params.hasLoadError) return 'load_error';
  if (params.totalCount === 0) return 'empty';
  if (params.filteredCount === 0) return 'search_empty';
  return 'ready';
}

export interface ModerationQueueLoadErrorCardProps {
  readonly scope: ModerationQueueScope;
  readonly title: string;
  readonly description: string;
  readonly retryLabel: string;
  readonly disabled?: boolean;
  readonly onRetry: () => void;
}

export function ModerationQueueLoadErrorCard({
  scope,
  title,
  description,
  retryLabel,
  disabled = false,
  onRetry,
}: ModerationQueueLoadErrorCardProps) {
  return (
    <Card
      role="alert"
      data-testid={`moderation-queue-error-${scope}`}
      className="rounded-[14px] bg-surface"
    >
      <CardContent className="flex flex-col items-center gap-[10px] py-[32px] text-center">
        <RouteUiIcon
          name="exclamationTriangle"
          size={24}
          aria-hidden="true"
          className="text-status-warn-fg"
        />
        <h3 className="m-[0px]! text-[15px]! font-bold! text-fg-primary!">
          {title}
        </h3>
        <p className="m-[0px]! max-w-[460px] text-[13px]! leading-[1.55]! text-fg-secondary!">
          {description}
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled}
          onClick={onRetry}
          data-testid={`moderation-queue-retry-${scope}`}
        >
          <RouteUiIcon name="arrowClockwise" aria-hidden="true" />
          <span>{retryLabel}</span>
        </Button>
      </CardContent>
    </Card>
  );
}

export function normalizeModerationSearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .trim();
}

export function tokenizeModerationQuery(query: string): readonly string[] {
  const normalized = normalizeModerationSearchText(query);
  if (!normalized) return [];
  return normalized.split(/\s+/).filter((token) => token.length > 0);
}

function matchesModerationTokens(
  tokens: readonly string[],
  fields: readonly (string | null | undefined)[]
): boolean {
  if (tokens.length === 0) return true;
  const parts: string[] = [];
  for (const field of fields) {
    if (typeof field === 'string' && field.trim().length > 0) {
      parts.push(normalizeModerationSearchText(field));
    }
  }
  if (parts.length === 0) return false;
  const haystack = parts.join(' ');
  return tokens.every((token) => haystack.includes(token));
}

export function filterModerationPhotos(
  photos: readonly AdminPlacePhoto[],
  query: string
): readonly AdminPlacePhoto[] {
  const tokens = tokenizeModerationQuery(query);
  if (tokens.length === 0) return photos;
  return photos.filter((photo) => {
    const { slug } = formatModerationPlaceDisplay(photo);
    return matchesModerationTokens(tokens, [
      photo.id,
      photo.place_id,
      photo.place_title,
      photo.place_slug,
      slug ? `/${slug}` : null,
      photo.uploader_display_name,
      photo.review_id,
      photo.moderation_reason,
      photo.source,
      photo.status,
      photo.url,
    ]);
  });
}

export function filterModerationClaims(
  claims: readonly AdminPlaceClaim[],
  query: string
): readonly AdminPlaceClaim[] {
  const tokens = tokenizeModerationQuery(query);
  if (tokens.length === 0) return claims;
  return claims.filter((claim) => {
    const { slug } = formatModerationPlaceDisplay(claim);
    return matchesModerationTokens(tokens, [
      claim.id,
      claim.item_id,
      claim.place_title,
      claim.place_slug,
      slug ? `/${slug}` : null,
      claim.merchant_id,
      claim.claimant_user_id,
      claim.business_email,
      claim.verification_method,
      claim.status,
      claim.reviewed_by,
      readMetadataString(claim.metadata, 'dns_txt_host'),
      readMetadataString(claim.metadata, 'website_host'),
      readMetadataString(claim.metadata, 'evidence_note'),
      readMetadataString(claim.metadata, 'review_note'),
      readMetadataString(claim.metadata, 'place_name'),
      readMetadataString(claim.metadata, 'item_name'),
      readMetadataString(claim.metadata, 'business_name'),
      readMetadataString(claim.metadata, 'slug'),
      readMetadataString(claim.metadata, 'domain'),
    ]);
  });
}

export function formatModerationPlaceDisplay(item: {
  readonly place_title?: string | null;
  readonly place_slug?: string | null;
}): { readonly title: string | null; readonly slug: string | null } {
  const title =
    typeof item.place_title === 'string' && item.place_title.trim().length > 0
      ? item.place_title.trim()
      : null;
  const rawSlug =
    typeof item.place_slug === 'string'
      ? item.place_slug.trim().replace(/^\/+/, '')
      : '';
  const slug = rawSlug.length > 0 ? rawSlug : null;
  return { title, slug };
}

function formatModerationPlaceIdentity(
  item: {
    readonly place_title?: string | null;
    readonly place_slug?: string | null;
  },
  fallbackId: string
): string | null {
  const { title, slug } = formatModerationPlaceDisplay(item);
  if (title && slug) return `${title} /${slug}`;
  if (title) return `${title} - ${fallbackId}`;
  if (slug) return `/${slug}`;
  return null;
}

export function formatModerationPhotoLabel(photo: AdminPlacePhoto): string {
  const placeIdentity = formatModerationPlaceIdentity(photo, photo.place_id);
  return `${photo.uploader_display_name} (${placeIdentity ?? photo.place_id})`;
}

export function formatModerationClaimLabel(claim: AdminPlaceClaim): string {
  const placeIdentity = formatModerationPlaceIdentity(claim, claim.item_id);
  if (placeIdentity && claim.business_email) {
    return `${placeIdentity} (${claim.business_email})`;
  }
  return placeIdentity ?? claim.business_email ?? claim.item_id;
}

export interface ModerationPlaceSummaryProps {
  readonly placeTitle?: string | null;
  readonly placeSlug?: string | null;
  readonly fallbackId: string;
  readonly fallbackLabel: string;
  readonly testId?: string;
}

export function ModerationPlaceSummary({
  placeTitle,
  placeSlug,
  fallbackId,
  fallbackLabel,
  testId,
}: ModerationPlaceSummaryProps) {
  const { title, slug } = formatModerationPlaceDisplay({
    place_title: placeTitle,
    place_slug: placeSlug,
  });

  if (!title && !slug) {
    return (
      <div
        className="flex min-w-0 flex-wrap items-baseline gap-x-[6px] gap-y-[2px] text-[13px]"
        data-testid={testId}
      >
        <span className="font-semibold text-fg-secondary">
          {fallbackLabel}:
        </span>
        <span className="rate-mono break-all text-fg-primary">
          {fallbackId}
        </span>
      </div>
    );
  }

  return (
    <div
      className="flex min-w-0 flex-wrap items-baseline gap-x-[8px] gap-y-[2px]"
      data-testid={testId}
    >
      {title && (
        <h3 className="m-[0px]! text-[15px]! leading-[1.35]! font-bold! text-fg-primary!">
          {title}
        </h3>
      )}
      {slug && (
        <code className="rate-mono break-all text-[12px] text-fg-secondary">
          /{slug}
        </code>
      )}
    </div>
  );
}

export function filterModerationBusinesses(
  businesses: readonly AdminBusinessRow[],
  query: string
): readonly AdminBusinessRow[] {
  const tokens = tokenizeModerationQuery(query);
  if (tokens.length === 0) return businesses;
  return businesses.filter((biz) =>
    matchesModerationTokens(tokens, [
      biz.id,
      biz.slug,
      biz.name,
      biz.legal_name,
      biz.primary_domain,
      biz.website_url,
      biz.contact_email,
      biz.contact_phone,
      biz.tax_id,
      biz.description,
      biz.country_code,
      biz.primary_type,
      ...biz.business_roles,
      biz.verification_status,
      biz.created_by,
      biz.verified_by,
    ])
  );
}

export function filterModerationBusinessListings(
  listings: readonly AdminBusinessListingRow[],
  query: string
): readonly AdminBusinessListingRow[] {
  const tokens = tokenizeModerationQuery(query);
  if (tokens.length === 0) return listings;
  return listings.filter((listing) =>
    matchesModerationTokens(tokens, [
      listing.id,
      listing.business_id,
      listing.business_name,
      listing.business_domain,
      listing.item_id,
      listing.title,
      listing.category_slug,
      listing.summary,
      listing.website_url,
      listing.address,
      listing.province,
      listing.listing_kind,
      listing.relationship_role,
      listing.status,
      listing.moderation_note,
      listing.created_by,
      listing.reviewed_by,
    ])
  );
}

export function canApplyPhotoBatchAction(
  photo: AdminPlacePhoto,
  action: BatchModerationAction
): boolean {
  return action === 'approve'
    ? photo.status !== 'approved'
    : photo.status !== 'rejected';
}

export function canApplyClaimBatchAction(
  claim: AdminPlaceClaim,
  _action: BatchModerationAction
): boolean {
  return claim.status === 'pending';
}

export function canApplyBusinessBatchAction(
  business: AdminBusinessRow,
  action: BatchModerationAction
): boolean {
  return action === 'approve'
    ? business.verification_status !== 'verified'
    : business.verification_status !== 'suspended';
}

export function canApplyListingBatchAction(
  listing: AdminBusinessListingRow,
  action: BatchModerationAction
): boolean {
  return action === 'approve'
    ? listing.status !== 'approved'
    : listing.status !== 'rejected';
}

export function toggleSelectionId(
  selectedIds: readonly string[],
  id: string
): readonly string[] {
  if (selectedIds.includes(id)) {
    return selectedIds.filter((existing) => existing !== id);
  }
  return [...selectedIds, id];
}

export function selectAllVisibleIds(
  selectedIds: readonly string[],
  visibleSelectableIds: readonly string[]
): readonly string[] {
  const seen = new Set(selectedIds);
  const next = [...selectedIds];
  for (const id of visibleSelectableIds) {
    if (!seen.has(id)) {
      seen.add(id);
      next.push(id);
    }
  }
  return next;
}

export function removeSelectionIds(
  selectedIds: readonly string[],
  idsToRemove: readonly string[]
): readonly string[] {
  if (idsToRemove.length === 0) return selectedIds;
  const toRemove = new Set(idsToRemove);
  return selectedIds.filter((id) => !toRemove.has(id));
}

export function pruneSelectionIds(
  selectedIds: readonly string[],
  existingIds: readonly string[]
): readonly string[] {
  if (selectedIds.length === 0) return selectedIds;
  const existing = new Set(existingIds);
  const next = selectedIds.filter((id) => existing.has(id));
  return next.length === selectedIds.length ? selectedIds : next;
}

export async function runBatchModeration<TItem>(options: {
  readonly scope: ModerationQueueScope;
  readonly action: BatchModerationAction;
  readonly items: readonly TItem[];
  readonly getId: (item: TItem) => string;
  readonly getLabel: (item: TItem) => string;
  readonly executeItem: (item: TItem) => Promise<BatchItemOutcome>;
  readonly fallbackError: string;
  readonly onProgress?: (completed: number, total: number) => void;
  readonly shouldContinue?: () => boolean;
}): Promise<BatchModerationSummary> {
  const {
    scope,
    action,
    items,
    getId,
    getLabel,
    executeItem,
    fallbackError,
    onProgress,
    shouldContinue,
  } = options;
  const succeededIds: string[] = [];
  const failed: BatchItemFailure[] = [];
  let abortedByAuth = false;
  let abortedByCancel = false;
  let authErrorMessage: string | null = null;

  for (let i = 0; i < items.length; i += 1) {
    if (shouldContinue && !shouldContinue()) {
      abortedByCancel = true;
      break;
    }
    const item = items[i]!;
    const id = getId(item);
    const label = getLabel(item);
    try {
      const outcome = await executeItem(item);
      if (outcome.authLocked) {
        abortedByAuth = true;
        authErrorMessage = outcome.error || fallbackError;
        break;
      }
      if (outcome.ok) {
        succeededIds.push(id);
      } else {
        failed.push({
          id,
          label,
          status: outcome.status ?? null,
          code: outcome.code ?? null,
          error: outcome.error || fallbackError,
        });
      }
    } catch {
      failed.push({
        id,
        label,
        status: null,
        code: 'NETWORK_ERROR',
        error: fallbackError,
      });
    }
    if (shouldContinue && !shouldContinue()) {
      abortedByCancel = true;
      break;
    }
    onProgress?.(i + 1, items.length);
  }

  return {
    scope,
    action,
    total: items.length,
    succeededIds,
    failed,
    unattemptedCount: Math.max(
      0,
      items.length - succeededIds.length - failed.length
    ),
    abortedByAuth,
    abortedByCancel,
    authErrorMessage,
  };
}

export function isModerationNotConfiguredResponse(
  status: number,
  code: unknown
): boolean {
  return status === 503 && code === 'MODERATION_NOT_CONFIGURED';
}

export type AdminModerationQueueDataKey =
  'photos' | 'claims' | 'businesses' | 'listings';

export type AdminModerationQueueFetchOutcome<T> =
  | { readonly kind: 'ok'; readonly items: readonly T[] }
  | { readonly kind: 'auth_locked'; readonly error: string }
  | { readonly kind: 'queue_error'; readonly error: string };

export type AdminBusinessesQueueFetchOutcome<T> =
  AdminModerationQueueFetchOutcome<T>;

export type AdminQueueFetchResult =
  'ok' | 'auth_locked' | 'queue_error' | 'stale';

export interface AdminModerationResponseLike extends Pick<
  Response,
  'ok' | 'status' | 'json'
> {
  readonly type?: ResponseType | string;
  readonly headers?: { get?: (name: string) => string | null } | null;
  readonly body?: {
    cancel?: () => unknown;
    getReader?: () => unknown;
  } | null;
  readonly text?: () => Promise<string>;
}

export interface AdminModerationNotice {
  readonly kind: 'success' | 'error' | 'info';
  readonly message: string;
}

export const MAX_ADMIN_MODERATION_QUEUE_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MAX_ADMIN_MODERATION_MUTATION_RESPONSE_BYTES = 64 * 1024;
export const ADMIN_MODERATION_QUEUE_TIMEOUT_MS = 15_000;
export const ADMIN_MODERATION_MUTATION_TIMEOUT_MS = 15_000;

const MAX_ADMIN_MODERATION_TIMEOUT_MS = 60_000;
const MAX_CONTENT_TYPE_LENGTH = 512;
const MAX_CONTENT_LENGTH_HEADER_LENGTH = 64;
const MAX_SERVER_ERROR_MESSAGE_LEN = 240;
const MAX_SERVER_ERROR_CODE_LEN = 80;
const MAX_QUEUE_ITEMS_SCANNED = 500;
const JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const STRICT_CONTENT_LENGTH_RE = /^\d+$/;
const ALLOWED_RESPONSE_TYPES: ReadonlySet<string> = new Set([
  'basic',
  'cors',
  'default',
]);
const BIDI_AND_FORMAT_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const ABORTED_JSON_READ = Symbol('aborted_json_read');
const ABORTED_OR_TIMED_OUT = Symbol('admin_moderation_aborted_or_timed_out');
const TIMEOUT_ABORT_REASON = Symbol('admin_moderation_timeout_abort');
const MODERATION_QUEUE_SCOPES: readonly ModerationQueueScope[] = [
  'photos',
  'claims',
  'businesses',
  'listings',
];

function noop(): void {}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    return !Object.hasOwn(value, '__proto__');
  } catch {
    return false;
  }
}

function isSignalAbortedSafe(signal: AbortSignal | null | undefined): boolean {
  if (!signal) return false;
  try {
    return Boolean(signal.aborted);
  } catch {
    return true;
  }
}

function abortControllerBestEffort(
  controller: AbortController | null | undefined,
  reason?: unknown
): void {
  if (!controller) return;
  try {
    if (reason !== undefined) {
      controller.abort(reason);
    } else {
      controller.abort();
    }
  } catch {
    // Ignore abort errors on custom or already-aborted controllers.
  }
}

function resolveAdminModerationTimeoutMs(
  rawTimeoutMs: number | undefined,
  fallbackMs: number
): number {
  if (
    typeof rawTimeoutMs === 'number' &&
    Number.isFinite(rawTimeoutMs) &&
    rawTimeoutMs >= 1
  ) {
    return Math.min(Math.floor(rawTimeoutMs), MAX_ADMIN_MODERATION_TIMEOUT_MS);
  }
  return fallbackMs;
}

interface AdminModerationResponseMeta {
  readonly ok: boolean;
  readonly status: number;
}

function snapshotAdminModerationResponseMeta(
  res: AdminModerationResponseLike | null | undefined
): AdminModerationResponseMeta | null {
  if (res === null || res === undefined || typeof res !== 'object') {
    return null;
  }
  let ok: unknown;
  let status: unknown;
  let type: unknown;
  try {
    ok = res.ok;
    status = res.status;
    type = res.type;
  } catch {
    return null;
  }
  if (
    typeof ok !== 'boolean' ||
    typeof status !== 'number' ||
    !Number.isInteger(status) ||
    status < 100 ||
    status > 599 ||
    ok !== (status >= 200 && status <= 299)
  ) {
    return null;
  }
  if (type !== undefined) {
    if (
      typeof type !== 'string' ||
      HAS_CONTROL_CHAR_RE.test(type) ||
      HAS_LONE_SURROGATE_RE.test(type)
    ) {
      return null;
    }
    if (!ALLOWED_RESPONSE_TYPES.has(type.trim().toLowerCase())) {
      return null;
    }
  }
  return { ok, status };
}

function isBoundedContentLengthAllowed(
  res: AdminModerationResponseLike,
  maxBytes: number
): boolean {
  let raw: unknown;
  try {
    const headers = res.headers;
    if (headers === undefined || headers === null) return true;
    if (typeof headers.get !== 'function') return false;
    raw = headers.get('content-length');
  } catch {
    return false;
  }
  if (raw === null || raw === undefined) return true;
  if (typeof raw !== 'string') return false;
  if (
    raw.length > MAX_CONTENT_LENGTH_HEADER_LENGTH ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const trimmed = raw.trim();
  if (trimmed === '') return true;
  if (!STRICT_CONTENT_LENGTH_RE.test(trimmed)) return false;
  const declared = Number(trimmed);
  return Number.isSafeInteger(declared) && declared <= maxBytes;
}

interface SafeBridgedAbortSignal {
  readonly signal?: AbortSignal;
  readonly alreadyAborted: boolean;
  readonly cleanup: () => void;
}

function createSafeBridgedAbortSignal(
  signal?: AbortSignal
): SafeBridgedAbortSignal {
  if (!signal) {
    return { signal: undefined, alreadyAborted: false, cleanup: noop };
  }
  if (isSignalAbortedSafe(signal)) {
    return { signal: undefined, alreadyAborted: true, cleanup: noop };
  }
  const bridged = new AbortController();
  let attached = false;
  const onAbort = (): void => {
    abortControllerBestEffort(bridged);
  };
  try {
    signal.addEventListener('abort', onAbort, { once: true });
    attached = true;
  } catch {
    // Ignore hostile or non-standard AbortSignal implementations.
  }
  if (isSignalAbortedSafe(signal)) {
    abortControllerBestEffort(bridged);
    if (attached) {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore hostile or non-standard AbortSignal implementations.
      }
      attached = false;
    }
    return { signal: undefined, alreadyAborted: true, cleanup: noop };
  }
  const cleanup = (): void => {
    if (!attached) return;
    attached = false;
    try {
      signal.removeEventListener('abort', onAbort);
    } catch {
      // Ignore hostile or non-standard AbortSignal implementations.
    }
  };
  return { signal: bridged.signal, alreadyAborted: false, cleanup };
}

async function raceWithAbortSignal<T>(
  work: () => Promise<T>,
  signal: AbortSignal | undefined,
  onAbortCleanup: () => void
): Promise<
  { readonly aborted: true } | { readonly aborted: false; readonly value: T }
> {
  if (isSignalAbortedSafe(signal)) {
    onAbortCleanup();
    return { aborted: true };
  }

  let onAbort: (() => void) | null = null;
  let attached = false;
  const abortPromise: Promise<typeof ABORTED_JSON_READ> | null = signal
    ? new Promise<typeof ABORTED_JSON_READ>((resolve) => {
        if (isSignalAbortedSafe(signal)) {
          onAbortCleanup();
          resolve(ABORTED_JSON_READ);
          return;
        }
        onAbort = () => {
          onAbortCleanup();
          resolve(ABORTED_JSON_READ);
        };
        try {
          signal.addEventListener('abort', onAbort, { once: true });
          attached = true;
        } catch {
          // Ignore hostile or non-standard AbortSignal implementations.
        }
        if (isSignalAbortedSafe(signal)) {
          onAbortCleanup();
          resolve(ABORTED_JSON_READ);
        }
      })
    : null;

  try {
    const workPromise = Promise.resolve().then(work);
    if (abortPromise) {
      workPromise.then(noop, noop);
      const raced = await Promise.race([workPromise, abortPromise]);
      if (raced === ABORTED_JSON_READ || isSignalAbortedSafe(signal)) {
        onAbortCleanup();
        return { aborted: true };
      }
      return { aborted: false, value: raced };
    }
    const value = await workPromise;
    if (isSignalAbortedSafe(signal)) {
      onAbortCleanup();
      return { aborted: true };
    }
    return { aborted: false, value };
  } finally {
    if (signal && onAbort && attached) {
      attached = false;
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore hostile or non-standard AbortSignal implementations.
      }
    }
  }
}

interface LinkedRequestTimeoutGuard {
  readonly signal: AbortSignal;
  readonly racePromise: Promise<typeof ABORTED_OR_TIMED_OUT>;
  readonly didTimeout: () => boolean;
  readonly cleanup: () => void;
}

function createLinkedRequestTimeoutGuard(options: {
  readonly externalSignal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly defaultTimeoutMs: number;
}): LinkedRequestTimeoutGuard {
  const resolvedTimeoutMs = resolveAdminModerationTimeoutMs(
    options.timeoutMs,
    options.defaultTimeoutMs
  );
  const linkedController = new AbortController();
  let timedOut = false;
  let cleanedUp = false;
  let attached = false;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let resolveRace!: (value: typeof ABORTED_OR_TIMED_OUT) => void;
  const racePromise = new Promise<typeof ABORTED_OR_TIMED_OUT>((resolve) => {
    resolveRace = resolve;
  });

  const clearTimer = (): void => {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };

  const onExternalAbort = (): void => {
    clearTimer();
    abortControllerBestEffort(linkedController);
    resolveRace(ABORTED_OR_TIMED_OUT);
  };

  const externalSignal = options.externalSignal;
  if (externalSignal && isSignalAbortedSafe(externalSignal)) {
    abortControllerBestEffort(linkedController);
    resolveRace(ABORTED_OR_TIMED_OUT);
  } else {
    if (externalSignal) {
      try {
        externalSignal.addEventListener('abort', onExternalAbort, {
          once: true,
        });
        attached = true;
      } catch {
        // Ignore hostile or non-standard AbortSignal implementations.
      }
    }
    if (externalSignal && isSignalAbortedSafe(externalSignal)) {
      abortControllerBestEffort(linkedController);
      resolveRace(ABORTED_OR_TIMED_OUT);
    } else {
      timerId = setTimeout(() => {
        timerId = null;
        if (cleanedUp || isSignalAbortedSafe(externalSignal)) {
          return;
        }
        timedOut = true;
        abortControllerBestEffort(linkedController, TIMEOUT_ABORT_REASON);
        resolveRace(ABORTED_OR_TIMED_OUT);
      }, resolvedTimeoutMs);
    }
  }

  const cleanup = (): void => {
    if (cleanedUp) return;
    cleanedUp = true;
    clearTimer();
    if (attached && externalSignal) {
      attached = false;
      try {
        externalSignal.removeEventListener('abort', onExternalAbort);
      } catch {
        // Ignore hostile or non-standard AbortSignal implementations.
      }
    }
  };

  return {
    signal: linkedController.signal,
    racePromise,
    didTimeout: () => timedOut,
    cleanup,
  };
}

function isSuccessHttpStatus(ok: boolean, status: number): boolean {
  return (
    ok === true &&
    typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 200 &&
    status <= 299 &&
    status !== 204 &&
    status !== 205
  );
}

export function sanitizeAdminModerationErrorMessage(
  raw: unknown
): string | null {
  if (typeof raw !== 'string') return null;
  const bounded = sliceUtf16Safe(raw, MAX_SERVER_ERROR_MESSAGE_LEN * 4);
  const cleaned = stripLoneSurrogates(bounded)
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  const capped = sliceUtf16Safe(cleaned, MAX_SERVER_ERROR_MESSAGE_LEN).trim();
  return capped.length > 0 ? capped : null;
}

export function sanitizeAdminModerationErrorCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const bounded = sliceUtf16Safe(raw, MAX_SERVER_ERROR_CODE_LEN * 4);
  const cleaned = stripLoneSurrogates(bounded)
    .replace(BIDI_AND_FORMAT_RE, '')
    .replace(CONTROL_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  const capped = sliceUtf16Safe(cleaned, MAX_SERVER_ERROR_CODE_LEN).trim();
  return capped.length > 0 ? capped : null;
}

export function hasAcceptableAdminModerationJsonContentType(
  res: Pick<AdminModerationResponseLike, 'headers'> | null | undefined
): boolean {
  let headers: AdminModerationResponseLike['headers'];
  try {
    headers = res?.headers;
  } catch {
    return false;
  }
  if (headers === undefined || headers === null) {
    return true;
  }
  let raw: string | null | undefined;
  try {
    if (typeof headers.get !== 'function') {
      return false;
    }
    raw = headers.get('content-type');
  } catch {
    return false;
  }
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.length > MAX_CONTENT_TYPE_LENGTH ||
    raw.includes(',') ||
    HAS_CONTROL_CHAR_RE.test(raw) ||
    HAS_LONE_SURROGATE_RE.test(raw)
  ) {
    return false;
  }
  const mediaType = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return JSON_MEDIA_TYPE_RE.test(mediaType);
}

async function readAdminModerationJsonSafely(
  res: AdminModerationResponseLike,
  maxBytes: number,
  signal?: AbortSignal
): Promise<Record<string, unknown> | null> {
  let cancelled = false;
  const cancelOnce = (): void => {
    if (cancelled) return;
    cancelled = true;
    cancelUnreadResponseBody(res);
  };

  if (isSignalAbortedSafe(signal)) {
    cancelOnce();
    return null;
  }
  if (
    typeof maxBytes !== 'number' ||
    !Number.isFinite(maxBytes) ||
    maxBytes < 0
  ) {
    cancelOnce();
    return null;
  }
  const effectiveMaxBytes = Math.floor(maxBytes);

  if (!isBoundedContentLengthAllowed(res, effectiveMaxBytes)) {
    cancelOnce();
    return null;
  }
  if (isSignalAbortedSafe(signal)) {
    cancelOnce();
    return null;
  }

  let bodyIsNullish = false;
  let hasStreamBody = false;
  try {
    const body = res.body;
    bodyIsNullish = body == null;
    const rawGetReader = bodyIsNullish ? undefined : body?.getReader;
    if (
      !bodyIsNullish &&
      rawGetReader !== undefined &&
      typeof rawGetReader !== 'function'
    ) {
      cancelOnce();
      return null;
    }
    hasStreamBody = !bodyIsNullish && typeof rawGetReader === 'function';
  } catch {
    cancelOnce();
    return null;
  }

  let textFn: unknown;
  try {
    textFn = res.text;
  } catch {
    cancelOnce();
    return null;
  }
  const hasTextMethod = typeof textFn === 'function';

  let parsed: unknown;
  if (hasStreamBody || (bodyIsNullish && hasTextMethod)) {
    const bridged = createSafeBridgedAbortSignal(signal);
    if (bridged.alreadyAborted) {
      bridged.cleanup();
      cancelOnce();
      return null;
    }
    let bounded: Awaited<ReturnType<typeof readBoundedJsonResponse>>;
    try {
      bounded = await readBoundedJsonResponse(
        res as unknown as Response,
        effectiveMaxBytes,
        bridged.signal
      );
    } catch {
      cancelOnce();
      return null;
    } finally {
      bridged.cleanup();
    }
    if (!bounded.ok || isSignalAbortedSafe(signal)) {
      return null;
    }
    parsed = bounded.value;
  } else if (hasTextMethod) {
    try {
      const raced = await raceWithAbortSignal(
        () => (textFn as (this: unknown) => Promise<unknown>).call(res),
        signal,
        cancelOnce
      );
      if (raced.aborted) {
        return null;
      }
      if (typeof raced.value !== 'string') {
        cancelOnce();
        return null;
      }
      const rawText = raced.value;
      if (
        rawText.length > effectiveMaxBytes ||
        new TextEncoder().encode(rawText).byteLength > effectiveMaxBytes
      ) {
        cancelOnce();
        return null;
      }
      parsed = JSON.parse(rawText) as unknown;
    } catch {
      cancelOnce();
      return null;
    }
  } else {
    let jsonFn: unknown;
    try {
      jsonFn = res.json;
    } catch {
      cancelOnce();
      return null;
    }
    if (typeof jsonFn !== 'function') {
      cancelOnce();
      return null;
    }
    try {
      const raced = await raceWithAbortSignal(
        () => (jsonFn as (this: unknown) => Promise<unknown>).call(res),
        signal,
        cancelOnce
      );
      if (raced.aborted) {
        return null;
      }
      parsed = raced.value;
    } catch {
      cancelOnce();
      return null;
    }
    if (!isSafePlainRecord(parsed)) {
      cancelOnce();
      return null;
    }
    try {
      const serialized = JSON.stringify(parsed);
      if (
        typeof serialized !== 'string' ||
        serialized.length > effectiveMaxBytes ||
        new TextEncoder().encode(serialized).byteLength > effectiveMaxBytes
      ) {
        cancelOnce();
        return null;
      }
    } catch {
      cancelOnce();
      return null;
    }
  }

  if (isSignalAbortedSafe(signal)) {
    return null;
  }
  return isSafePlainRecord(parsed) ? parsed : null;
}

export function shouldUnlockFromQueueFetchResults(
  results: readonly AdminQueueFetchResult[]
): boolean {
  if (results.includes('auth_locked') || results.includes('stale')) {
    return false;
  }
  return results.includes('ok');
}

export async function parseAdminModerationQueueResponse<T>(
  res: AdminModerationResponseLike,
  dataKey: AdminModerationQueueDataKey,
  messages: {
    readonly unauthorizedError: string;
    readonly notConfiguredError: string;
    readonly genericError: string;
  },
  signal?: AbortSignal
): Promise<AdminModerationQueueFetchOutcome<T>> {
  if (isSignalAbortedSafe(signal)) {
    cancelUnreadResponseBody(res);
    return { kind: 'queue_error', error: messages.genericError };
  }
  const meta = snapshotAdminModerationResponseMeta(res);
  if (isSignalAbortedSafe(signal) || !meta) {
    cancelUnreadResponseBody(res);
    return { kind: 'queue_error', error: messages.genericError };
  }
  if (meta.status === 401) {
    cancelUnreadResponseBody(res);
    return { kind: 'auth_locked', error: messages.unauthorizedError };
  }
  if (meta.status === 204 || meta.status === 205) {
    cancelUnreadResponseBody(res);
    return { kind: 'queue_error', error: messages.genericError };
  }
  if (!hasAcceptableAdminModerationJsonContentType(res)) {
    cancelUnreadResponseBody(res);
    return { kind: 'queue_error', error: messages.genericError };
  }
  if (isSignalAbortedSafe(signal)) {
    cancelUnreadResponseBody(res);
    return { kind: 'queue_error', error: messages.genericError };
  }

  const json = await readAdminModerationJsonSafely(
    res,
    MAX_ADMIN_MODERATION_QUEUE_RESPONSE_BYTES,
    signal
  );
  if (isSignalAbortedSafe(signal)) {
    return { kind: 'queue_error', error: messages.genericError };
  }
  const rawCode = json ? readSafeOwnProp(json, 'code') : undefined;

  if (isModerationNotConfiguredResponse(meta.status, rawCode)) {
    return { kind: 'auth_locked', error: messages.notConfiguredError };
  }

  const okField = json ? readSafeOwnProp(json, 'ok') : undefined;
  const sanitizedError = json
    ? sanitizeAdminModerationErrorMessage(readSafeOwnProp(json, 'error'))
    : null;

  if (!isSuccessHttpStatus(meta.ok, meta.status) || !json || okField !== true) {
    return {
      kind: 'queue_error',
      error: sanitizedError ?? messages.genericError,
    };
  }

  const data = readSafeOwnProp(json, 'data');
  if (!isSafePlainRecord(data)) {
    return { kind: 'queue_error', error: messages.genericError };
  }

  const rawList = readSafeOwnProp(data, dataKey);
  if (!safeIsArray(rawList)) {
    return { kind: 'queue_error', error: messages.genericError };
  }

  const items: T[] = [];
  forEachOwnArrayEntry(rawList, MAX_QUEUE_ITEMS_SCANNED, (entry) => {
    if (isSafePlainRecord(entry)) {
      appendItem(items, entry as T);
    }
  });

  return {
    kind: 'ok',
    items,
  };
}

export async function parseAdminBusinessesQueueResponse<T>(
  res: AdminModerationResponseLike,
  dataKey: 'businesses' | 'listings',
  messages: {
    readonly unauthorizedError: string;
    readonly notConfiguredError: string;
    readonly genericError: string;
  },
  signal?: AbortSignal
): Promise<AdminBusinessesQueueFetchOutcome<T>> {
  return parseAdminModerationQueueResponse<T>(res, dataKey, messages, signal);
}

export async function parseAdminModerationMutationResponse(
  res: AdminModerationResponseLike,
  messages: {
    readonly unauthorizedError: string;
    readonly notConfiguredError: string;
    readonly genericError: string;
  },
  mapError?: (status: number, payload: ApiErrorPayload | null) => string,
  signal?: AbortSignal
): Promise<BatchItemOutcome> {
  if (isSignalAbortedSafe(signal)) {
    cancelUnreadResponseBody(res);
    return {
      ok: false,
      status: null,
      code: null,
      error: messages.genericError,
    };
  }
  const meta = snapshotAdminModerationResponseMeta(res);
  if (isSignalAbortedSafe(signal) || !meta) {
    cancelUnreadResponseBody(res);
    return {
      ok: false,
      status: null,
      code: null,
      error: messages.genericError,
    };
  }
  if (meta.status === 401) {
    cancelUnreadResponseBody(res);
    return {
      ok: false,
      authLocked: true,
      status: 401,
      code: 'UNAUTHORIZED',
      error: messages.unauthorizedError,
    };
  }
  if (meta.status === 204 || meta.status === 205) {
    cancelUnreadResponseBody(res);
    return {
      ok: false,
      status: meta.status,
      code: null,
      error: messages.genericError,
    };
  }
  if (!hasAcceptableAdminModerationJsonContentType(res)) {
    cancelUnreadResponseBody(res);
    return {
      ok: false,
      status: meta.status,
      code: null,
      error: messages.genericError,
    };
  }
  if (isSignalAbortedSafe(signal)) {
    cancelUnreadResponseBody(res);
    return {
      ok: false,
      status: meta.status,
      code: null,
      error: messages.genericError,
    };
  }

  const json = await readAdminModerationJsonSafely(
    res,
    MAX_ADMIN_MODERATION_MUTATION_RESPONSE_BYTES,
    signal
  );
  if (isSignalAbortedSafe(signal)) {
    return {
      ok: false,
      status: meta.status,
      code: null,
      error: messages.genericError,
    };
  }
  const rawCode = json ? readSafeOwnProp(json, 'code') : undefined;
  if (isModerationNotConfiguredResponse(meta.status, rawCode)) {
    return {
      ok: false,
      authLocked: true,
      status: 503,
      code: 'MODERATION_NOT_CONFIGURED',
      error: messages.notConfiguredError,
    };
  }

  const okField = json ? readSafeOwnProp(json, 'ok') : undefined;
  const sanitizedCode = sanitizeAdminModerationErrorCode(rawCode);
  const sanitizedError = json
    ? sanitizeAdminModerationErrorMessage(readSafeOwnProp(json, 'error'))
    : null;

  if (!isSuccessHttpStatus(meta.ok, meta.status) || !json || okField !== true) {
    const sanitizedPayload: ApiErrorPayload | null = json
      ? {
          ok: okField === true,
          ...(sanitizedCode !== null ? { code: sanitizedCode } : {}),
          ...(sanitizedError !== null ? { error: sanitizedError } : {}),
        }
      : null;

    let mappedError: string | null = null;
    if (mapError) {
      try {
        mappedError = sanitizeAdminModerationErrorMessage(
          mapError(meta.status, sanitizedPayload)
        );
      } catch {
        mappedError = null;
      }
    }

    return {
      ok: false,
      status: meta.status,
      code: sanitizedCode,
      error: mappedError ?? sanitizedError ?? messages.genericError,
    };
  }

  return { ok: true };
}

export function mapAdminClaimModerationError(
  status: number,
  payload: ApiErrorPayload | null,
  messages: {
    readonly claimDnsNotVerifiedError: string;
    readonly claimAlreadyVerifiedError: string;
    readonly claimInvalidTransitionError: string;
    readonly claimStateConflictError: string;
    readonly genericError: string;
  }
): string {
  const code = payload?.code;
  if (status === 409) {
    if (code === 'DNS_TXT_NOT_VERIFIED') {
      return messages.claimDnsNotVerifiedError;
    }
    if (code === 'ALREADY_VERIFIED') {
      return messages.claimAlreadyVerifiedError;
    }
    if (code === 'INVALID_STATE_TRANSITION') {
      return messages.claimInvalidTransitionError;
    }
    if (code === 'CLAIM_STATE_CONFLICT') {
      return messages.claimStateConflictError;
    }
  }
  return payload?.error || messages.genericError;
}

export function mapAdminBusinessModerationError(
  status: number,
  payload: ApiErrorPayload | null,
  messages: {
    readonly businessDomainConflictError: string;
    readonly genericError: string;
  }
): string {
  if (status === 409 && payload?.code === 'DOMAIN_ALREADY_VERIFIED') {
    return messages.businessDomainConflictError;
  }
  return payload?.error || messages.genericError;
}

export function mapAdminBusinessListingModerationError(
  status: number,
  payload: ApiErrorPayload | null,
  messages: {
    readonly listingExclusiveRoleConflictError: string;
    readonly genericError: string;
  }
): string {
  if (status === 409 && payload?.code === 'EXCLUSIVE_ROLE_CONFLICT') {
    return messages.listingExclusiveRoleConflictError;
  }
  return payload?.error || messages.genericError;
}

export interface AdminModerationQueueFetchParams<
  T extends { readonly id: string },
> {
  readonly scope: ModerationQueueScope;
  readonly url: string;
  readonly secret: string;
  readonly messages: {
    readonly unauthorizedError: string;
    readonly notConfiguredError: string;
    readonly genericError: string;
  };
  readonly parseResponse: (
    res: AdminModerationResponseLike,
    signal: AbortSignal
  ) => Promise<AdminModerationQueueFetchOutcome<T>>;
  readonly refs: {
    readonly mountedRef: { current: boolean };
    readonly sessionGenerationRef: { current: number };
    readonly fetchSeqRef: { current: Record<ModerationQueueScope, number> };
    readonly fetchAbortRef: {
      current: Record<ModerationQueueScope, AbortController | null>;
    };
  };
  readonly callbacks: {
    readonly setLoading: (value: boolean) => void;
    readonly setQueueError: (hasError: boolean, message: string | null) => void;
    readonly setItems: (items: readonly T[]) => void;
    readonly pruneSelection: (ids: readonly string[]) => void;
    readonly setStatusNotice: (notice: AdminModerationNotice) => void;
    readonly lockWithError: (message: string | null) => void;
  };
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly suppressErrorNotice?: boolean;
}

export async function executeAdminModerationQueueFetch<
  T extends { readonly id: string },
>({
  scope,
  url,
  secret,
  messages,
  parseResponse,
  refs,
  callbacks,
  timeoutMs,
  fetchImpl,
  suppressErrorNotice = false,
}: AdminModerationQueueFetchParams<T>): Promise<AdminQueueFetchResult> {
  if (!refs.mountedRef.current) return 'stale';

  const startGen = refs.sessionGenerationRef.current;
  abortControllerBestEffort(refs.fetchAbortRef.current[scope]);
  const controller = new AbortController();
  refs.fetchAbortRef.current[scope] = controller;
  const seq = (refs.fetchSeqRef.current[scope] += 1);

  const isCallerStale = () =>
    !refs.mountedRef.current ||
    refs.sessionGenerationRef.current !== startGen ||
    refs.fetchSeqRef.current[scope] !== seq ||
    isSignalAbortedSafe(controller.signal);

  const surfaceQueueError = (errorMessage: string): 'queue_error' => {
    callbacks.setQueueError(true, errorMessage);
    if (!suppressErrorNotice) {
      callbacks.setStatusNotice({
        kind: 'error',
        message: errorMessage,
      });
    }
    return 'queue_error';
  };

  callbacks.setLoading(true);
  callbacks.setQueueError(false, null);

  const guard = createLinkedRequestTimeoutGuard({
    externalSignal: controller.signal,
    timeoutMs,
    defaultTimeoutMs: ADMIN_MODERATION_QUEUE_TIMEOUT_MS,
  });

  try {
    let raceEnded = false;
    let responseHandled = false;
    const fetchPromise = Promise.resolve(
      fetchImpl
        ? fetchImpl(url, {
            method: 'GET',
            cache: 'no-store',
            redirect: 'error',
            headers: {
              'X-Rate-Moderation-Secret': secret,
            },
            signal: guard.signal,
          })
        : fetch(url, {
            method: 'GET',
            cache: 'no-store',
            redirect: 'error',
            headers: {
              'X-Rate-Moderation-Secret': secret,
            },
            signal: guard.signal,
          })
    );
    fetchPromise.then((lateRes) => {
      if (raceEnded && !responseHandled) {
        cancelUnreadResponseBody(lateRes);
      }
    }, noop);

    const raced = await Promise.race([fetchPromise, guard.racePromise]);
    raceEnded = true;
    if (raced === ABORTED_OR_TIMED_OUT) {
      if (isCallerStale()) {
        return 'stale';
      }
      if (guard.didTimeout()) {
        return surfaceQueueError(messages.genericError);
      }
      return 'stale';
    }

    responseHandled = true;
    const res = raced;
    if (isCallerStale()) {
      cancelUnreadResponseBody(res);
      return 'stale';
    }
    if (guard.didTimeout()) {
      cancelUnreadResponseBody(res);
      return surfaceQueueError(messages.genericError);
    }

    const parsePromise = Promise.resolve(parseResponse(res, guard.signal));
    parsePromise.then(noop, noop);
    const parsedRaced = await Promise.race([parsePromise, guard.racePromise]);
    if (parsedRaced === ABORTED_OR_TIMED_OUT) {
      cancelUnreadResponseBody(res);
      if (isCallerStale()) {
        return 'stale';
      }
      return surfaceQueueError(messages.genericError);
    }

    const outcome = parsedRaced;
    if (isCallerStale()) {
      return 'stale';
    }
    if (guard.didTimeout()) {
      return surfaceQueueError(messages.genericError);
    }

    if (outcome.kind === 'auth_locked') {
      callbacks.lockWithError(outcome.error);
      return 'auth_locked';
    }

    if (outcome.kind === 'queue_error') {
      return surfaceQueueError(outcome.error);
    }

    const list = outcome.items;
    callbacks.setItems(list);
    callbacks.setQueueError(false, null);
    callbacks.pruneSelection(list.map((item) => item.id));
    return 'ok';
  } catch {
    if (isCallerStale()) {
      return 'stale';
    }
    return surfaceQueueError(messages.genericError);
  } finally {
    guard.cleanup();
    if (refs.fetchAbortRef.current[scope] === controller) {
      refs.fetchAbortRef.current[scope] = null;
    }
    if (
      refs.mountedRef.current &&
      refs.sessionGenerationRef.current === startGen &&
      refs.fetchSeqRef.current[scope] === seq
    ) {
      callbacks.setLoading(false);
    }
  }
}

export interface AdminModerationUnlockParams {
  readonly candidateSecret: string;
  readonly secretRequiredError: string;
  readonly refs: {
    readonly mountedRef: { current: boolean };
    readonly sessionGenerationRef: { current: number };
    readonly unlockingRef: { current: boolean };
  };
  readonly callbacks: {
    readonly setUnlocking: (value: boolean) => void;
    readonly setAuthError: (message: string | null) => void;
    readonly setStatusNotice: (notice: AdminModerationNotice | null) => void;
    readonly onUnlocked: (secret: string) => void;
    readonly fetchQueues: (
      cleanedSecret: string
    ) => Promise<readonly AdminQueueFetchResult[]>;
  };
}

export async function executeAdminModerationUnlock({
  candidateSecret,
  secretRequiredError,
  refs,
  callbacks,
}: AdminModerationUnlockParams): Promise<
  'locked' | 'empty' | 'unlocked' | 'failed'
> {
  if (refs.unlockingRef.current || !refs.mountedRef.current) {
    return 'locked';
  }
  const cleaned = candidateSecret.trim();
  if (!cleaned) {
    callbacks.setAuthError(secretRequiredError);
    return 'empty';
  }

  refs.unlockingRef.current = true;
  const unlockStartGen = refs.sessionGenerationRef.current;
  callbacks.setUnlocking(true);
  callbacks.setAuthError(null);
  callbacks.setStatusNotice(null);

  try {
    const results = await callbacks.fetchQueues(cleaned);
    if (
      refs.mountedRef.current &&
      refs.sessionGenerationRef.current === unlockStartGen &&
      shouldUnlockFromQueueFetchResults(results)
    ) {
      callbacks.onUnlocked(cleaned);
      return 'unlocked';
    }
    return 'failed';
  } finally {
    if (refs.sessionGenerationRef.current === unlockStartGen) {
      refs.unlockingRef.current = false;
      if (refs.mountedRef.current) {
        callbacks.setUnlocking(false);
      }
    }
  }
}

async function settleAdminModerationPatchFetch(options: {
  readonly guard: LinkedRequestTimeoutGuard;
  readonly isStaleSession: () => boolean;
  readonly messages: {
    readonly unauthorizedError: string;
    readonly notConfiguredError: string;
    readonly genericError: string;
  };
  readonly mapError?: (
    status: number,
    payload: ApiErrorPayload | null
  ) => string;
  readonly startFetch: () => Promise<Response>;
}): Promise<BatchItemOutcome> {
  const { guard, isStaleSession, messages, mapError, startFetch } = options;
  let raceEnded = false;
  let responseHandled = false;
  try {
    const fetchPromise = Promise.resolve(startFetch());
    fetchPromise.then((lateRes) => {
      if (raceEnded && !responseHandled) {
        cancelUnreadResponseBody(lateRes);
      }
    }, noop);

    const raced = await Promise.race([fetchPromise, guard.racePromise]);
    raceEnded = true;
    if (raced === ABORTED_OR_TIMED_OUT) {
      if (isStaleSession()) {
        return {
          ok: false,
          status: null,
          code: 'STALE_SESSION',
          error: messages.genericError,
        };
      }
      return {
        ok: false,
        status: null,
        code: 'REQUEST_TIMEOUT',
        error: messages.genericError,
      };
    }

    responseHandled = true;
    const res = raced;
    if (isStaleSession()) {
      cancelUnreadResponseBody(res);
      return {
        ok: false,
        status: null,
        code: 'STALE_SESSION',
        error: messages.genericError,
      };
    }
    if (guard.didTimeout()) {
      cancelUnreadResponseBody(res);
      return {
        ok: false,
        status: null,
        code: 'REQUEST_TIMEOUT',
        error: messages.genericError,
      };
    }

    const parsePromise = Promise.resolve(
      parseAdminModerationMutationResponse(
        res,
        {
          unauthorizedError: messages.unauthorizedError,
          notConfiguredError: messages.notConfiguredError,
          genericError: messages.genericError,
        },
        mapError,
        guard.signal
      )
    );
    parsePromise.then(noop, noop);
    const parsedRaced = await Promise.race([parsePromise, guard.racePromise]);
    if (parsedRaced === ABORTED_OR_TIMED_OUT) {
      cancelUnreadResponseBody(res);
      if (isStaleSession()) {
        return {
          ok: false,
          status: null,
          code: 'STALE_SESSION',
          error: messages.genericError,
        };
      }
      return {
        ok: false,
        status: null,
        code: 'REQUEST_TIMEOUT',
        error: messages.genericError,
      };
    }

    if (isStaleSession()) {
      return {
        ok: false,
        status: null,
        code: 'STALE_SESSION',
        error: messages.genericError,
      };
    }
    if (guard.didTimeout()) {
      return {
        ok: false,
        status: null,
        code: 'REQUEST_TIMEOUT',
        error: messages.genericError,
      };
    }
    return parsedRaced;
  } catch {
    if (isStaleSession()) {
      return {
        ok: false,
        status: null,
        code: 'STALE_SESSION',
        error: messages.genericError,
      };
    }
    if (guard.didTimeout()) {
      return {
        ok: false,
        status: null,
        code: 'REQUEST_TIMEOUT',
        error: messages.genericError,
      };
    }
    return {
      ok: false,
      status: null,
      code: 'NETWORK_ERROR',
      error: messages.genericError,
    };
  } finally {
    guard.cleanup();
  }
}

export async function executeAdminBusinessModerationPatch(params: {
  readonly secret: string;
  readonly business: AdminBusinessRow;
  readonly nextStatus: AdminBusinessTransitionStatus;
  readonly verifyDomain: boolean;
  readonly messages: {
    readonly unauthorizedError: string;
    readonly notConfiguredError: string;
    readonly genericError: string;
    readonly businessDomainConflictError: string;
  };
  readonly refs: {
    readonly mountedRef: { current: boolean };
    readonly sessionGenerationRef: { current: number };
  };
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}): Promise<BatchItemOutcome> {
  const {
    secret,
    business,
    nextStatus,
    verifyDomain,
    messages,
    refs,
    timeoutMs,
    fetchImpl,
  } = params;
  const startGen = refs.sessionGenerationRef.current;
  const isStaleSession = () =>
    !refs.mountedRef.current || refs.sessionGenerationRef.current !== startGen;
  const body = JSON.stringify({
    entity: 'business',
    business_id: business.id,
    status: nextStatus,
    verify_domain: verifyDomain,
  });

  // Do not abort already-dispatched user-confirmed PATCH mutations on unmount;
  // only abort on per-request timeout and cancel unread response bodies on unmount/stale session.
  const guard = createLinkedRequestTimeoutGuard({
    timeoutMs,
    defaultTimeoutMs: ADMIN_MODERATION_MUTATION_TIMEOUT_MS,
  });

  return settleAdminModerationPatchFetch({
    guard,
    isStaleSession,
    messages,
    mapError: (status, payload) =>
      mapAdminBusinessModerationError(status, payload, {
        businessDomainConflictError: messages.businessDomainConflictError,
        genericError: messages.genericError,
      }),
    startFetch: () =>
      fetchImpl
        ? fetchImpl('/api/v1/rate/admin/businesses', {
            method: 'PATCH',
            cache: 'no-store',
            redirect: 'error',
            headers: {
              'Content-Type': 'application/json',
              'X-Rate-Moderation-Secret': secret,
            },
            signal: guard.signal,
            body,
          })
        : fetch('/api/v1/rate/admin/businesses', {
            method: 'PATCH',
            cache: 'no-store',
            redirect: 'error',
            headers: {
              'Content-Type': 'application/json',
              'X-Rate-Moderation-Secret': secret,
            },
            signal: guard.signal,
            body,
          }),
  });
}

export async function executeAdminBusinessListingModerationPatch(params: {
  readonly secret: string;
  readonly listing: AdminBusinessListingRow;
  readonly nextStatus: AdminListingTransitionStatus;
  readonly resolvedNote: string;
  readonly itemId: string;
  readonly messages: {
    readonly unauthorizedError: string;
    readonly notConfiguredError: string;
    readonly genericError: string;
    readonly listingExclusiveRoleConflictError: string;
  };
  readonly refs: {
    readonly mountedRef: { current: boolean };
    readonly sessionGenerationRef: { current: number };
  };
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}): Promise<BatchItemOutcome> {
  const {
    secret,
    listing,
    nextStatus,
    resolvedNote,
    itemId,
    messages,
    refs,
    timeoutMs,
    fetchImpl,
  } = params;
  const startGen = refs.sessionGenerationRef.current;
  const isStaleSession = () =>
    !refs.mountedRef.current || refs.sessionGenerationRef.current !== startGen;
  const payloadBody: Record<string, unknown> = {
    entity: 'listing',
    listing_id: listing.id,
    status: nextStatus,
  };
  if (resolvedNote.length > 0) {
    payloadBody.moderation_note = resolvedNote.slice(0, 1000);
  }
  if (itemId.length > 0) {
    payloadBody.item_id = itemId;
  }
  const body = JSON.stringify(payloadBody);

  const guard = createLinkedRequestTimeoutGuard({
    timeoutMs,
    defaultTimeoutMs: ADMIN_MODERATION_MUTATION_TIMEOUT_MS,
  });

  return settleAdminModerationPatchFetch({
    guard,
    isStaleSession,
    messages,
    mapError: (status, payload) =>
      mapAdminBusinessListingModerationError(status, payload, {
        listingExclusiveRoleConflictError:
          messages.listingExclusiveRoleConflictError,
        genericError: messages.genericError,
      }),
    startFetch: () =>
      fetchImpl
        ? fetchImpl('/api/v1/rate/admin/businesses', {
            method: 'PATCH',
            cache: 'no-store',
            redirect: 'error',
            headers: {
              'Content-Type': 'application/json',
              'X-Rate-Moderation-Secret': secret,
            },
            signal: guard.signal,
            body,
          })
        : fetch('/api/v1/rate/admin/businesses', {
            method: 'PATCH',
            cache: 'no-store',
            redirect: 'error',
            headers: {
              'Content-Type': 'application/json',
              'X-Rate-Moderation-Secret': secret,
            },
            signal: guard.signal,
            body,
          }),
  });
}

export async function executeAdminPhotoModerationPatch(params: {
  readonly secret: string;
  readonly photo: AdminPlacePhoto;
  readonly action: 'approve' | 'reject' | 'delete';
  readonly resolvedReason: string;
  readonly messages: {
    readonly unauthorizedError: string;
    readonly notConfiguredError: string;
    readonly genericError: string;
  };
  readonly refs: {
    readonly mountedRef: { current: boolean };
    readonly sessionGenerationRef: { current: number };
  };
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}): Promise<BatchItemOutcome> {
  const {
    secret,
    photo,
    action,
    resolvedReason,
    messages,
    refs,
    timeoutMs,
    fetchImpl,
  } = params;
  const startGen = refs.sessionGenerationRef.current;
  const isStaleSession = () =>
    !refs.mountedRef.current || refs.sessionGenerationRef.current !== startGen;
  const payloadBody: Record<string, unknown> = {
    photo_id: photo.id,
    action,
  };
  if (action === 'reject' && resolvedReason.length > 0) {
    payloadBody.moderation_reason = resolvedReason.slice(0, 500);
  }
  const body = JSON.stringify(payloadBody);

  const guard = createLinkedRequestTimeoutGuard({
    timeoutMs,
    defaultTimeoutMs: ADMIN_MODERATION_MUTATION_TIMEOUT_MS,
  });

  return settleAdminModerationPatchFetch({
    guard,
    isStaleSession,
    messages,
    startFetch: () =>
      fetchImpl
        ? fetchImpl('/api/v1/rate/admin/place-photos', {
            method: 'PATCH',
            cache: 'no-store',
            redirect: 'error',
            headers: {
              'Content-Type': 'application/json',
              'X-Rate-Moderation-Secret': secret,
            },
            signal: guard.signal,
            body,
          })
        : fetch('/api/v1/rate/admin/place-photos', {
            method: 'PATCH',
            cache: 'no-store',
            redirect: 'error',
            headers: {
              'Content-Type': 'application/json',
              'X-Rate-Moderation-Secret': secret,
            },
            signal: guard.signal,
            body,
          }),
  });
}

export async function executeAdminClaimModerationPatch(params: {
  readonly secret: string;
  readonly claim: AdminPlaceClaim;
  readonly nextStatus: 'verified' | 'rejected' | 'revoked';
  readonly resolvedNote: string;
  readonly messages: {
    readonly unauthorizedError: string;
    readonly notConfiguredError: string;
    readonly genericError: string;
    readonly claimDnsNotVerifiedError: string;
    readonly claimAlreadyVerifiedError: string;
    readonly claimInvalidTransitionError: string;
    readonly claimStateConflictError: string;
  };
  readonly refs: {
    readonly mountedRef: { current: boolean };
    readonly sessionGenerationRef: { current: number };
  };
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}): Promise<BatchItemOutcome> {
  const {
    secret,
    claim,
    nextStatus,
    resolvedNote,
    messages,
    refs,
    timeoutMs,
    fetchImpl,
  } = params;
  const startGen = refs.sessionGenerationRef.current;
  const isStaleSession = () =>
    !refs.mountedRef.current || refs.sessionGenerationRef.current !== startGen;
  const payloadBody: Record<string, unknown> = {
    claim_id: claim.id,
    status: nextStatus,
  };
  if (resolvedNote.length > 0) {
    payloadBody.note = resolvedNote.slice(0, 500);
  }
  const body = JSON.stringify(payloadBody);

  const guard = createLinkedRequestTimeoutGuard({
    timeoutMs,
    defaultTimeoutMs: ADMIN_MODERATION_MUTATION_TIMEOUT_MS,
  });

  return settleAdminModerationPatchFetch({
    guard,
    isStaleSession,
    messages,
    mapError: (status, payload) =>
      mapAdminClaimModerationError(status, payload, {
        claimDnsNotVerifiedError: messages.claimDnsNotVerifiedError,
        claimAlreadyVerifiedError: messages.claimAlreadyVerifiedError,
        claimInvalidTransitionError: messages.claimInvalidTransitionError,
        claimStateConflictError: messages.claimStateConflictError,
        genericError: messages.genericError,
      }),
    startFetch: () =>
      fetchImpl
        ? fetchImpl('/api/v1/rate/admin/place-claims', {
            method: 'PATCH',
            cache: 'no-store',
            redirect: 'error',
            headers: {
              'Content-Type': 'application/json',
              'X-Rate-Moderation-Secret': secret,
            },
            signal: guard.signal,
            body,
          })
        : fetch('/api/v1/rate/admin/place-claims', {
            method: 'PATCH',
            cache: 'no-store',
            redirect: 'error',
            headers: {
              'Content-Type': 'application/json',
              'X-Rate-Moderation-Secret': secret,
            },
            signal: guard.signal,
            body,
          }),
  });
}

export interface AdminModerationSingleMutationParams {
  readonly itemId: string;
  readonly activeSecret: string | null;
  readonly batchRunning: boolean;
  readonly messages: {
    readonly unauthorizedError: string;
    readonly genericError: string;
  };
  readonly refs: {
    readonly mountedRef: { current: boolean };
    readonly sessionGenerationRef: { current: number };
    readonly busyRef: { current: boolean };
    readonly batchRunningRef: { current: boolean };
  };
  readonly callbacks: {
    readonly setBusyId: (id: string | null) => void;
    readonly setStatusNotice: (notice: AdminModerationNotice | null) => void;
    readonly lockWithError: (message: string | null) => void;
    readonly executeRequest: () => Promise<BatchItemOutcome>;
    readonly onSuccess: () => void;
    readonly refreshQueue: () => Promise<unknown>;
  };
}

export async function executeAdminModerationSingleMutation({
  itemId,
  activeSecret,
  batchRunning,
  messages,
  refs,
  callbacks,
}: AdminModerationSingleMutationParams): Promise<
  'locked' | 'stale' | 'auth_locked' | 'error' | 'ok'
> {
  if (
    !activeSecret ||
    !refs.mountedRef.current ||
    refs.busyRef.current ||
    batchRunning ||
    refs.batchRunningRef.current
  ) {
    return 'locked';
  }

  refs.busyRef.current = true;
  const startGen = refs.sessionGenerationRef.current;
  callbacks.setBusyId(itemId);
  callbacks.setStatusNotice(null);

  try {
    const outcome = await callbacks.executeRequest();
    if (
      !refs.mountedRef.current ||
      refs.sessionGenerationRef.current !== startGen
    ) {
      return 'stale';
    }
    if (outcome.authLocked) {
      callbacks.lockWithError(outcome.error ?? messages.unauthorizedError);
      return 'auth_locked';
    }
    if (!outcome.ok) {
      callbacks.setStatusNotice({
        kind: 'error',
        message: outcome.error || messages.genericError,
      });
      if (outcome.code === 'REQUEST_TIMEOUT') {
        try {
          await callbacks.refreshQueue();
        } catch {
          // Preserve the timeout error notice if reconciliation queue refresh throws.
        }
      }
      return 'error';
    }

    callbacks.onSuccess();
    try {
      await callbacks.refreshQueue();
    } catch {
      // Queue refresh failed unexpectedly after the mutation already committed;
      // preserve the success notice and let the per-scope retry banner reload the list.
    }
    return 'ok';
  } catch {
    if (
      !refs.mountedRef.current ||
      refs.sessionGenerationRef.current !== startGen
    ) {
      return 'stale';
    }
    callbacks.setStatusNotice({
      kind: 'error',
      message: messages.genericError,
    });
    return 'error';
  } finally {
    if (refs.sessionGenerationRef.current === startGen) {
      refs.busyRef.current = false;
      if (refs.mountedRef.current) {
        callbacks.setBusyId(null);
      }
    }
  }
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
  const reviewsTabRef = useRef<HTMLButtonElement | null>(null);
  const [reviewQueueCount, setReviewQueueCount] = useState<number | null>(null);
  const [reviewConsoleRetryNonce, setReviewConsoleRetryNonce] = useState(0);
  const handleReviewConsoleRetry = useCallback(() => {
    resetReviewModerationLoader();
    setReviewConsoleRetryNonce((prev) => prev + 1);
  }, []);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const sessionGenerationRef = useRef(0);
  const unlockingRef = useRef(false);
  const batchRunningRef = useRef(false);
  const businessBusyRef = useRef(false);
  const businessListingBusyRef = useRef(false);
  const photoBusyRef = useRef(false);
  const claimBusyRef = useRef(false);
  const fetchSeqRef = useRef<Record<ModerationQueueScope, number>>({
    photos: 0,
    claims: 0,
    businesses: 0,
    listings: 0,
  });
  const fetchAbortRef = useRef<
    Record<ModerationQueueScope, AbortController | null>
  >({
    photos: null,
    claims: null,
    businesses: null,
    listings: null,
  });

  const abortScopeQueueFetch = useCallback((scope: ModerationQueueScope) => {
    fetchSeqRef.current[scope] += 1;
    abortControllerBestEffort(fetchAbortRef.current[scope]);
    fetchAbortRef.current[scope] = null;
  }, []);

  const abortAllQueueFetches = useCallback(() => {
    for (const scope of MODERATION_QUEUE_SCOPES) {
      fetchSeqRef.current[scope] += 1;
      abortControllerBestEffort(fetchAbortRef.current[scope]);
      fetchAbortRef.current[scope] = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionGenerationRef.current += 1;
      abortAllQueueFetches();
      unlockingRef.current = false;
      batchRunningRef.current = false;
      businessBusyRef.current = false;
      businessListingBusyRef.current = false;
      photoBusyRef.current = false;
      claimBusyRef.current = false;
    };
  }, [abortAllQueueFetches]);

  const [secretInput, setSecretInput] = useState('');
  const [activeSecret, setActiveSecret] = useState<string | null>(null);
  const [unlocking, setUnlocking] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<{
    readonly kind: 'success' | 'error' | 'info';
    readonly message: string;
  } | null>(null);

  const [activeTab, setActiveTab] = useState<ActiveTab>('photos');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedIdsByScope, setSelectedIdsByScope] = useState<
    Record<ModerationQueueScope, readonly string[]>
  >(EMPTY_SELECTION_BY_SCOPE);
  const [queueLoadErrorByScope, setQueueLoadErrorByScope] = useState<
    Record<ModerationQueueScope, boolean>
  >(EMPTY_QUEUE_LOAD_ERROR_BY_SCOPE);
  const [queueLoadErrorMessageByScope, setQueueLoadErrorMessageByScope] =
    useState<Record<ModerationQueueScope, string | null>>(
      EMPTY_QUEUE_LOAD_ERROR_MESSAGE_BY_SCOPE
    );
  const [pendingBatch, setPendingBatch] = useState<PendingBatchRequest | null>(
    null
  );
  const [batchNoteInput, setBatchNoteInput] = useState('');
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{
    readonly completed: number;
    readonly total: number;
  } | null>(null);
  const [batchSummary, setBatchSummary] =
    useState<BatchModerationSummary | null>(null);

  const [photoFilter, setPhotoFilter] = useState<PhotoFilter>('queue');
  const photoFilterRef = useRef<PhotoFilter>(photoFilter);
  photoFilterRef.current = photoFilter;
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
  const claimFilterRef = useRef<ClaimStatusFilter>(claimFilter);
  claimFilterRef.current = claimFilter;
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
  const businessFilterRef = useRef<BusinessVerificationStatus>(businessFilter);
  businessFilterRef.current = businessFilter;
  const [adminBusinesses, setAdminBusinesses] = useState<
    readonly AdminBusinessRow[]
  >([]);
  const [loadingBusinesses, setLoadingBusinesses] = useState(false);
  const [businessBusyId, setBusinessBusyId] = useState<string | null>(null);

  const [businessListingFilter, setBusinessListingFilter] =
    useState<BusinessListingStatus>('pending_review');
  const businessListingFilterRef = useRef<BusinessListingStatus>(
    businessListingFilter
  );
  businessListingFilterRef.current = businessListingFilter;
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

  const lockWithError = useCallback(
    (message: string | null) => {
      sessionGenerationRef.current += 1;
      abortAllQueueFetches();
      unlockingRef.current = false;
      batchRunningRef.current = false;
      businessBusyRef.current = false;
      businessListingBusyRef.current = false;
      photoBusyRef.current = false;
      claimBusyRef.current = false;
      setUnlocking(false);
      setActiveSecret(null);
      setPhotos([]);
      setClaims([]);
      setAdminBusinesses([]);
      setAdminBusinessListings([]);
      setLoadingPhotos(false);
      setLoadingClaims(false);
      setLoadingBusinesses(false);
      setLoadingBusinessListings(false);
      setPhotoBusyId(null);
      setClaimBusyId(null);
      setBusinessBusyId(null);
      setBusinessListingBusyId(null);
      setSearchQuery('');
      setSelectedIdsByScope(EMPTY_SELECTION_BY_SCOPE);
      setQueueLoadErrorByScope(EMPTY_QUEUE_LOAD_ERROR_BY_SCOPE);
      setQueueLoadErrorMessageByScope(EMPTY_QUEUE_LOAD_ERROR_MESSAGE_BY_SCOPE);
      setReviewQueueCount(null);
      setPendingBatch(null);
      setBatchNoteInput('');
      setBatchRunning(false);
      setBatchProgress(null);
      setBatchSummary(null);
      setPreviewPhoto(null);
      setConfirmDeletePhoto(null);
      setConfirmRevokeClaim(null);
      setRevokeReasonInput('');
      setAuthError(message);
    },
    [abortAllQueueFetches]
  );

  const handleLockSession = useCallback(() => {
    lockWithError(null);
    setSecretInput('');
    setStatusNotice({ kind: 'info', message: copy.sessionLockedNotice });
  }, [copy.sessionLockedNotice, lockWithError]);

  const fetchPhotosQueue = useCallback(
    async (
      secret: string,
      filter: PhotoFilter,
      options?: { readonly suppressErrorNotice?: boolean }
    ): Promise<AdminQueueFetchResult> =>
      executeAdminModerationQueueFetch<AdminPlacePhoto>({
        scope: 'photos',
        url: `/api/v1/rate/admin/place-photos?filter=${encodeURIComponent(filter)}&limit=50`,
        secret,
        suppressErrorNotice: options?.suppressErrorNotice,
        messages: {
          unauthorizedError: copy.unauthorizedError,
          notConfiguredError: copy.notConfiguredError,
          genericError: copy.genericError,
        },
        parseResponse: (res, signal) =>
          parseAdminModerationQueueResponse<AdminPlacePhoto>(
            res,
            'photos',
            {
              unauthorizedError: copy.unauthorizedError,
              notConfiguredError: copy.notConfiguredError,
              genericError: copy.genericError,
            },
            signal
          ),
        refs: {
          mountedRef,
          sessionGenerationRef,
          fetchSeqRef,
          fetchAbortRef,
        },
        callbacks: {
          setLoading: setLoadingPhotos,
          setQueueError: (hasError, message) => {
            setQueueLoadErrorByScope((prev) =>
              prev.photos === hasError ? prev : { ...prev, photos: hasError }
            );
            setQueueLoadErrorMessageByScope((prev) =>
              prev.photos === message ? prev : { ...prev, photos: message }
            );
          },
          setItems: setPhotos,
          pruneSelection: (ids) => {
            setSelectedIdsByScope((prev) => ({
              ...prev,
              photos: pruneSelectionIds(prev.photos, ids),
            }));
          },
          setStatusNotice,
          lockWithError,
        },
      }),
    [
      copy.genericError,
      copy.notConfiguredError,
      copy.unauthorizedError,
      lockWithError,
    ]
  );

  const fetchClaimsQueue = useCallback(
    async (
      secret: string,
      status: ClaimStatusFilter,
      options?: { readonly suppressErrorNotice?: boolean }
    ): Promise<AdminQueueFetchResult> =>
      executeAdminModerationQueueFetch<AdminPlaceClaim>({
        scope: 'claims',
        url: `/api/v1/rate/admin/place-claims?status=${encodeURIComponent(status)}&limit=50`,
        secret,
        suppressErrorNotice: options?.suppressErrorNotice,
        messages: {
          unauthorizedError: copy.unauthorizedError,
          notConfiguredError: copy.notConfiguredError,
          genericError: copy.genericError,
        },
        parseResponse: (res, signal) =>
          parseAdminModerationQueueResponse<AdminPlaceClaim>(
            res,
            'claims',
            {
              unauthorizedError: copy.unauthorizedError,
              notConfiguredError: copy.notConfiguredError,
              genericError: copy.genericError,
            },
            signal
          ),
        refs: {
          mountedRef,
          sessionGenerationRef,
          fetchSeqRef,
          fetchAbortRef,
        },
        callbacks: {
          setLoading: setLoadingClaims,
          setQueueError: (hasError, message) => {
            setQueueLoadErrorByScope((prev) =>
              prev.claims === hasError ? prev : { ...prev, claims: hasError }
            );
            setQueueLoadErrorMessageByScope((prev) =>
              prev.claims === message ? prev : { ...prev, claims: message }
            );
          },
          setItems: setClaims,
          pruneSelection: (ids) => {
            setSelectedIdsByScope((prev) => ({
              ...prev,
              claims: pruneSelectionIds(prev.claims, ids),
            }));
          },
          setStatusNotice,
          lockWithError,
        },
      }),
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
      status: BusinessVerificationStatus,
      options?: { readonly suppressErrorNotice?: boolean }
    ): Promise<AdminQueueFetchResult> =>
      executeAdminModerationQueueFetch<AdminBusinessRow>({
        scope: 'businesses',
        url: `/api/v1/rate/admin/businesses?entity=businesses&status=${encodeURIComponent(status)}&limit=50`,
        secret,
        suppressErrorNotice: options?.suppressErrorNotice,
        messages: {
          unauthorizedError: copy.unauthorizedError,
          notConfiguredError: copy.notConfiguredError,
          genericError: copy.genericError,
        },
        parseResponse: (res, signal) =>
          parseAdminBusinessesQueueResponse<AdminBusinessRow>(
            res,
            'businesses',
            {
              unauthorizedError: copy.unauthorizedError,
              notConfiguredError: copy.notConfiguredError,
              genericError: copy.genericError,
            },
            signal
          ),
        refs: {
          mountedRef,
          sessionGenerationRef,
          fetchSeqRef,
          fetchAbortRef,
        },
        callbacks: {
          setLoading: setLoadingBusinesses,
          setQueueError: (hasError, message) => {
            setQueueLoadErrorByScope((prev) =>
              prev.businesses === hasError
                ? prev
                : { ...prev, businesses: hasError }
            );
            setQueueLoadErrorMessageByScope((prev) =>
              prev.businesses === message
                ? prev
                : { ...prev, businesses: message }
            );
          },
          setItems: setAdminBusinesses,
          pruneSelection: (ids) => {
            setSelectedIdsByScope((prev) => ({
              ...prev,
              businesses: pruneSelectionIds(prev.businesses, ids),
            }));
          },
          setStatusNotice,
          lockWithError,
        },
      }),
    [
      copy.genericError,
      copy.notConfiguredError,
      copy.unauthorizedError,
      lockWithError,
    ]
  );

  const fetchBusinessListingsQueue = useCallback(
    async (
      secret: string,
      status: BusinessListingStatus,
      options?: { readonly suppressErrorNotice?: boolean }
    ): Promise<AdminQueueFetchResult> =>
      executeAdminModerationQueueFetch<AdminBusinessListingRow>({
        scope: 'listings',
        url: `/api/v1/rate/admin/businesses?entity=listings&status=${encodeURIComponent(status)}&limit=50`,
        secret,
        suppressErrorNotice: options?.suppressErrorNotice,
        messages: {
          unauthorizedError: copy.unauthorizedError,
          notConfiguredError: copy.notConfiguredError,
          genericError: copy.genericError,
        },
        parseResponse: (res, signal) =>
          parseAdminBusinessesQueueResponse<AdminBusinessListingRow>(
            res,
            'listings',
            {
              unauthorizedError: copy.unauthorizedError,
              notConfiguredError: copy.notConfiguredError,
              genericError: copy.genericError,
            },
            signal
          ),
        refs: {
          mountedRef,
          sessionGenerationRef,
          fetchSeqRef,
          fetchAbortRef,
        },
        callbacks: {
          setLoading: setLoadingBusinessListings,
          setQueueError: (hasError, message) => {
            setQueueLoadErrorByScope((prev) =>
              prev.listings === hasError
                ? prev
                : { ...prev, listings: hasError }
            );
            setQueueLoadErrorMessageByScope((prev) =>
              prev.listings === message ? prev : { ...prev, listings: message }
            );
          },
          setItems: setAdminBusinessListings,
          pruneSelection: (ids) => {
            setSelectedIdsByScope((prev) => ({
              ...prev,
              listings: pruneSelectionIds(prev.listings, ids),
            }));
          },
          setStatusNotice,
          lockWithError,
        },
      }),
    [
      copy.genericError,
      copy.notConfiguredError,
      copy.unauthorizedError,
      lockWithError,
    ]
  );

  const unlockWithSecret = useCallback(
    async (candidateSecret: string) => {
      await executeAdminModerationUnlock({
        candidateSecret,
        secretRequiredError: copy.secretRequiredError,
        refs: {
          mountedRef,
          sessionGenerationRef,
          unlockingRef,
        },
        callbacks: {
          setUnlocking,
          setAuthError,
          setStatusNotice,
          onUnlocked: (cleanedSecret) => {
            setActiveSecret(cleanedSecret);
            setSecretInput('');
          },
          fetchQueues: (cleanedSecret) =>
            Promise.all([
              fetchPhotosQueue(cleanedSecret, photoFilterRef.current),
              fetchClaimsQueue(cleanedSecret, claimFilterRef.current),
              fetchBusinessesQueue(cleanedSecret, businessFilterRef.current),
              fetchBusinessListingsQueue(
                cleanedSecret,
                businessListingFilterRef.current
              ),
            ]),
        },
      });
    },
    [
      copy.secretRequiredError,
      fetchBusinessListingsQueue,
      fetchBusinessesQueue,
      fetchClaimsQueue,
      fetchPhotosQueue,
    ]
  );

  const handleUnlockSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (unlocking || unlockingRef.current) return;
    void unlockWithSecret(secretInput);
  };

  const handleSelectPhotoFilter = (nextFilter: PhotoFilter) => {
    abortScopeQueueFetch('photos');
    setPhotoFilter(nextFilter);
    setPhotos([]);
    setSelectedIdsByScope((prev) => ({ ...prev, photos: [] }));
    setStatusNotice(null);
    setBatchSummary(null);
    if (activeSecret) {
      void fetchPhotosQueue(activeSecret, nextFilter);
    } else {
      setLoadingPhotos(false);
    }
  };

  const handleSelectClaimFilter = (nextStatus: ClaimStatusFilter) => {
    abortScopeQueueFetch('claims');
    setClaimFilter(nextStatus);
    setClaims([]);
    setSelectedIdsByScope((prev) => ({ ...prev, claims: [] }));
    setStatusNotice(null);
    setBatchSummary(null);
    if (activeSecret) {
      void fetchClaimsQueue(activeSecret, nextStatus);
    } else {
      setLoadingClaims(false);
    }
  };

  const handleSelectBusinessFilter = (
    nextStatus: BusinessVerificationStatus
  ) => {
    abortScopeQueueFetch('businesses');
    setBusinessFilter(nextStatus);
    setAdminBusinesses([]);
    setSelectedIdsByScope((prev) => ({ ...prev, businesses: [] }));
    setStatusNotice(null);
    setBatchSummary(null);
    if (activeSecret) {
      void fetchBusinessesQueue(activeSecret, nextStatus);
    } else {
      setLoadingBusinesses(false);
    }
  };

  const handleSelectBusinessListingFilter = (
    nextStatus: BusinessListingStatus
  ) => {
    abortScopeQueueFetch('listings');
    setBusinessListingFilter(nextStatus);
    setAdminBusinessListings([]);
    setSelectedIdsByScope((prev) => ({ ...prev, listings: [] }));
    setStatusNotice(null);
    setBatchSummary(null);
    if (activeSecret) {
      void fetchBusinessListingsQueue(activeSecret, nextStatus);
    } else {
      setLoadingBusinessListings(false);
    }
  };

  const handleRefreshActive = () => {
    if (!activeSecret || batchRunning || batchRunningRef.current) return;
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

  const executeBusinessModerationRequest = (
    secret: string,
    business: AdminBusinessRow,
    nextStatus: AdminBusinessTransitionStatus,
    verifyDomain: boolean
  ): Promise<BatchItemOutcome> =>
    executeAdminBusinessModerationPatch({
      secret,
      business,
      nextStatus,
      verifyDomain,
      messages: {
        unauthorizedError: copy.unauthorizedError,
        notConfiguredError: copy.notConfiguredError,
        genericError: copy.genericError,
        businessDomainConflictError: copy.businessDomainConflictError,
      },
      refs: {
        mountedRef,
        sessionGenerationRef,
      },
    });

  const executeBusinessListingModerationRequest = (
    secret: string,
    listing: AdminBusinessListingRow,
    nextStatus: AdminListingTransitionStatus,
    resolvedNote: string
  ): Promise<BatchItemOutcome> =>
    executeAdminBusinessListingModerationPatch({
      secret,
      listing,
      nextStatus,
      resolvedNote,
      itemId: (businessListingItemIds[listing.id] ?? '').trim(),
      messages: {
        unauthorizedError: copy.unauthorizedError,
        notConfiguredError: copy.notConfiguredError,
        genericError: copy.genericError,
        listingExclusiveRoleConflictError:
          copy.listingExclusiveRoleConflictError,
      },
      refs: {
        mountedRef,
        sessionGenerationRef,
      },
    });

  const executePhotoModerationRequest = (
    secret: string,
    photo: AdminPlacePhoto,
    action: 'approve' | 'reject' | 'delete',
    resolvedReason: string
  ): Promise<BatchItemOutcome> =>
    executeAdminPhotoModerationPatch({
      secret,
      photo,
      action,
      resolvedReason,
      messages: {
        unauthorizedError: copy.unauthorizedError,
        notConfiguredError: copy.notConfiguredError,
        genericError: copy.genericError,
      },
      refs: {
        mountedRef,
        sessionGenerationRef,
      },
    });

  const executeClaimModerationRequest = (
    secret: string,
    claim: AdminPlaceClaim,
    nextStatus: 'verified' | 'rejected' | 'revoked',
    resolvedNote: string
  ): Promise<BatchItemOutcome> =>
    executeAdminClaimModerationPatch({
      secret,
      claim,
      nextStatus,
      resolvedNote,
      messages: {
        unauthorizedError: copy.unauthorizedError,
        notConfiguredError: copy.notConfiguredError,
        genericError: copy.genericError,
        claimDnsNotVerifiedError: copy.claimDnsNotVerifiedError,
        claimAlreadyVerifiedError: copy.claimAlreadyVerifiedError,
        claimInvalidTransitionError: copy.claimInvalidTransitionError,
        claimStateConflictError: copy.claimStateConflictError,
      },
      refs: {
        mountedRef,
        sessionGenerationRef,
      },
    });

  const handleModerateBusiness = async (
    business: AdminBusinessRow,
    nextStatus: AdminBusinessTransitionStatus,
    verifyDomain: boolean
  ) => {
    if (!activeSecret || businessBusyId) return;
    await executeAdminModerationSingleMutation({
      itemId: business.id,
      activeSecret,
      batchRunning,
      messages: {
        unauthorizedError: copy.unauthorizedError,
        genericError: copy.genericError,
      },
      refs: {
        mountedRef,
        sessionGenerationRef,
        busyRef: businessBusyRef,
        batchRunningRef,
      },
      callbacks: {
        setBusyId: setBusinessBusyId,
        setStatusNotice,
        lockWithError,
        executeRequest: () =>
          executeBusinessModerationRequest(
            activeSecret,
            business,
            nextStatus,
            verifyDomain
          ),
        onSuccess: () => {
          setStatusNotice({
            kind: 'success',
            message: copy.businessUpdatedSuccess,
          });
        },
        refreshQueue: () =>
          fetchBusinessesQueue(activeSecret, businessFilterRef.current, {
            suppressErrorNotice: true,
          }),
      },
    });
  };

  const handleModerateBusinessListing = async (
    listing: AdminBusinessListingRow,
    nextStatus: AdminListingTransitionStatus
  ) => {
    if (!activeSecret || businessListingBusyId) return;
    const note = (businessListingNotes[listing.id] ?? '').trim();
    await executeAdminModerationSingleMutation({
      itemId: listing.id,
      activeSecret,
      batchRunning,
      messages: {
        unauthorizedError: copy.unauthorizedError,
        genericError: copy.genericError,
      },
      refs: {
        mountedRef,
        sessionGenerationRef,
        busyRef: businessListingBusyRef,
        batchRunningRef,
      },
      callbacks: {
        setBusyId: setBusinessListingBusyId,
        setStatusNotice,
        lockWithError,
        executeRequest: () =>
          executeBusinessListingModerationRequest(
            activeSecret,
            listing,
            nextStatus,
            note
          ),
        onSuccess: () => {
          setStatusNotice({
            kind: 'success',
            message: copy.businessListingUpdatedSuccess,
          });
        },
        refreshQueue: () =>
          fetchBusinessListingsQueue(
            activeSecret,
            businessListingFilterRef.current,
            { suppressErrorNotice: true }
          ),
      },
    });
  };

  const handlePhotoAction = async (
    photo: AdminPlacePhoto,
    action: 'approve' | 'reject' | 'delete'
  ) => {
    if (!activeSecret || photoBusyId) return;
    const reason = (photoReasons[photo.id] ?? '').trim();
    await executeAdminModerationSingleMutation({
      itemId: photo.id,
      activeSecret,
      batchRunning,
      messages: {
        unauthorizedError: copy.unauthorizedError,
        genericError: copy.genericError,
      },
      refs: {
        mountedRef,
        sessionGenerationRef,
        busyRef: photoBusyRef,
        batchRunningRef,
      },
      callbacks: {
        setBusyId: setPhotoBusyId,
        setStatusNotice,
        lockWithError,
        executeRequest: () =>
          executePhotoModerationRequest(activeSecret, photo, action, reason),
        onSuccess: () => {
          if (action === 'delete') {
            setConfirmDeletePhoto(null);
            setStatusNotice({
              kind: 'success',
              message: copy.photoDeletedSuccess,
            });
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
        },
        refreshQueue: () =>
          fetchPhotosQueue(activeSecret, photoFilterRef.current, {
            suppressErrorNotice: true,
          }),
      },
    });
  };

  const handleClaimAction = async (
    claim: AdminPlaceClaim,
    nextStatus: 'verified' | 'rejected' | 'revoked',
    explicitNote?: string
  ) => {
    if (!activeSecret || claimBusyId) return;
    const noteValue = (explicitNote ?? claimNotes[claim.id] ?? '').trim();
    await executeAdminModerationSingleMutation({
      itemId: claim.id,
      activeSecret,
      batchRunning,
      messages: {
        unauthorizedError: copy.unauthorizedError,
        genericError: copy.genericError,
      },
      refs: {
        mountedRef,
        sessionGenerationRef,
        busyRef: claimBusyRef,
        batchRunningRef,
      },
      callbacks: {
        setBusyId: setClaimBusyId,
        setStatusNotice,
        lockWithError,
        executeRequest: () =>
          executeClaimModerationRequest(
            activeSecret,
            claim,
            nextStatus,
            noteValue
          ),
        onSuccess: () => {
          if (nextStatus === 'revoked') {
            setConfirmRevokeClaim(null);
            setRevokeReasonInput('');
            setStatusNotice({
              kind: 'success',
              message: copy.claimRevokedSuccess,
            });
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
        },
        refreshQueue: () =>
          fetchClaimsQueue(activeSecret, claimFilterRef.current, {
            suppressErrorNotice: true,
          }),
      },
    });
  };

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const order: readonly ActiveTab[] = [
      'photos',
      'claims',
      'businesses',
      'reviews',
    ];
    const currentIdx = order.indexOf(activeTab);
    let nextTab: ActiveTab | null = null;
    if (event.key === 'Home') {
      nextTab = 'photos';
    } else if (event.key === 'End') {
      nextTab = 'reviews';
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
    } else if (nextTab === 'businesses') {
      businessesTabRef.current?.focus();
    } else {
      reviewsTabRef.current?.focus();
    }
  };

  const photosTabId = `${idPrefix}-tab-photos`;
  const claimsTabId = `${idPrefix}-tab-claims`;
  const businessesTabId = `${idPrefix}-tab-businesses`;
  const reviewsTabId = `${idPrefix}-tab-reviews`;
  const photosPanelId = `${idPrefix}-panel-photos`;
  const claimsPanelId = `${idPrefix}-panel-claims`;
  const businessesPanelId = `${idPrefix}-panel-businesses`;
  const reviewsPanelId = `${idPrefix}-panel-reviews`;
  const searchInputId = `${idPrefix}-search`;
  const batchNoteInputId = `${idPrefix}-batch-note`;

  const activeScope: ModerationQueueScope =
    activeTab === 'photos'
      ? 'photos'
      : activeTab === 'claims'
        ? 'claims'
        : businessSubView === 'businesses'
          ? 'businesses'
          : 'listings';

  const isLoadingActive =
    activeScope === 'photos'
      ? loadingPhotos
      : activeScope === 'claims'
        ? loadingClaims
        : activeScope === 'businesses'
          ? loadingBusinesses
          : loadingBusinessListings;

  const activeQueueUnavailable =
    isLoadingActive || queueLoadErrorByScope[activeScope];

  const isAnySingleBusy = Boolean(
    photoBusyId || claimBusyId || businessBusyId || businessListingBusyId
  );

  const filteredPhotos = useMemo(
    () => filterModerationPhotos(photos, searchQuery),
    [photos, searchQuery]
  );
  const filteredClaims = useMemo(
    () => filterModerationClaims(claims, searchQuery),
    [claims, searchQuery]
  );
  const filteredBusinesses = useMemo(
    () => filterModerationBusinesses(adminBusinesses, searchQuery),
    [adminBusinesses, searchQuery]
  );
  const filteredBusinessListings = useMemo(
    () => filterModerationBusinessListings(adminBusinessListings, searchQuery),
    [adminBusinessListings, searchQuery]
  );

  const hasSearchQuery = searchQuery.trim().length > 0;
  const activeScopeSelectedIds = selectedIdsByScope[activeScope];
  const activeSelectedSet = useMemo(
    () => new Set(activeScopeSelectedIds),
    [activeScopeSelectedIds]
  );

  const activeTotalCount =
    activeScope === 'photos'
      ? photos.length
      : activeScope === 'claims'
        ? claims.length
        : activeScope === 'businesses'
          ? adminBusinesses.length
          : adminBusinessListings.length;

  const activeFilteredCount =
    activeScope === 'photos'
      ? filteredPhotos.length
      : activeScope === 'claims'
        ? filteredClaims.length
        : activeScope === 'businesses'
          ? filteredBusinesses.length
          : filteredBusinessListings.length;

  const visibleSelectableIds = useMemo<readonly string[]>(() => {
    if (activeScope === 'photos') {
      return filteredPhotos
        .filter(
          (item) =>
            canApplyPhotoBatchAction(item, 'approve') ||
            canApplyPhotoBatchAction(item, 'reject')
        )
        .map((item) => item.id);
    }
    if (activeScope === 'claims') {
      return filteredClaims
        .filter(
          (item) =>
            canApplyClaimBatchAction(item, 'approve') ||
            canApplyClaimBatchAction(item, 'reject')
        )
        .map((item) => item.id);
    }
    if (activeScope === 'businesses') {
      return filteredBusinesses
        .filter(
          (item) =>
            canApplyBusinessBatchAction(item, 'approve') ||
            canApplyBusinessBatchAction(item, 'reject')
        )
        .map((item) => item.id);
    }
    return filteredBusinessListings
      .filter(
        (item) =>
          canApplyListingBatchAction(item, 'approve') ||
          canApplyListingBatchAction(item, 'reject')
      )
      .map((item) => item.id);
  }, [
    activeScope,
    filteredBusinessListings,
    filteredBusinesses,
    filteredClaims,
    filteredPhotos,
  ]);

  const selectedVisibleCount = useMemo(
    () => visibleSelectableIds.filter((id) => activeSelectedSet.has(id)).length,
    [activeSelectedSet, visibleSelectableIds]
  );

  const allVisibleSelected =
    visibleSelectableIds.length > 0 &&
    selectedVisibleCount === visibleSelectableIds.length;

  const getEligibleSelectedTargets = (
    scope: ModerationQueueScope,
    action: BatchModerationAction
  ): {
    readonly ids: readonly string[];
    readonly labels: readonly string[];
  } => {
    const selected = new Set(selectedIdsByScope[scope]);
    if (scope === 'photos') {
      const matched = filteredPhotos.filter(
        (item) =>
          selected.has(item.id) && canApplyPhotoBatchAction(item, action)
      );
      return {
        ids: matched.map((item) => item.id),
        labels: matched.map((item) => formatModerationPhotoLabel(item)),
      };
    }
    if (scope === 'claims') {
      const matched = filteredClaims.filter(
        (item) =>
          selected.has(item.id) && canApplyClaimBatchAction(item, action)
      );
      return {
        ids: matched.map((item) => item.id),
        labels: matched.map((item) => formatModerationClaimLabel(item)),
      };
    }
    if (scope === 'businesses') {
      const matched = filteredBusinesses.filter(
        (item) =>
          selected.has(item.id) && canApplyBusinessBatchAction(item, action)
      );
      return {
        ids: matched.map((item) => item.id),
        labels: matched.map((item) =>
          item.primary_domain
            ? `${item.name} (${item.primary_domain})`
            : item.name
        ),
      };
    }
    const matched = filteredBusinessListings.filter(
      (item) =>
        selected.has(item.id) && canApplyListingBatchAction(item, action)
    );
    return {
      ids: matched.map((item) => item.id),
      labels: matched.map((item) => item.title),
    };
  };

  const approveTargets = getEligibleSelectedTargets(activeScope, 'approve');
  const rejectTargets = getEligibleSelectedTargets(activeScope, 'reject');

  const handleToggleSelection = (scope: ModerationQueueScope, id: string) => {
    if (batchRunning || activeQueueUnavailable) return;
    setSelectedIdsByScope((prev) => ({
      ...prev,
      [scope]: toggleSelectionId(prev[scope], id),
    }));
  };

  const handleSelectAllVisible = () => {
    if (
      batchRunning ||
      activeQueueUnavailable ||
      visibleSelectableIds.length === 0
    ) {
      return;
    }
    setSelectedIdsByScope((prev) => ({
      ...prev,
      [activeScope]: selectAllVisibleIds(
        prev[activeScope],
        visibleSelectableIds
      ),
    }));
  };

  const handleClearSelection = () => {
    if (
      batchRunning ||
      activeQueueUnavailable ||
      activeScopeSelectedIds.length === 0
    ) {
      return;
    }
    setSelectedIdsByScope((prev) => ({
      ...prev,
      [activeScope]: [],
    }));
  };

  const handleClearSearch = () => {
    setSearchQuery('');
    searchInputRef.current?.focus();
  };

  const handleOpenBatchConfirm = (action: BatchModerationAction) => {
    const anySingleBusyRef =
      businessBusyRef.current ||
      businessListingBusyRef.current ||
      photoBusyRef.current ||
      claimBusyRef.current;
    if (
      batchRunning ||
      batchRunningRef.current ||
      isAnySingleBusy ||
      anySingleBusyRef ||
      activeQueueUnavailable
    ) {
      return;
    }
    const targets = action === 'approve' ? approveTargets : rejectTargets;
    if (targets.ids.length === 0) return;
    setBatchNoteInput('');
    setPendingBatch({
      scope: activeScope,
      action,
      ids: targets.ids,
      labels: targets.labels,
    });
  };

  const handleConfirmBatch = async () => {
    const anySingleBusyRef =
      businessBusyRef.current ||
      businessListingBusyRef.current ||
      photoBusyRef.current ||
      claimBusyRef.current;
    if (
      !activeSecret ||
      !mountedRef.current ||
      !pendingBatch ||
      batchRunning ||
      batchRunningRef.current ||
      isAnySingleBusy ||
      anySingleBusyRef ||
      activeQueueUnavailable
    ) {
      return;
    }
    batchRunningRef.current = true;
    const runGeneration = sessionGenerationRef.current;
    const isStillActiveSession = () =>
      mountedRef.current && sessionGenerationRef.current === runGeneration;
    const { scope, action, ids } = pendingBatch;
    const sharedNote = batchNoteInput.trim();
    const idSet = new Set(ids);

    setBatchRunning(true);
    setStatusNotice(null);
    setBatchSummary(null);

    try {
      let summary: BatchModerationSummary;
      if (scope === 'photos') {
        const targetItems = photos.filter((item) => idSet.has(item.id));
        if (targetItems.length === 0) {
          setPendingBatch(null);
          setBatchNoteInput('');
          return;
        }
        setBatchProgress({ completed: 0, total: targetItems.length });
        summary = await runBatchModeration({
          scope,
          action,
          items: targetItems,
          getId: (item) => item.id,
          getLabel: (item) => formatModerationPhotoLabel(item),
          executeItem: (item) => {
            const rowNote = (photoReasons[item.id] ?? '').trim();
            return executePhotoModerationRequest(
              activeSecret,
              item,
              action,
              rowNote || sharedNote
            );
          },
          fallbackError: copy.genericError,
          shouldContinue: isStillActiveSession,
          onProgress: (completed, total) => {
            if (isStillActiveSession()) {
              setBatchProgress({ completed, total });
            }
          },
        });
      } else if (scope === 'claims') {
        const targetItems = claims.filter((item) => idSet.has(item.id));
        if (targetItems.length === 0) {
          setPendingBatch(null);
          setBatchNoteInput('');
          return;
        }
        setBatchProgress({ completed: 0, total: targetItems.length });
        const nextStatus = action === 'approve' ? 'verified' : 'rejected';
        summary = await runBatchModeration({
          scope,
          action,
          items: targetItems,
          getId: (item) => item.id,
          getLabel: (item) => formatModerationClaimLabel(item),
          executeItem: (item) => {
            const rowNote = (claimNotes[item.id] ?? '').trim();
            return executeClaimModerationRequest(
              activeSecret,
              item,
              nextStatus,
              rowNote || sharedNote
            );
          },
          fallbackError: copy.genericError,
          shouldContinue: isStillActiveSession,
          onProgress: (completed, total) => {
            if (isStillActiveSession()) {
              setBatchProgress({ completed, total });
            }
          },
        });
      } else if (scope === 'businesses') {
        const targetItems = adminBusinesses.filter((item) =>
          idSet.has(item.id)
        );
        if (targetItems.length === 0) {
          setPendingBatch(null);
          setBatchNoteInput('');
          return;
        }
        setBatchProgress({ completed: 0, total: targetItems.length });
        const nextStatus: AdminBusinessTransitionStatus =
          action === 'approve' ? 'verified' : 'suspended';
        summary = await runBatchModeration({
          scope,
          action,
          items: targetItems,
          getId: (item) => item.id,
          getLabel: (item) =>
            item.primary_domain
              ? `${item.name} (${item.primary_domain})`
              : item.name,
          executeItem: (item) =>
            executeBusinessModerationRequest(
              activeSecret,
              item,
              nextStatus,
              false
            ),
          fallbackError: copy.genericError,
          shouldContinue: isStillActiveSession,
          onProgress: (completed, total) => {
            if (isStillActiveSession()) {
              setBatchProgress({ completed, total });
            }
          },
        });
      } else {
        const targetItems = adminBusinessListings.filter((item) =>
          idSet.has(item.id)
        );
        if (targetItems.length === 0) {
          setPendingBatch(null);
          setBatchNoteInput('');
          return;
        }
        setBatchProgress({ completed: 0, total: targetItems.length });
        const nextStatus: AdminListingTransitionStatus =
          action === 'approve' ? 'approved' : 'rejected';
        summary = await runBatchModeration({
          scope,
          action,
          items: targetItems,
          getId: (item) => item.id,
          getLabel: (item) => item.title,
          executeItem: (item) => {
            const rowNote = (businessListingNotes[item.id] ?? '').trim();
            return executeBusinessListingModerationRequest(
              activeSecret,
              item,
              nextStatus,
              rowNote || sharedNote
            );
          },
          fallbackError: copy.genericError,
          shouldContinue: isStillActiveSession,
          onProgress: (completed, total) => {
            if (isStillActiveSession()) {
              setBatchProgress({ completed, total });
            }
          },
        });
      }

      if (summary.abortedByCancel || !isStillActiveSession()) {
        return;
      }

      if (summary.abortedByAuth) {
        lockWithError(summary.authErrorMessage ?? copy.unauthorizedError);
        if (summary.succeededIds.length > 0 || summary.failed.length > 0) {
          setStatusNotice({
            kind: 'error',
            message: copy.batchSummaryAuthAborted(
              summary.succeededIds.length,
              summary.failed.length,
              summary.unattemptedCount,
              summary.total
            ),
          });
        }
        return;
      }

      setSelectedIdsByScope((prev) => ({
        ...prev,
        [scope]: removeSelectionIds(prev[scope], summary.succeededIds),
      }));

      if (scope === 'photos') {
        await fetchPhotosQueue(activeSecret, photoFilterRef.current, {
          suppressErrorNotice: true,
        });
      } else if (scope === 'claims') {
        await fetchClaimsQueue(activeSecret, claimFilterRef.current, {
          suppressErrorNotice: true,
        });
      } else if (scope === 'businesses') {
        await fetchBusinessesQueue(activeSecret, businessFilterRef.current, {
          suppressErrorNotice: true,
        });
      } else {
        await fetchBusinessListingsQueue(
          activeSecret,
          businessListingFilterRef.current,
          { suppressErrorNotice: true }
        );
      }

      if (!isStillActiveSession()) {
        return;
      }

      setPendingBatch(null);
      setBatchNoteInput('');
      setBatchSummary(summary);
    } finally {
      if (sessionGenerationRef.current === runGeneration) {
        batchRunningRef.current = false;
        if (mountedRef.current) {
          setBatchRunning(false);
          setBatchProgress(null);
        }
      }
    }
  };

  const batchDialogSupportsNote =
    pendingBatch !== null &&
    (pendingBatch.scope === 'claims' ||
      pendingBatch.scope === 'listings' ||
      (pendingBatch.scope === 'photos' && pendingBatch.action === 'reject'));

  return (
    <section className="mx-auto w-full max-w-[1200px] px-[16px] py-[32px]! sm:px-[24px]">
      <header className="mb-[24px] flex flex-wrap items-start justify-between gap-[16px]">
        <div className="min-w-0 flex-1">
          <div className="mb-[8px] flex items-center gap-[8px]">
            <Badge variant="brand">
              <RouteUiIcon name="shieldLock" aria-hidden="true" />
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
            {activeTab !== 'reviews' && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleRefreshActive}
                disabled={isLoadingActive || batchRunning}
                data-testid="moderation-refresh-btn"
              >
                <RouteUiIcon name="arrowClockwise" aria-hidden="true" />
                <span>
                  {isLoadingActive ? copy.refreshingButton : copy.refreshButton}
                </span>
              </Button>
            )}
            <Button
              type="button"
              variant="outline-primary"
              size="sm"
              onClick={handleLockSession}
              data-testid="moderation-lock-btn"
            >
              <RouteUiIcon name="lock" aria-hidden="true" />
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
                  <RouteUiIcon name="shieldLock" aria-hidden="true" />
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
              <RouteUiIcon name="image" aria-hidden="true" />
              <span>{copy.tabPhotos}</span>
              {!queueLoadErrorByScope.photos && (
                <Badge variant="secondary">
                  {hasSearchQuery
                    ? `${filteredPhotos.length}/${photos.length}`
                    : photos.length}
                </Badge>
              )}
            </TabsTrigger>
            <TabsTrigger
              ref={claimsTabRef}
              id={claimsTabId}
              aria-controls={claimsPanelId}
              active={activeTab === 'claims'}
              onClick={() => setActiveTab('claims')}
              data-testid="moderation-tab-claims"
            >
              <RouteUiIcon name="patchCheck" aria-hidden="true" />
              <span>{copy.tabClaims}</span>
              {!queueLoadErrorByScope.claims && (
                <Badge variant="secondary">
                  {hasSearchQuery
                    ? `${filteredClaims.length}/${claims.length}`
                    : claims.length}
                </Badge>
              )}
            </TabsTrigger>
            <TabsTrigger
              ref={businessesTabRef}
              id={businessesTabId}
              aria-controls={businessesPanelId}
              active={activeTab === 'businesses'}
              onClick={() => setActiveTab('businesses')}
              data-testid="moderation-tab-businesses"
            >
              <RouteUiIcon name="building" aria-hidden="true" />
              <span>{copy.tabBusinesses}</span>
              {!queueLoadErrorByScope.businesses &&
                !queueLoadErrorByScope.listings && (
                  <Badge variant="secondary">
                    {hasSearchQuery
                      ? `${filteredBusinesses.length + filteredBusinessListings.length}/${adminBusinesses.length + adminBusinessListings.length}`
                      : adminBusinesses.length + adminBusinessListings.length}
                  </Badge>
                )}
            </TabsTrigger>
            <TabsTrigger
              ref={reviewsTabRef}
              id={reviewsTabId}
              aria-controls={reviewsPanelId}
              active={activeTab === 'reviews'}
              onPointerEnter={preloadReviewModerationConsole}
              onFocus={preloadReviewModerationConsole}
              onClick={() => setActiveTab('reviews')}
              data-testid="moderation-tab-reviews"
            >
              <RouteUiIcon name="starFill" aria-hidden="true" />
              <span>{copy.tabReviews}</span>
              {reviewQueueCount !== null && (
                <Badge variant="secondary">
                  {reviewQueueCount >= 50 ? '50+' : reviewQueueCount}
                </Badge>
              )}
            </TabsTrigger>
          </TabsList>

          {/* Client-side keyword search & batch moderation toolbar (Photos, Claims, Businesses) */}
          {activeTab !== 'reviews' && (
            <div className="flex flex-col gap-[12px] rounded-[12px] border-[1px] border-solid border-border-subtle bg-surface p-[12px]">
              <div
                className="flex flex-col gap-[8px] sm:flex-row sm:items-center"
                data-testid="moderation-search-bar"
              >
                <label htmlFor={searchInputId} className="sr-only">
                  {copy.searchLabel}
                </label>
                <div className="relative flex flex-1 items-center">
                  <RouteUiIcon
                    name="search"
                    aria-hidden="true"
                    className="pointer-events-none absolute left-[12px] text-fg-muted"
                  />
                  <Input
                    ref={searchInputRef}
                    id={searchInputId}
                    type="text"
                    role="searchbox"
                    autoComplete="off"
                    spellCheck={false}
                    aria-label={copy.searchLabel}
                    placeholder={copy.searchPlaceholder}
                    value={searchQuery}
                    onChange={(event) => setSearchQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape' && searchQuery.length > 0) {
                        event.preventDefault();
                        handleClearSearch();
                      }
                    }}
                    className="h-9 pl-[34px] pr-[12px] text-[13px]"
                    data-testid="moderation-search-input"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-[8px]">
                  {hasSearchQuery && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={handleClearSearch}
                      aria-label={copy.searchClearAria}
                      data-testid="moderation-search-clear"
                    >
                      <RouteUiIcon name="x" aria-hidden="true" />
                      <span>{copy.searchClearButton}</span>
                    </Button>
                  )}
                  {!queueLoadErrorByScope[activeScope] && (
                    <span role="status" aria-live="polite" aria-atomic="true">
                      <Badge
                        variant="secondary"
                        data-testid="moderation-search-count"
                      >
                        {hasSearchQuery
                          ? copy.searchMatchCount(
                              activeFilteredCount,
                              activeTotalCount
                            )
                          : copy.countLabel(activeTotalCount)}
                      </Badge>
                    </span>
                  )}
                </div>
              </div>

              <div
                className="flex flex-wrap items-center justify-between gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[10px]"
                data-testid="moderation-batch-toolbar"
              >
                <div className="flex flex-wrap items-center gap-[8px]">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={
                      batchRunning ||
                      activeQueueUnavailable ||
                      visibleSelectableIds.length === 0 ||
                      allVisibleSelected
                    }
                    onClick={handleSelectAllVisible}
                    data-testid="moderation-select-all-visible"
                  >
                    <RouteUiIcon name="check2Square" aria-hidden="true" />
                    <span>{copy.selectAllVisibleButton}</span>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={
                      batchRunning ||
                      activeQueueUnavailable ||
                      activeScopeSelectedIds.length === 0
                    }
                    onClick={handleClearSelection}
                    data-testid="moderation-clear-selection"
                  >
                    <span>{copy.clearSelectionButton}</span>
                  </Button>
                  <Badge
                    variant={
                      activeScopeSelectedIds.length > 0 ? 'brand' : 'secondary'
                    }
                    data-testid="moderation-selected-count"
                  >
                    {activeScopeSelectedIds.length > selectedVisibleCount
                      ? copy.selectedCountWithHiddenLabel(
                          selectedVisibleCount,
                          activeScopeSelectedIds.length
                        )
                      : copy.selectedCountLabel(selectedVisibleCount)}
                  </Badge>
                </div>

                <div className="flex flex-wrap items-center gap-[8px]">
                  <Button
                    type="button"
                    size="sm"
                    variant="success"
                    disabled={
                      batchRunning ||
                      isAnySingleBusy ||
                      activeQueueUnavailable ||
                      approveTargets.ids.length === 0
                    }
                    onClick={() => handleOpenBatchConfirm('approve')}
                    data-testid="moderation-batch-approve"
                  >
                    <RouteUiIcon name="checkCircle" aria-hidden="true" />
                    <span>
                      {copy.batchApproveButton(approveTargets.ids.length)}
                    </span>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="warning"
                    disabled={
                      batchRunning ||
                      isAnySingleBusy ||
                      activeQueueUnavailable ||
                      rejectTargets.ids.length === 0
                    }
                    onClick={() => handleOpenBatchConfirm('reject')}
                    data-testid="moderation-batch-reject"
                  >
                    <RouteUiIcon name="xCircle" aria-hidden="true" />
                    <span>
                      {copy.batchRejectButton(rejectTargets.ids.length)}
                    </span>
                  </Button>
                </div>
              </div>
            </div>
          )}

          {activeTab !== 'reviews' &&
            batchSummary &&
            batchSummary.scope === activeScope && (
              <div
                role={batchSummary.failed.length > 0 ? 'alert' : 'status'}
                data-testid="moderation-batch-summary"
                className={
                  batchSummary.failed.length > 0
                    ? 'rounded-[10px] border-[1px] border-solid border-status-warn-fg/35 bg-status-warn-bg px-[14px] py-[12px] text-[13px] text-status-warn-fg'
                    : 'rounded-[10px] border-[1px] border-solid border-status-good-fg/35 bg-status-good-bg px-[14px] py-[12px] text-[13px] text-status-good-fg'
                }
              >
                <div className="flex items-start justify-between gap-[10px]">
                  <p className="m-[0px]! font-semibold">
                    {batchSummary.failed.length === 0
                      ? copy.batchSummaryAllSucceeded(
                          batchSummary.action,
                          batchSummary.succeededIds.length
                        )
                      : copy.batchSummaryPartialFailure(
                          batchSummary.succeededIds.length,
                          batchSummary.failed.length,
                          batchSummary.total
                        )}
                  </p>
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label={copy.closeLabel}
                    onClick={() => setBatchSummary(null)}
                    className="h-7 w-7"
                  >
                    <RouteUiIcon name="x" aria-hidden="true" size={18} />
                  </Button>
                </div>
                {batchSummary.failed.length > 0 && (
                  <div
                    className="mt-[8px]"
                    data-testid="moderation-batch-failures"
                  >
                    <div className="mb-[4px] text-[12px] font-semibold">
                      {copy.batchFailedItemsHeading}
                    </div>
                    <ul className="m-[0px] flex flex-col gap-[4px] pl-[18px] text-[12px]">
                      {batchSummary.failed.map((failure) => (
                        <li key={failure.id}>
                          <strong className="font-semibold">
                            {failure.label}
                          </strong>{' '}
                          <code className="rate-mono text-[11px] opacity-85">
                            [{failure.id}]
                          </code>
                          {': '}
                          {failure.error}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}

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
                    disabled={batchRunning}
                    data-testid={`photo-filter-${filter}`}
                  >
                    {copy.photoFilterLabels[filter]}
                  </Button>
                ))}
              </div>
              {!queueLoadErrorByScope.photos && (
                <Badge variant="secondary">
                  {hasSearchQuery
                    ? copy.searchMatchCount(
                        filteredPhotos.length,
                        photos.length
                      )
                    : copy.countLabel(photos.length)}
                </Badge>
              )}
            </div>

            {loadingPhotos ? (
              <Card>
                <CardContent className="py-[32px] text-center text-[14px] text-fg-secondary">
                  {copy.loadingQueue}
                </CardContent>
              </Card>
            ) : queueLoadErrorByScope.photos ? (
              <ModerationQueueLoadErrorCard
                scope="photos"
                title={copy.queueLoadErrorTitle}
                description={
                  queueLoadErrorMessageByScope.photos ??
                  copy.queueLoadErrorDescription
                }
                retryLabel={copy.retryQueueButton}
                disabled={batchRunning}
                onRetry={() => {
                  if (activeSecret && !batchRunning) {
                    setStatusNotice(null);
                    void fetchPhotosQueue(activeSecret, photoFilter);
                  }
                }}
              />
            ) : photos.length === 0 ? (
              <Card>
                <CardContent className="py-[32px] text-center text-[14px] text-fg-secondary">
                  {copy.emptyPhotos}
                </CardContent>
              </Card>
            ) : filteredPhotos.length === 0 ? (
              <Card data-testid="moderation-search-empty">
                <CardContent className="flex flex-col items-center gap-[10px] py-[32px] text-center text-[14px] text-fg-secondary">
                  <p className="m-[0px]!">
                    {copy.searchEmptyMessage(searchQuery.trim())}
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={handleClearSearch}
                  >
                    {copy.searchClearButton}
                  </Button>
                </CardContent>
              </Card>
            ) : (
              <div className="flex flex-col gap-[14px]">
                {filteredPhotos.map((photo) => {
                  const isBusy = photoBusyId === photo.id || batchRunning;
                  const isSelected = selectedIdsByScope.photos.includes(
                    photo.id
                  );
                  const reportCount = photo.report_count ?? 0;
                  const safeThumb = isSafeImageUrl(photo.thumb_url)
                    ? photo.thumb_url
                    : '';
                  const photoPlace = formatModerationPlaceDisplay(photo);
                  const hasPhotoPlaceMeta = Boolean(
                    photoPlace.title || photoPlace.slug
                  );
                  const itemLabel = formatModerationPhotoLabel(photo);
                  return (
                    <Card key={photo.id} data-testid={`photo-row-${photo.id}`}>
                      <CardContent className="flex flex-col gap-[14px] sm:flex-row">
                        <div className="flex items-start gap-[10px]">
                          <input
                            type="checkbox"
                            checked={isSelected}
                            disabled={isBusy}
                            onChange={() =>
                              handleToggleSelection('photos', photo.id)
                            }
                            aria-label={copy.selectItemAria(itemLabel)}
                            data-testid={`photo-select-${photo.id}`}
                            className="mt-[4px] h-[18px] w-[18px] shrink-0 cursor-pointer accent-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring disabled:cursor-not-allowed disabled:opacity-50"
                          />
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
                                <RouteUiIcon
                                  name="image"
                                  aria-hidden="true"
                                  size={24}
                                />
                              </span>
                            )}
                          </button>
                        </div>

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
                                <RouteUiIcon
                                  name="exclamationTriangle"
                                  aria-hidden="true"
                                />
                                <span>
                                  {copy.reportCountBadge(reportCount)}
                                </span>
                              </Badge>
                            )}
                          </div>

                          <ModerationPlaceSummary
                            placeTitle={photo.place_title}
                            placeSlug={photo.place_slug}
                            fallbackId={photo.place_id}
                            fallbackLabel={copy.placeIdLabel}
                            testId={`photo-place-summary-${photo.id}`}
                          />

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
                            {hasPhotoPlaceMeta && (
                              <div className="min-w-0 break-all">
                                <dt className="inline font-semibold text-fg-secondary">
                                  {copy.placeIdLabel}:{' '}
                                </dt>
                                <dd className="rate-mono m-[0px] inline text-fg-primary">
                                  {photo.place_id}
                                </dd>
                              </div>
                            )}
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
                                  <RouteUiIcon
                                    name="checkCircle"
                                    aria-hidden="true"
                                  />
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
                                  <RouteUiIcon
                                    name="xCircle"
                                    aria-hidden="true"
                                  />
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
                                <RouteUiIcon name="trash" aria-hidden="true" />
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
                    disabled={batchRunning}
                    data-testid={`claim-filter-${status}`}
                  >
                    {copy.claimFilterLabels[status]}
                  </Button>
                ))}
              </div>
              {!queueLoadErrorByScope.claims && (
                <Badge variant="secondary">
                  {hasSearchQuery
                    ? copy.searchMatchCount(
                        filteredClaims.length,
                        claims.length
                      )
                    : copy.countLabel(claims.length)}
                </Badge>
              )}
            </div>

            {loadingClaims ? (
              <Card>
                <CardContent className="py-[32px] text-center text-[14px] text-fg-secondary">
                  {copy.loadingQueue}
                </CardContent>
              </Card>
            ) : queueLoadErrorByScope.claims ? (
              <ModerationQueueLoadErrorCard
                scope="claims"
                title={copy.queueLoadErrorTitle}
                description={
                  queueLoadErrorMessageByScope.claims ??
                  copy.queueLoadErrorDescription
                }
                retryLabel={copy.retryQueueButton}
                disabled={batchRunning}
                onRetry={() => {
                  if (activeSecret && !batchRunning) {
                    setStatusNotice(null);
                    void fetchClaimsQueue(activeSecret, claimFilter);
                  }
                }}
              />
            ) : claims.length === 0 ? (
              <Card>
                <CardContent className="py-[32px] text-center text-[14px] text-fg-secondary">
                  {copy.emptyClaims}
                </CardContent>
              </Card>
            ) : filteredClaims.length === 0 ? (
              <Card data-testid="moderation-search-empty">
                <CardContent className="flex flex-col items-center gap-[10px] py-[32px] text-center text-[14px] text-fg-secondary">
                  <p className="m-[0px]!">
                    {copy.searchEmptyMessage(searchQuery.trim())}
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={handleClearSearch}
                  >
                    {copy.searchClearButton}
                  </Button>
                </CardContent>
              </Card>
            ) : (
              <div className="flex flex-col gap-[14px]">
                {filteredClaims.map((claim) => {
                  const isBusy = claimBusyId === claim.id || batchRunning;
                  const isSelectable = canApplyClaimBatchAction(
                    claim,
                    'approve'
                  );
                  const isSelected = selectedIdsByScope.claims.includes(
                    claim.id
                  );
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
                  const claimPlace = formatModerationPlaceDisplay(claim);
                  const hasClaimPlaceMeta = Boolean(
                    claimPlace.title || claimPlace.slug
                  );
                  const itemLabel = formatModerationClaimLabel(claim);

                  return (
                    <Card key={claim.id} data-testid={`claim-row-${claim.id}`}>
                      <CardContent className="flex flex-col gap-[12px]">
                        <div className="flex flex-wrap items-center justify-between gap-[8px]">
                          <div className="flex flex-wrap items-center gap-[6px]">
                            <input
                              type="checkbox"
                              checked={isSelected}
                              disabled={isBusy || !isSelectable}
                              onChange={() =>
                                handleToggleSelection('claims', claim.id)
                              }
                              aria-label={copy.selectItemAria(itemLabel)}
                              data-testid={`claim-select-${claim.id}`}
                              className="h-[18px] w-[18px] shrink-0 cursor-pointer accent-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring disabled:cursor-not-allowed disabled:opacity-40"
                            />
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
                                <RouteUiIcon
                                  name="checkCircle"
                                  aria-hidden="true"
                                />
                                <span>{copy.dnsVerifiedBadge}</span>
                              </Badge>
                            )}
                          </div>
                          <span className="text-[13px] font-semibold text-fg-primary">
                            {claim.business_email ?? '-'}
                          </span>
                        </div>

                        <ModerationPlaceSummary
                          placeTitle={claim.place_title}
                          placeSlug={claim.place_slug}
                          fallbackId={claim.item_id}
                          fallbackLabel={copy.itemIdLabel}
                          testId={`claim-place-summary-${claim.id}`}
                        />

                        <dl className="m-[0px] grid grid-cols-1 gap-x-[16px] gap-y-[6px] text-[13px] sm:grid-cols-2">
                          {hasClaimPlaceMeta && (
                            <div className="min-w-0 break-all">
                              <dt className="inline font-semibold text-fg-secondary">
                                {copy.itemIdLabel}:{' '}
                              </dt>
                              <dd className="rate-mono m-[0px] inline text-fg-primary">
                                {claim.item_id}
                              </dd>
                            </div>
                          )}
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
                                <RouteUiIcon
                                  name="patchCheck"
                                  aria-hidden="true"
                                />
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
                                <RouteUiIcon
                                  name="xCircle"
                                  aria-hidden="true"
                                />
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
                              <RouteUiIcon name="xCircle" aria-hidden="true" />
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
                disabled={batchRunning}
                onClick={() => setBusinessSubView('businesses')}
                data-testid="moderation-subtab-businesses"
              >
                <RouteUiIcon name="building" aria-hidden="true" />
                <span>
                  {copy.businessSubTabBusinesses}
                  {!queueLoadErrorByScope.businesses &&
                    ` (${
                      hasSearchQuery
                        ? `${filteredBusinesses.length}/${adminBusinesses.length}`
                        : adminBusinesses.length
                    })`}
                </span>
              </Button>
              <Button
                type="button"
                size="sm"
                variant={businessSubView === 'listings' ? 'primary' : 'outline'}
                aria-pressed={businessSubView === 'listings'}
                disabled={batchRunning}
                onClick={() => setBusinessSubView('listings')}
                data-testid="moderation-subtab-listings"
              >
                <span>
                  {copy.businessSubTabListings}
                  {!queueLoadErrorByScope.listings &&
                    ` (${
                      hasSearchQuery
                        ? `${filteredBusinessListings.length}/${adminBusinessListings.length}`
                        : adminBusinessListings.length
                    })`}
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
                        disabled={batchRunning}
                        onClick={() => handleSelectBusinessFilter(statusKey)}
                      >
                        {businessLabels.verificationStatuses[statusKey]}
                      </Button>
                    ))}
                  </div>
                  {!queueLoadErrorByScope.businesses && (
                    <Badge variant="secondary">
                      {hasSearchQuery
                        ? copy.searchMatchCount(
                            filteredBusinesses.length,
                            adminBusinesses.length
                          )
                        : copy.countLabel(adminBusinesses.length)}
                    </Badge>
                  )}
                </div>

                {loadingBusinesses ? (
                  <Card>
                    <CardContent className="py-[32px] text-center text-[14px] text-fg-secondary">
                      {copy.loadingQueue}
                    </CardContent>
                  </Card>
                ) : queueLoadErrorByScope.businesses ? (
                  <ModerationQueueLoadErrorCard
                    scope="businesses"
                    title={copy.queueLoadErrorTitle}
                    description={
                      queueLoadErrorMessageByScope.businesses ??
                      copy.queueLoadErrorDescription
                    }
                    retryLabel={copy.retryQueueButton}
                    disabled={batchRunning}
                    onRetry={() => {
                      if (activeSecret && !batchRunning) {
                        setStatusNotice(null);
                        void fetchBusinessesQueue(activeSecret, businessFilter);
                      }
                    }}
                  />
                ) : adminBusinesses.length === 0 ? (
                  <Card>
                    <CardContent className="py-[32px] text-center text-[14px] text-fg-secondary">
                      {copy.emptyBusinesses}
                    </CardContent>
                  </Card>
                ) : filteredBusinesses.length === 0 ? (
                  <Card data-testid="moderation-search-empty">
                    <CardContent className="flex flex-col items-center gap-[10px] py-[32px] text-center text-[14px] text-fg-secondary">
                      <p className="m-[0px]!">
                        {copy.searchEmptyMessage(searchQuery.trim())}
                      </p>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={handleClearSearch}
                      >
                        {copy.searchClearButton}
                      </Button>
                    </CardContent>
                  </Card>
                ) : (
                  <div className="flex flex-col gap-[14px]">
                    {filteredBusinesses.map((biz) => {
                      const isBusy = businessBusyId === biz.id || batchRunning;
                      const isSelected = selectedIdsByScope.businesses.includes(
                        biz.id
                      );
                      const itemLabel = biz.primary_domain
                        ? `${biz.name} (${biz.primary_domain})`
                        : biz.name;
                      return (
                        <Card
                          key={biz.id}
                          data-testid={`admin-business-row-${biz.id}`}
                        >
                          <CardContent className="flex flex-col gap-[12px]">
                            <div className="flex flex-wrap items-center justify-between gap-[8px]">
                              <div className="flex flex-wrap items-center gap-[6px]">
                                <input
                                  type="checkbox"
                                  checked={isSelected}
                                  disabled={isBusy}
                                  onChange={() =>
                                    handleToggleSelection('businesses', biz.id)
                                  }
                                  aria-label={copy.selectItemAria(itemLabel)}
                                  data-testid={`business-select-${biz.id}`}
                                  className="h-[18px] w-[18px] shrink-0 cursor-pointer accent-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring disabled:cursor-not-allowed disabled:opacity-50"
                                />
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
                                    <RouteUiIcon
                                      name="checkCircle"
                                      aria-hidden="true"
                                    />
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
                                    <RouteUiIcon
                                      name="globe"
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
                                    <RouteUiIcon
                                      name="patchCheck"
                                      aria-hidden="true"
                                    />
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
                                  <RouteUiIcon
                                    name="xCircle"
                                    aria-hidden="true"
                                  />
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
                        disabled={batchRunning}
                        onClick={() =>
                          handleSelectBusinessListingFilter(statusKey)
                        }
                      >
                        {businessLabels.listingStatuses[statusKey]}
                      </Button>
                    ))}
                  </div>
                  {!queueLoadErrorByScope.listings && (
                    <Badge variant="secondary">
                      {hasSearchQuery
                        ? copy.searchMatchCount(
                            filteredBusinessListings.length,
                            adminBusinessListings.length
                          )
                        : copy.countLabel(adminBusinessListings.length)}
                    </Badge>
                  )}
                </div>

                {loadingBusinessListings ? (
                  <Card>
                    <CardContent className="py-[32px] text-center text-[14px] text-fg-secondary">
                      {copy.loadingQueue}
                    </CardContent>
                  </Card>
                ) : queueLoadErrorByScope.listings ? (
                  <ModerationQueueLoadErrorCard
                    scope="listings"
                    title={copy.queueLoadErrorTitle}
                    description={
                      queueLoadErrorMessageByScope.listings ??
                      copy.queueLoadErrorDescription
                    }
                    retryLabel={copy.retryQueueButton}
                    disabled={batchRunning}
                    onRetry={() => {
                      if (activeSecret && !batchRunning) {
                        setStatusNotice(null);
                        void fetchBusinessListingsQueue(
                          activeSecret,
                          businessListingFilter
                        );
                      }
                    }}
                  />
                ) : adminBusinessListings.length === 0 ? (
                  <Card>
                    <CardContent className="py-[32px] text-center text-[14px] text-fg-secondary">
                      {copy.emptyBusinessListings}
                    </CardContent>
                  </Card>
                ) : filteredBusinessListings.length === 0 ? (
                  <Card data-testid="moderation-search-empty">
                    <CardContent className="flex flex-col items-center gap-[10px] py-[32px] text-center text-[14px] text-fg-secondary">
                      <p className="m-[0px]!">
                        {copy.searchEmptyMessage(searchQuery.trim())}
                      </p>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={handleClearSearch}
                      >
                        {copy.searchClearButton}
                      </Button>
                    </CardContent>
                  </Card>
                ) : (
                  <div className="flex flex-col gap-[14px]">
                    {filteredBusinessListings.map((listing) => {
                      const isBusy =
                        businessListingBusyId === listing.id || batchRunning;
                      const isSelected = selectedIdsByScope.listings.includes(
                        listing.id
                      );
                      return (
                        <Card
                          key={listing.id}
                          data-testid={`admin-listing-row-${listing.id}`}
                        >
                          <CardContent className="flex flex-col gap-[12px]">
                            <div className="flex flex-wrap items-center justify-between gap-[8px]">
                              <div className="flex flex-wrap items-center gap-[6px]">
                                <input
                                  type="checkbox"
                                  checked={isSelected}
                                  disabled={isBusy}
                                  onChange={() =>
                                    handleToggleSelection(
                                      'listings',
                                      listing.id
                                    )
                                  }
                                  aria-label={copy.selectItemAria(
                                    listing.title
                                  )}
                                  data-testid={`listing-select-${listing.id}`}
                                  className="h-[18px] w-[18px] shrink-0 cursor-pointer accent-brand focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring disabled:cursor-not-allowed disabled:opacity-50"
                                />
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
                                  <RouteUiIcon
                                    name="checkCircle"
                                    aria-hidden="true"
                                  />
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
                                  <RouteUiIcon
                                    name="xCircle"
                                    aria-hidden="true"
                                  />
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

          <TabsContent
            id={reviewsPanelId}
            aria-labelledby={reviewsTabId}
            active={activeTab === 'reviews'}
            data-testid="moderation-panel-reviews"
          >
            {activeSecret && activeTab === 'reviews' && (
              <ReviewModerationErrorBoundary
                resetKey={activeSecret}
                title={copy.reviewsLoadErrorTitle}
                description={copy.reviewsLoadErrorDescription}
                repeatedDescription={copy.reviewsRepeatedErrorHint}
                retryLabel={copy.reviewsRetryButton}
                reloadLabel={copy.reviewsReloadPageButton}
                onRetry={handleReviewConsoleRetry}
              >
                <Suspense
                  fallback={
                    <Card
                      data-testid="review-moderation-loading-card"
                      aria-busy="true"
                    >
                      <CardContent
                        role="status"
                        aria-live="polite"
                        className="py-[28px] text-center text-[14px] text-fg-secondary"
                      >
                        {copy.reviewsLoadingLabel}
                      </CardContent>
                    </Card>
                  }
                >
                  <InnerReviewModerationConsole
                    key={reviewConsoleRetryNonce}
                    locale={locale === 'en' ? 'en' : 'vi'}
                    secret={activeSecret}
                    onAuthLocked={lockWithError}
                    onCountChange={setReviewQueueCount}
                  />
                </Suspense>
              </ReviewModerationErrorBoundary>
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
            <RouteUiIcon name="x" aria-hidden="true" size={20} />
          </DialogClose>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-[20px] py-[16px]">
          {previewPhoto && isSafeImageUrl(previewPhoto.url) && (
            <img
              src={previewPhoto.url}
              alt={`${previewPhoto.uploader_display_name} - ${formatModerationPlaceDisplay(previewPhoto).title ?? formatModerationPlaceDisplay(previewPhoto).slug ?? previewPhoto.place_id}`}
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
            <RouteUiIcon name="x" aria-hidden="true" size={20} />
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
            <RouteUiIcon name="trash" aria-hidden="true" />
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
            <RouteUiIcon name="x" aria-hidden="true" size={20} />
          </DialogClose>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-[20px] py-[16px]">
          {confirmRevokeClaim && (
            <p className="mt-[0px]! mb-[12px]! text-[13px]! font-semibold text-fg-primary!">
              {formatModerationClaimLabel(confirmRevokeClaim)}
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
            <RouteUiIcon name="xCircle" aria-hidden="true" />
            <span>
              {confirmRevokeClaim && claimBusyId === confirmRevokeClaim.id
                ? copy.workingButton
                : copy.revokeConfirmButton}
            </span>
          </Button>
        </DialogFooter>
      </Dialog>

      {/* Batch moderation confirmation modal */}
      <Dialog
        open={pendingBatch !== null}
        dismissible={!batchRunning}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !batchRunning) {
            setPendingBatch(null);
            setBatchNoteInput('');
          }
        }}
        data-testid="moderation-batch-confirm-dialog"
      >
        <DialogHeader className="flex-row items-start justify-between gap-[12px]">
          <div className="min-w-0">
            <DialogTitle>
              {pendingBatch
                ? pendingBatch.action === 'approve'
                  ? copy.batchDialogApproveTitle(pendingBatch.ids.length)
                  : copy.batchDialogRejectTitle(pendingBatch.ids.length)
                : ''}
            </DialogTitle>
            {pendingBatch && (
              <DialogDescription>
                {copy.batchDialogDescription(
                  pendingBatch.scope,
                  pendingBatch.action
                )}
              </DialogDescription>
            )}
          </div>
          <DialogClose aria-label={copy.closeLabel} disabled={batchRunning}>
            <RouteUiIcon name="x" aria-hidden="true" size={20} />
          </DialogClose>
        </DialogHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-[20px] py-[16px]">
          {pendingBatch && (
            <ul className="mt-[0px] mb-[14px] flex flex-col gap-[4px] rounded-[8px] border-[1px] border-solid border-border-subtle bg-elevated px-[14px] py-[10px] pl-[26px] text-[12px] text-fg-primary">
              {pendingBatch.labels.slice(0, 5).map((label, index) => (
                <li key={pendingBatch.ids[index] ?? index}>{label}</li>
              ))}
              {pendingBatch.labels.length > 5 && (
                <li className="list-none font-medium text-fg-secondary">
                  {copy.batchMoreItemsLabel(pendingBatch.labels.length - 5)}
                </li>
              )}
            </ul>
          )}

          {batchDialogSupportsNote && (
            <div>
              <label
                htmlFor={batchNoteInputId}
                className="mb-[6px] block text-[13px] font-medium text-fg-primary"
              >
                {copy.batchNoteLabel}
              </label>
              <Input
                id={batchNoteInputId}
                type="text"
                maxLength={500}
                value={batchNoteInput}
                onChange={(event) => setBatchNoteInput(event.target.value)}
                placeholder={copy.batchNotePlaceholder}
                disabled={batchRunning}
              />
            </div>
          )}

          {batchRunning && batchProgress && (
            <p
              role="status"
              className="mt-[12px]! mb-[0px]! text-[13px] font-medium text-fg-secondary"
            >
              {copy.batchProgressLabel(
                batchProgress.completed,
                batchProgress.total
              )}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            autoFocus
            disabled={batchRunning}
            onClick={() => {
              setPendingBatch(null);
              setBatchNoteInput('');
            }}
          >
            {copy.cancelLabel}
          </Button>
          <Button
            type="button"
            variant={pendingBatch?.action === 'approve' ? 'success' : 'warning'}
            size="sm"
            disabled={!pendingBatch || batchRunning}
            onClick={() => void handleConfirmBatch()}
            data-testid="moderation-batch-confirm-submit"
          >
            {pendingBatch?.action === 'approve' ? (
              <RouteUiIcon name="checkCircle" aria-hidden="true" />
            ) : (
              <RouteUiIcon name="xCircle" aria-hidden="true" />
            )}
            <span>
              {batchRunning && batchProgress
                ? copy.batchProgressLabel(
                    batchProgress.completed,
                    batchProgress.total
                  )
                : pendingBatch?.action === 'approve'
                  ? copy.batchConfirmApproveButton
                  : copy.batchConfirmRejectButton}
            </span>
          </Button>
        </DialogFooter>
      </Dialog>
    </section>
  );
}
