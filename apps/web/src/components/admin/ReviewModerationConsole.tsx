'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { RouteUiIcon } from '@/components/elementary/RouteUiIcon';
import StarRating from '@/components/elementary/StarRating';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';

const REVIEW_STATUS_FILTERS = [
  'pending',
  'approved',
  'rejected',
  'all',
] as const;
export type ReviewStatusFilter = (typeof REVIEW_STATUS_FILTERS)[number];

const REJECTION_CATEGORIES = [
  'seeding_fake',
  'low_value_coin_spam',
  'competitor_sabotage',
  'review_bombing',
] as const;
type RejectionCategory = (typeof REJECTION_CATEGORIES)[number];

export interface AdminCommunityReview {
  readonly id: string;
  readonly product_id: string | null;
  readonly master_product_id: string | null;
  readonly item_id: string | null;
  readonly target_title: string | null;
  readonly target_slug: string | null;
  readonly author_name: string;
  readonly rating_star: number;
  readonly rating_exact: number | null;
  readonly comment: string | null;
  readonly writer_verdict: string | null;
  readonly variation?: string | null;
  readonly writer_pros?: readonly string[];
  readonly writer_cons?: readonly string[];
  readonly writer_criterion_points?: Readonly<
    Record<
      string,
      { readonly pros?: readonly string[]; readonly cons?: readonly string[] }
    >
  >;
  readonly created_at: string;
  readonly edited_at: string | null;
  readonly helpfulness_weight: number;
  readonly generation: number;
  readonly input_hash: string;
  readonly verdict: string;
  readonly flag_category: string | null;
  readonly include_in_rating: boolean;
  readonly reason: string | null;
  readonly detector: string;
  readonly detector_version: string;
  readonly analyzed_at: string | null;
}

interface ReviewModerationCopy {
  readonly filterLabels: Record<ReviewStatusFilter, string>;
  readonly statusPending: string;
  readonly statusApproved: string;
  readonly statusRejected: string;
  readonly refreshButton: string;
  readonly refreshingButton: string;
  readonly loadingLabel: string;
  readonly emptyQueue: string;
  readonly approveButton: string;
  readonly rejectButton: string;
  readonly categoryLabel: string;
  readonly categoryOptions: Record<RejectionCategory, string>;
  readonly approvedNotice: string;
  readonly rejectedNotice: string;
  readonly staleNotice: string;
  readonly genericError: string;
  readonly unauthorizedError: string;
  readonly notConfiguredError: string;
  readonly loadErrorTitle: string;
  readonly retryButton: string;
  readonly generationLabel: string;
  readonly editedLabel: string;
  readonly verdictLabel: string;
  readonly flagReasonLabel: string;
}

const COPY_BY_LOCALE: Record<'vi' | 'en', ReviewModerationCopy> = {
  vi: {
    filterLabels: {
      pending: 'Chờ duyệt',
      approved: 'Đã duyệt',
      rejected: 'Đã từ chối',
      all: 'Tất cả',
    },
    statusPending: 'Chờ kiểm duyệt',
    statusApproved: 'Đang tính điểm',
    statusRejected: 'Đã loại khỏi điểm',
    refreshButton: 'Tải lại',
    refreshingButton: 'Đang tải...',
    loadingLabel: 'Đang tải danh sách đánh giá cộng đồng...',
    emptyQueue: 'Không có đánh giá cộng đồng nào trong mục này.',
    approveButton: 'Duyệt và tính điểm',
    rejectButton: 'Từ chối',
    categoryLabel: 'Lý do từ chối',
    categoryOptions: {
      seeding_fake: 'Seeding / Đánh giá ảo',
      low_value_coin_spam: 'Spam cày xu / Nội dung rác',
      competitor_sabotage: 'Đối thủ dìm hàng',
      review_bombing: 'Bom đánh giá bất thường',
    },
    approvedNotice: 'Đã duyệt đánh giá và cập nhật điểm trung bình.',
    rejectedNotice: 'Đã từ chối đánh giá và loại khỏi điểm trung bình.',
    staleNotice:
      'Đánh giá vừa được chỉnh sửa hoặc đã có người duyệt trước đó. Danh sách đã được tải lại.',
    genericError: 'Không thể xử lý yêu cầu kiểm duyệt đánh giá lúc này.',
    unauthorizedError: 'Mã kiểm duyệt không hợp lệ hoặc đã hết hạn.',
    notConfiguredError:
      'Hệ thống chưa cấu hình mã bí mật kiểm duyệt trên máy chủ (503).',
    loadErrorTitle: 'Không thể tải hàng đợi đánh giá cộng đồng',
    retryButton: 'Thử tải lại',
    generationLabel: 'Phiên bản',
    editedLabel: 'Đã chỉnh sửa',
    verdictLabel: 'Nhận định',
    flagReasonLabel: 'Cảnh báo hệ thống',
  },
  en: {
    filterLabels: {
      pending: 'Pending',
      approved: 'Approved',
      rejected: 'Rejected',
      all: 'All',
    },
    statusPending: 'Pending review',
    statusApproved: 'Counted in rating',
    statusRejected: 'Excluded from rating',
    refreshButton: 'Refresh',
    refreshingButton: 'Loading...',
    loadingLabel: 'Loading community reviews...',
    emptyQueue: 'No community reviews in this queue.',
    approveButton: 'Approve & count',
    rejectButton: 'Reject',
    categoryLabel: 'Rejection category',
    categoryOptions: {
      seeding_fake: 'Seeding / Fake review',
      low_value_coin_spam: 'Coin spam / Low-value filler',
      competitor_sabotage: 'Competitor sabotage',
      review_bombing: 'Review bombing',
    },
    approvedNotice: 'Review approved and rating aggregates refreshed.',
    rejectedNotice: 'Review rejected and excluded from rating.',
    staleNotice:
      'This review was edited or moderated concurrently. The queue has been refreshed.',
    genericError: 'Could not complete review moderation right now.',
    unauthorizedError: 'Invalid or expired moderation secret.',
    notConfiguredError:
      'Moderation secret is not configured on the server (503).',
    loadErrorTitle: 'Could not load community reviews queue',
    retryButton: 'Retry',
    generationLabel: 'Gen',
    editedLabel: 'Edited',
    verdictLabel: 'Summary',
    flagReasonLabel: 'Automated signal',
  },
};

export interface ReviewModerationConsoleProps {
  readonly locale: 'vi' | 'en';
  readonly secret: string;
  readonly onAuthLocked?: (message: string) => void;
  readonly onCountChange?: (count: number | null) => void;
}

export function isReviewModerationNotConfiguredResponse(
  status: number,
  code: unknown
): boolean {
  return status === 503 && code === 'MODERATION_NOT_CONFIGURED';
}

export type AdminReviewsQueueFetchOutcome =
  | { readonly kind: 'ok'; readonly reviews: readonly AdminCommunityReview[] }
  | { readonly kind: 'auth_locked'; readonly error: string }
  | { readonly kind: 'queue_error'; readonly error: string };

export type AdminReviewsMutationOutcome =
  | { readonly kind: 'ok' }
  | { readonly kind: 'auth_locked'; readonly error: string }
  | { readonly kind: 'stale'; readonly message: string }
  | { readonly kind: 'error'; readonly error: string };

export async function parseAdminReviewsQueueResponse(
  res: Pick<Response, 'ok' | 'status' | 'json'>,
  messages: {
    readonly unauthorizedError: string;
    readonly notConfiguredError: string;
    readonly genericError: string;
  }
): Promise<AdminReviewsQueueFetchOutcome> {
  if (res.status === 401) {
    return { kind: 'auth_locked', error: messages.unauthorizedError };
  }

  const json = (await res.json().catch(() => null)) as {
    readonly ok?: boolean;
    readonly data?: { readonly reviews?: AdminCommunityReview[] };
    readonly error?: string;
    readonly code?: string;
  } | null;

  if (isReviewModerationNotConfiguredResponse(res.status, json?.code)) {
    return { kind: 'auth_locked', error: messages.notConfiguredError };
  }

  if (!res.ok || !json?.ok) {
    return {
      kind: 'queue_error',
      error: json?.error || messages.genericError,
    };
  }

  return {
    kind: 'ok',
    reviews: Array.isArray(json.data?.reviews) ? json.data.reviews : [],
  };
}

export async function parseAdminReviewsMutationResponse(
  res: Pick<Response, 'ok' | 'status' | 'json'>,
  messages: {
    readonly unauthorizedError: string;
    readonly notConfiguredError: string;
    readonly staleNotice: string;
    readonly genericError: string;
  }
): Promise<AdminReviewsMutationOutcome> {
  if (res.status === 401) {
    return { kind: 'auth_locked', error: messages.unauthorizedError };
  }
  if (res.status === 409) {
    return { kind: 'stale', message: messages.staleNotice };
  }

  const json = (await res.json().catch(() => null)) as {
    readonly ok?: boolean;
    readonly error?: string;
    readonly code?: string;
  } | null;

  if (isReviewModerationNotConfiguredResponse(res.status, json?.code)) {
    return { kind: 'auth_locked', error: messages.notConfiguredError };
  }

  if (!res.ok || !json?.ok) {
    return {
      kind: 'error',
      error: json?.error || messages.genericError,
    };
  }

  return { kind: 'ok' };
}

export default function ReviewModerationConsole({
  locale,
  secret,
  onAuthLocked,
  onCountChange,
}: ReviewModerationConsoleProps) {
  const copy = COPY_BY_LOCALE[locale];
  const [statusFilter, setStatusFilter] =
    useState<ReviewStatusFilter>('pending');
  const statusFilterRef = useRef<ReviewStatusFilter>('pending');
  statusFilterRef.current = statusFilter;
  const [reviews, setReviews] = useState<readonly AdminCommunityReview[]>([]);
  const [loading, setLoading] = useState(false);
  const [queueLoadError, setQueueLoadError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [categories, setCategories] = useState<
    Record<string, RejectionCategory>
  >({});
  const [notice, setNotice] = useState<{
    readonly kind: 'success' | 'error' | 'info';
    readonly message: string;
  } | null>(null);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const fetchReviews = useCallback(
    async (filter: ReviewStatusFilter) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const reqSeq = ++requestSeqRef.current;

      setLoading(true);
      setQueueLoadError(null);
      setNotice((prev) => (prev?.kind === 'error' ? null : prev));
      try {
        const res = await fetch(
          `/api/v1/rate/admin/reviews?status=${encodeURIComponent(filter)}&limit=50`,
          {
            method: 'GET',
            headers: {
              'X-Rate-Moderation-Secret': secret,
            },
            cache: 'no-store',
            redirect: 'error',
            signal: controller.signal,
          }
        );
        if (reqSeq !== requestSeqRef.current) return;
        const outcome = await parseAdminReviewsQueueResponse(res, {
          unauthorizedError: copy.unauthorizedError,
          notConfiguredError: copy.notConfiguredError,
          genericError: copy.genericError,
        });
        if (reqSeq !== requestSeqRef.current) return;
        if (outcome.kind === 'auth_locked') {
          onAuthLocked?.(outcome.error);
          return;
        }
        if (outcome.kind === 'queue_error') {
          setReviews([]);
          setQueueLoadError(outcome.error);
          if (filter === 'pending') {
            onCountChange?.(null);
          }
          setNotice({
            kind: 'error',
            message: outcome.error,
          });
          return;
        }
        setQueueLoadError(null);
        setNotice((prev) => (prev?.kind === 'error' ? null : prev));
        setReviews(outcome.reviews);
        if (filter === 'pending') {
          onCountChange?.(outcome.reviews.length);
        }
      } catch (err) {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError') ||
          reqSeq !== requestSeqRef.current
        ) {
          return;
        }
        setReviews([]);
        setQueueLoadError(copy.genericError);
        if (filter === 'pending') {
          onCountChange?.(null);
        }
        setNotice({ kind: 'error', message: copy.genericError });
      } finally {
        if (reqSeq === requestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [
      copy.genericError,
      copy.notConfiguredError,
      copy.unauthorizedError,
      onAuthLocked,
      onCountChange,
      secret,
    ]
  );

  useEffect(() => {
    void fetchReviews(statusFilter);
    return () => {
      abortRef.current?.abort();
    };
  }, [fetchReviews, statusFilter]);

  const handleModerate = async (
    review: AdminCommunityReview,
    action: 'approve' | 'reject'
  ) => {
    setBusyId(review.id);
    setNotice(null);
    try {
      const flagCategory =
        action === 'reject'
          ? (categories[review.id] ?? 'seeding_fake')
          : undefined;
      const res = await fetch('/api/v1/rate/admin/reviews', {
        method: 'PATCH',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          'X-Rate-Moderation-Secret': secret,
        },
        redirect: 'error',
        body: JSON.stringify({
          reviewId: review.id,
          action,
          generation: review.generation,
          inputHash: review.input_hash,
          ...(flagCategory ? { flagCategory } : {}),
        }),
      });
      const outcome = await parseAdminReviewsMutationResponse(res, {
        unauthorizedError: copy.unauthorizedError,
        notConfiguredError: copy.notConfiguredError,
        staleNotice: copy.staleNotice,
        genericError: copy.genericError,
      });
      if (outcome.kind === 'auth_locked') {
        onAuthLocked?.(outcome.error);
        return;
      }
      if (outcome.kind === 'stale') {
        setNotice({ kind: 'info', message: outcome.message });
        await fetchReviews(statusFilterRef.current);
        return;
      }
      if (outcome.kind === 'error') {
        setNotice({
          kind: 'error',
          message: outcome.error,
        });
        return;
      }
      setNotice({
        kind: 'success',
        message:
          action === 'approve' ? copy.approvedNotice : copy.rejectedNotice,
      });
      await fetchReviews(statusFilterRef.current);
    } catch {
      setNotice({ kind: 'error', message: copy.genericError });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div
      className="flex flex-col gap-[16px]"
      data-testid="review-moderation-console"
    >
      <div className="flex flex-wrap items-center justify-between gap-[10px]">
        <div
          className="flex flex-wrap items-center gap-[8px]"
          role="group"
          aria-label="Review moderation status filter"
        >
          {REVIEW_STATUS_FILTERS.map((filter) => (
            <Button
              key={filter}
              type="button"
              size="sm"
              variant={statusFilter === filter ? 'primary' : 'outline'}
              disabled={busyId !== null}
              onClick={() => setStatusFilter(filter)}
              data-testid={`review-filter-${filter}`}
            >
              {copy.filterLabels[filter]}
            </Button>
          ))}
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={loading}
          onClick={() => void fetchReviews(statusFilter)}
          data-testid="review-queue-refresh"
        >
          <RouteUiIcon name="arrowClockwise" aria-hidden="true" />
          <span>{loading ? copy.refreshingButton : copy.refreshButton}</span>
        </Button>
      </div>

      {notice && !queueLoadError && (
        <div
          role={notice.kind === 'error' ? 'alert' : 'status'}
          className={`rounded-[10px] border-[1px] border-solid px-[14px] py-[10px] text-[13px] font-medium ${
            notice.kind === 'error'
              ? 'border-destructive/40 bg-destructive/10 text-destructive'
              : notice.kind === 'success'
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                : 'border-border-subtle bg-surface-subtle text-fg-secondary'
          }`}
        >
          {notice.message}
        </div>
      )}

      {loading && reviews.length === 0 ? (
        <Card>
          <CardContent className="py-[28px] text-center text-[14px] text-fg-muted">
            {copy.loadingLabel}
          </CardContent>
        </Card>
      ) : queueLoadError !== null ? (
        <Card role="alert" data-testid="review-queue-error-card">
          <CardContent className="flex flex-col items-center gap-[10px] py-[28px] text-center">
            <RouteUiIcon
              name="exclamationTriangle"
              size={22}
              aria-hidden="true"
              className="text-status-warn-fg"
            />
            <p className="m-[0px]! text-[14px] font-semibold text-fg-primary">
              {copy.loadErrorTitle}
            </p>
            <p className="m-[0px]! max-w-[460px] text-[13px] text-fg-secondary">
              {queueLoadError}
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={loading}
              onClick={() => void fetchReviews(statusFilter)}
              data-testid="review-queue-retry"
            >
              <RouteUiIcon name="arrowClockwise" aria-hidden="true" />
              <span>{copy.retryButton}</span>
            </Button>
          </CardContent>
        </Card>
      ) : reviews.length === 0 ? (
        <Card>
          <CardContent className="py-[28px] text-center text-[14px] text-fg-muted">
            {copy.emptyQueue}
          </CardContent>
        </Card>
      ) : (
        <div className="flex flex-col gap-[12px]">
          {reviews.map((review) => {
            const isBusy = busyId !== null;
            const statusBadge = review.include_in_rating
              ? { label: copy.statusApproved, variant: 'success' as const }
              : review.verdict === 'fake'
                ? {
                    label: copy.statusRejected,
                    variant: 'danger' as const,
                  }
                : { label: copy.statusPending, variant: 'secondary' as const };

            return (
              <Card
                key={review.id}
                data-testid={`review-mod-card-${review.id}`}
              >
                <CardHeader className="flex flex-col gap-[8px] pb-[10px]">
                  <div className="flex flex-wrap items-center justify-between gap-[8px]">
                    <div className="flex flex-wrap items-center gap-[10px]">
                      <span className="text-[14px] font-semibold text-fg-primary">
                        {review.author_name}
                      </span>
                      <StarRating
                        value={review.rating_exact ?? review.rating_star}
                        size="sm"
                      />
                      <Badge variant={statusBadge.variant}>
                        {statusBadge.label}
                      </Badge>
                      {review.flag_category &&
                        review.flag_category !== 'authentic' && (
                          <Badge variant="outline">
                            {review.flag_category}
                          </Badge>
                        )}
                      {review.edited_at && (
                        <Badge variant="outline">{copy.editedLabel}</Badge>
                      )}
                    </div>
                    <span className="text-[12px] text-fg-muted">
                      {copy.generationLabel} #{review.generation} -{' '}
                      {review.detector_version || review.detector}
                    </span>
                  </div>

                  {review.target_title && (
                    <div className="text-[13px] text-fg-secondary">
                      <span className="font-medium">{review.target_title}</span>
                    </div>
                  )}
                </CardHeader>

                <CardContent className="flex flex-col gap-[12px]">
                  {review.variation && (
                    <p className="m-[0px]! text-[12px] text-fg-muted">
                      Variant: {review.variation}
                    </p>
                  )}
                  {review.writer_verdict && (
                    <p className="m-[0px]! text-[13px] font-medium text-fg-primary">
                      {copy.verdictLabel}: {review.writer_verdict}
                    </p>
                  )}
                  {review.comment && (
                    <p className="m-[0px]! whitespace-pre-wrap text-[13px] text-fg-secondary">
                      {review.comment}
                    </p>
                  )}
                  {((review.writer_pros && review.writer_pros.length > 0) ||
                    (review.writer_cons && review.writer_cons.length > 0)) && (
                    <div className="flex flex-col gap-[4px] text-[12px] text-fg-secondary">
                      {review.writer_pros?.map((line, idx) => (
                        <div key={`pro-${idx}`}>+ {line}</div>
                      ))}
                      {review.writer_cons?.map((line, idx) => (
                        <div key={`con-${idx}`}>- {line}</div>
                      ))}
                    </div>
                  )}
                  {review.writer_criterion_points &&
                    Object.keys(review.writer_criterion_points).length > 0 && (
                      <div className="flex flex-col gap-[4px] text-[12px] text-fg-secondary">
                        {Object.entries(review.writer_criterion_points).map(
                          ([key, pts]) => (
                            <div key={key}>
                              <strong>{key}:</strong>{' '}
                              {[
                                ...(pts.pros ?? []).map((p) => `+ ${p}`),
                                ...(pts.cons ?? []).map((c) => `- ${c}`),
                              ].join(' | ')}
                            </div>
                          )
                        )}
                      </div>
                    )}
                  {review.reason && (
                    <p className="m-[0px]! rounded-[8px] bg-surface-subtle px-[10px] py-[6px] text-[12px] text-fg-secondary">
                      <strong>{copy.flagReasonLabel}:</strong> {review.reason}
                    </p>
                  )}

                  <div className="flex flex-col gap-[8px] sm:flex-row sm:items-center sm:justify-end">
                    <select
                      aria-label={copy.categoryLabel}
                      value={categories[review.id] ?? 'seeding_fake'}
                      onChange={(event) =>
                        setCategories((prev) => ({
                          ...prev,
                          [review.id]: event.target.value as RejectionCategory,
                        }))
                      }
                      disabled={isBusy}
                      className="h-[36px] rounded-[8px] border-[1px] border-solid border-border-subtle bg-surface px-[10px] text-[13px] text-fg-primary"
                    >
                      {REJECTION_CATEGORIES.map((cat) => (
                        <option key={cat} value={cat}>
                          {copy.categoryOptions[cat]}
                        </option>
                      ))}
                    </select>
                    <div className="flex items-center gap-[8px]">
                      <Button
                        type="button"
                        size="sm"
                        variant="success"
                        disabled={isBusy}
                        onClick={() => void handleModerate(review, 'approve')}
                        data-testid={`review-approve-${review.id}`}
                      >
                        <RouteUiIcon name="checkCircle" aria-hidden="true" />
                        <span>{copy.approveButton}</span>
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="warning"
                        disabled={isBusy}
                        onClick={() => void handleModerate(review, 'reject')}
                        data-testid={`review-reject-${review.id}`}
                      >
                        <RouteUiIcon name="xCircle" aria-hidden="true" />
                        <span>{copy.rejectButton}</span>
                      </Button>
                    </div>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
