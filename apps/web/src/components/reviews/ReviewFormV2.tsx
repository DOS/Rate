'use client';

import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { BsExclamationTriangle, BsStarFill, BsX } from 'react-icons/bs';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  REVIEW_CRITERION_POINTS_MAX,
  REVIEW_POINTS_MAX,
  REVIEW_VERDICT_MAX,
  getRatingCriteria,
  getRatingCriterionLabel,
  type RatingCriterion,
} from '@repo/shared-data/rules';
import type { ReviewItem } from '@/lib/rate-domain';
import { jsonWriteHeaders } from '@/lib/auth/access-token';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import { submitErrorKey } from '@/lib/review-display';
import { formatDecimal } from '@/lib/locale-format';
import {
  REVIEW_FORM_VERSION,
  REVIEW_V2_DRAFT_PREFIX,
  emptyReviewV2Draft,
  parseReviewV2Draft,
  reviewV2Errors,
  reviewV2InputFromDraft,
  reviewV2Star,
  splitEditCriteria,
  type EditCriteriaSplit,
  type ReviewV2Draft,
  type ReviewV2Error,
  type ReviewV2MessageKey,
} from '@/lib/review-form-v2';

export interface ReviewFormV2Props {
  masterProductId?: string;
  productName: string;
  /** The category row the v2 RPC rates against (never guessed). */
  categorySlug?: string;
  defaultAuthorName: string;
  onStored: (review: ReviewItem) => void;
  /** When set, edits an existing community review via PATCH instead of creating one. */
  editingReview?: ReviewItem;
  onCancel?: () => void;
}

const MESSAGE_KEYS = new Set<ReviewV2MessageKey>([
  'v2ErrCriterion',
  'v2ErrRequired',
  'v2ErrSkipped',
  'v2ErrVerdict',
  'v2ErrCount',
  'v2ErrLength',
  'v2ErrNoContent',
  'v2ErrEvasive',
  'v2ErrDuplicate',
  'v2ErrBoth',
  'v2ErrRejected',
]);

/** Field errors from the API, kept only when they have the known shape. */
function apiFieldErrors(value: unknown): ReviewV2Error[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (e): e is ReviewV2Error =>
        Boolean(e) &&
        typeof e.field === 'string' &&
        e.field.length <= 80 &&
        MESSAGE_KEYS.has(e.key)
    )
    .slice(0, 40)
    .map((e) => ({
      field: e.field,
      key: e.key,
      values:
        e.values && typeof e.values === 'object'
          ? Object.fromEntries(
              Object.entries(e.values).filter(
                ([, v]) => typeof v === 'number' && Number.isFinite(v)
              )
            )
          : undefined,
    }));
}

/**
 * Stars from 1 to 5 in half steps, as a radio group: one tab stop, arrows
 * move by half a star (design 4.1, no default value).
 */
function HalfStarPicker({
  value,
  label,
  invalid,
  required,
  describedBy,
  onChange,
}: {
  value: number | null;
  label: string;
  invalid: boolean;
  required: boolean;
  describedBy?: string;
  onChange: (star: number) => void;
}) {
  const t = useTranslations('reviews');
  const locale = useLocale();
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const focusable = value ?? 1;

  function move(next: number) {
    const star = Math.max(1, Math.min(5, next));
    onChange(star);
    refs.current[String(star)]?.focus();
  }

  function handleKey(e: React.KeyboardEvent) {
    const step =
      e.key === 'ArrowRight' || e.key === 'ArrowUp'
        ? 0.5
        : e.key === 'ArrowLeft' || e.key === 'ArrowDown'
          ? -0.5
          : 0;
    if (step) {
      e.preventDefault();
      move((value ?? (step > 0 ? 0.5 : 1.5)) + step);
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      move(e.key === 'Home' ? 1 : 5);
    }
  }

  return (
    <div
      role="radiogroup"
      aria-label={label}
      aria-invalid={invalid || undefined}
      aria-required={required || undefined}
      aria-describedby={describedBy}
      className="inline-flex items-center"
    >
      {[1, 2, 3, 4, 5].map((n) => {
        const fill =
          value != null && value >= n
            ? 100
            : value != null && value >= n - 0.5
              ? 50
              : 0;
        return (
          <span key={n} className="relative inline-block h-[1.6rem] w-[1.6rem]">
            <BsStarFill
              aria-hidden="true"
              className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 text-fg-muted opacity-25"
              size={20}
            />
            {fill > 0 && (
              <span
                aria-hidden="true"
                className="absolute top-0 left-0 h-full overflow-hidden"
                style={{ width: `${fill}%` }}
              >
                <BsStarFill
                  className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 text-ink-warning"
                  style={{ left: `${(100 * 50) / fill}%` }}
                  size={20}
                />
              </span>
            )}
            {[n - 0.5, n].map((star) =>
              star < 1 ? null : (
                <button
                  key={star}
                  ref={(el) => {
                    refs.current[String(star)] = el;
                  }}
                  type="button"
                  role="radio"
                  aria-checked={value === star}
                  aria-label={t('v2StarAria', {
                    criterion: label,
                    star: formatDecimal(star, locale, star % 1 ? 1 : 0),
                  })}
                  tabIndex={star === focusable ? 0 : -1}
                  onClick={() => onChange(star)}
                  onKeyDown={handleKey}
                  className="absolute top-0 h-full cursor-pointer border-[0px] bg-[transparent] p-[0px] focus-visible:outline-2 focus-visible:outline-focus-ring"
                  // The first star has no half below 1: it takes the whole star.
                  style={{
                    left: star === 1 || star % 1 ? 0 : '50%',
                    width: star === 1 ? '100%' : '50%',
                  }}
                />
              )
            )}
          </span>
        );
      })}
    </div>
  );
}

function LineList({
  label,
  hint,
  field,
  lines,
  max,
  errorFor,
  onChange,
}: {
  label: string;
  hint?: string;
  field: string;
  lines: string[];
  max: number;
  errorFor: (field: string) => string | null;
  onChange: (lines: string[]) => void;
}) {
  const t = useTranslations('reviews');
  const baseId = useId();
  const listError = errorFor(field);
  const listErrorId = `${baseId}-err`;
  const rows = lines.length > 0 ? lines : [''];
  // Blank lines are dropped before the check, so error N is the Nth line
  // with text in it, not the Nth row.
  let checked = -1;
  const checkedIndex = rows.map((line) =>
    line.trim() ? (checked += 1) : null
  );
  return (
    <fieldset
      className="mb-[8px] border-[0px] p-[0px]"
      aria-describedby={listError ? listErrorId : undefined}
    >
      <legend className="mb-[4px] text-[13px] font-semibold text-fg-primary">
        {label}
      </legend>
      {rows.map((line, index) => {
        const at = checkedIndex[index];
        const error = at == null ? null : errorFor(`${field}.${at}`);
        const errorId = `${baseId}-${index}-err`;
        return (
          <div key={index} className="mb-[4px]">
            <div className="flex items-center gap-[4px]">
              <Input
                type="text"
                value={line}
                maxLength={200}
                placeholder={index === 0 ? hint : undefined}
                aria-label={`${label} ${index + 1}`}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? errorId : undefined}
                onChange={(e) =>
                  onChange(
                    rows.map((l, i) => (i === index ? e.target.value : l))
                  )
                }
                className={`h-9 text-[13px] ${error ? 'border-status-bad-fg!' : ''}`}
              />
              {rows.length > 1 && (
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  aria-label={t('v2RemoveLine')}
                  onClick={() => onChange(rows.filter((_, i) => i !== index))}
                >
                  <BsX aria-hidden="true" />
                </Button>
              )}
            </div>
            {error && (
              <div id={errorId} className="text-[13px] text-ink-danger">
                {error}
              </div>
            )}
          </div>
        );
      })}
      {listError && (
        <div id={listErrorId} className="text-[13px] text-ink-danger">
          {listError}
        </div>
      )}
      {rows.length < max && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => onChange([...rows, ''])}
        >
          + {t('v2AddLine')}
        </Button>
      )}
    </fieldset>
  );
}

function initialDraftFromReview(
  review: ReviewItem,
  split: EditCriteriaSplit
): ReviewV2Draft {
  const verdict = review.writer_verdict ?? '';
  const distinctComment =
    review.comment && review.comment.trim() !== verdict.trim()
      ? review.comment
      : '';
  return {
    ratings: { ...split.ratings },
    verdict,
    pros: review.writer_pros?.length ? [...review.writer_pros] : [''],
    cons: review.writer_cons?.length ? [...review.writer_cons] : [''],
    points: split.points,
    comment: distinctComment,
  };
}

/**
 * The v2 review form (DOS/Rate#1544, design #1531 section 4.1): per-category
 * criteria in half stars with the weighted star beside them, a verdict, 1-5
 * pros and cons, and optional pros and cons per rated criterion. Errors show
 * on the field they belong to, and the draft stays in the browser until the
 * review is stored.
 */
export default function ReviewFormV2({
  masterProductId,
  productName,
  categorySlug,
  defaultAuthorName,
  onStored,
  editingReview,
  onCancel,
}: ReviewFormV2Props) {
  const t = useTranslations('reviews');
  const locale = useLocale();
  const fieldId = useId();
  const isEditMode = Boolean(editingReview);
  const criteria: readonly RatingCriterion[] = useMemo(
    () => getRatingCriteria(categorySlug ?? null),
    [categorySlug]
  );
  const labelOf = (c: RatingCriterion) => getRatingCriterionLabel(c, locale);
  const draftKey =
    !isEditMode && masterProductId
      ? `${REVIEW_V2_DRAFT_PREFIX}${masterProductId}`
      : null;

  // A review written with an older criteria version keeps what the newest
  // list has a key for; the rest is shown, never dropped silently.
  const editSplit = useMemo(
    () =>
      editingReview
        ? splitEditCriteria(
            categorySlug ?? null,
            editingReview.criteria_ratings,
            editingReview.writer_criterion_points,
            editingReview.criteria_version
          )
        : null,
    [editingReview, categorySlug]
  );
  const [draft, setDraft] = useState<ReviewV2Draft>(() =>
    editingReview && editSplit
      ? initialDraftFromReview(editingReview, editSplit)
      : emptyReviewV2Draft()
  );
  const [draftLoaded, setDraftLoaded] = useState(false);
  const [authorName, setAuthorName] = useState('');
  const [variation, setVariation] = useState(
    () => editingReview?.variation ?? ''
  );
  const [openPoints, setOpenPoints] = useState<string | null>(null);
  const [attempted, setAttempted] = useState(false);
  const [serverErrors, setServerErrors] = useState<ReviewV2Error[]>([]);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!draftKey) return;
    try {
      const saved = parseReviewV2Draft(
        window.localStorage.getItem(draftKey),
        categorySlug ?? null
      );
      if (saved) setDraft(saved);
    } catch {
      // Storage blocked: the form starts empty.
    }
    setDraftLoaded(true);
  }, [draftKey, categorySlug]);

  useEffect(() => {
    if (!draftLoaded || !draftKey) return;
    try {
      window.localStorage.setItem(draftKey, JSON.stringify(draft));
    } catch {
      // Storage full or blocked: the draft lives only in the page.
    }
  }, [draft, draftKey, draftLoaded]);

  const input = useMemo(() => reviewV2InputFromDraft(draft), [draft]);
  const overall = reviewV2Star(categorySlug ?? null, input.criteriaRatings);
  const liveErrors = useMemo(
    () => (attempted ? reviewV2Errors(categorySlug ?? null, input) : []),
    [attempted, categorySlug, input]
  );
  const errors = liveErrors.length > 0 ? liveErrors : serverErrors;
  const errorFor = (field: string): string | null => {
    const error = errors.find((e) => e.field === field);
    return error ? t(error.key, error.values) : null;
  };

  function update(next: (prev: ReviewV2Draft) => ReviewV2Draft) {
    setServerErrors([]);
    setDraft(next);
  }

  function setRating(key: string, star: number | null) {
    update((prev) => ({ ...prev, ratings: { ...prev.ratings, [key]: star } }));
    if (star == null && openPoints === key) setOpenPoints(null);
  }

  function setPoints(key: string, list: 'pros' | 'cons', lines: string[]) {
    update((prev) => {
      const entry = prev.points[key] ?? { pros: [], cons: [] };
      return {
        ...prev,
        points: { ...prev.points, [key]: { ...entry, [list]: lines } },
      };
    });
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitError(null);
    setAttempted(true);
    if (!masterProductId) {
      setSubmitError(t('errMissingMasterId'));
      return;
    }
    if (reviewV2Errors(categorySlug ?? null, input).length > 0) {
      setSubmitError(t('v2ErrInvalid'));
      return;
    }
    setSubmitting(true);
    try {
      let res: Response;
      if (editingReview) {
        const hadVariation = Boolean(editingReview.variation?.trim());
        const trimmedVariation = variation.trim();
        const hadDistinctComment = Boolean(
          editingReview.comment &&
          editingReview.comment.trim() !==
            (editingReview.writer_verdict ?? '').trim()
        );
        const trimmedComment = draft.comment.trim();
        const hadPoints = Boolean(
          editingReview.writer_criterion_points &&
          Object.keys(editingReview.writer_criterion_points).length > 0
        );
        const hasNextPoints = Boolean(
          input.criterionPoints && Object.keys(input.criterionPoints).length > 0
        );

        const patchBody: Record<string, unknown> = {
          masterProductId,
          formVersion: REVIEW_FORM_VERSION,
          criteriaRatings: input.criteriaRatings,
          verdict: input.verdict,
          pros: input.pros,
          cons: input.cons,
          ...(trimmedVariation
            ? { variation: trimmedVariation }
            : hadVariation
              ? { variation: '' }
              : {}),
          ...(trimmedComment
            ? { comment: trimmedComment }
            : hadDistinctComment
              ? { comment: '' }
              : {}),
          ...(hasNextPoints
            ? { criterionPoints: input.criterionPoints }
            : hadPoints
              ? { criterionPoints: {} }
              : {}),
        };
        res = await fetch(`/api/v1/rate/reviews/${editingReview.id}`, {
          method: 'PATCH',
          headers: await jsonWriteHeaders(),
          redirect: 'error',
          body: JSON.stringify(patchBody),
        });
      } else {
        res = await fetch('/api/v1/rate/reviews', {
          method: 'POST',
          headers: await jsonWriteHeaders(),
          redirect: 'error',
          body: JSON.stringify({
            masterProductId,
            formVersion: REVIEW_FORM_VERSION,
            authorName: authorName.trim() || defaultAuthorName,
            variation: variation.trim() || undefined,
            comment: draft.comment.trim() || undefined,
            ...input,
          }),
        });
      }
      if (res.status === 401) {
        cancelUnreadResponseBody(res);
        setSubmitError(t('errLoginRequired'));
        return;
      }
      const payload = await res.json().catch(() => null);
      if (!res.ok || !payload?.ok || !payload?.review) {
        setServerErrors(apiFieldErrors(payload?.fieldErrors));
        setSubmitError(
          t(
            submitErrorKey(
              payload?.code,
              isEditMode ? 'errEditFailed' : 'errSubmitFailed'
            )
          )
        );
        return;
      }
      if (!isEditMode) {
        try {
          if (draftKey) window.localStorage.removeItem(draftKey);
        } catch {
          // Nothing to clear when storage is blocked.
        }
        setDraft(emptyReviewV2Draft());
        setAttempted(false);
      }
      onStored(payload.review as ReviewItem);
    } catch {
      setSubmitError(t('errNetworkFailed'));
    } finally {
      setSubmitting(false);
    }
  }

  const skippedError = errorFor('criteria');
  const verdictError = errorFor('verdict');
  const commentError = errorFor('comment');
  const verdictLength = [...draft.verdict.trim()].length;
  const textareaBaseCls =
    'w-full min-w-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid bg-surface px-[12px] py-[8px] text-[13px] text-fg-primary placeholder:text-fg-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring';

  return (
    <form
      onSubmit={handleSubmit}
      noValidate
      data-testid={isEditMode ? 'review-edit-form-v2' : 'review-form-v2'}
      className={
        isEditMode
          ? 'mt-[8px] mb-[8px] rounded-[12px] border-[1px] border-solid border-ink-primary/25 bg-elevated p-[16px]'
          : 'mb-[24px] rounded-[14px] border-[1px] border-solid border-ink-primary/25 bg-elevated p-[20px] sm:p-[24px]'
      }
    >
      <h3 className="mt-[0px]! mb-[12px]! text-[16px]! leading-[1.35]! font-bold! text-fg-primary!">
        {isEditMode
          ? t('editFormHeading', { productName })
          : t('v2FormHeading', { productName })}
      </h3>

      {submitError && (
        <div
          role="alert"
          className="mb-[12px] flex items-center gap-[8px] rounded-[10px] border-[1px] border-solid border-status-bad-fg/35 bg-status-bad-bg px-[12px] py-[8px] text-[13px] font-medium text-status-bad-fg"
        >
          <BsExclamationTriangle aria-hidden="true" className="shrink-0" />
          <span>{submitError}</span>
        </div>
      )}

      <div className="mb-[12px] grid grid-cols-1 gap-[12px] md:grid-cols-2">
        {!isEditMode && (
          <div>
            <label
              className="mb-[4px] block text-[13px] font-semibold text-fg-primary"
              htmlFor={`${fieldId}-author`}
            >
              {t('authorNameLabel')}
            </label>
            <Input
              id={`${fieldId}-author`}
              type="text"
              value={authorName}
              onChange={(e) => setAuthorName(e.target.value)}
              placeholder={t('authorNamePlaceholder')}
              className="h-9 text-[13px]"
              maxLength={80}
            />
          </div>
        )}
        <div className={isEditMode ? 'md:col-span-2' : undefined}>
          <label
            className="mb-[4px] block text-[13px] font-semibold text-fg-primary"
            htmlFor={`${fieldId}-variation`}
          >
            {t('variationLabel')}
          </label>
          <Input
            id={`${fieldId}-variation`}
            type="text"
            value={variation}
            onChange={(e) => setVariation(e.target.value)}
            placeholder={t('variationPlaceholder')}
            className="h-9 text-[13px]"
            maxLength={100}
          />
        </div>
      </div>

      <Card className="mb-[12px] p-[16px]">
        <div className="mb-[8px] flex items-center justify-between gap-[8px]">
          <span className="text-[13px] font-semibold text-fg-primary">
            {t('v2CriteriaLabel')}
          </span>
          <span
            className="text-[13px] text-fg-primary"
            data-testid="review-v2-overall"
          >
            {t('v2Overall')}{' '}
            <strong>
              {overall == null ? '-' : formatDecimal(overall, locale, 1)} ★
            </strong>
          </span>
        </div>
        {editSplit && editSplit.dropped.length > 0 && (
          <div
            className="mb-[8px] rounded-[10px] border-[1px] border-solid border-status-warn-fg/35 bg-status-warn-bg px-[12px] py-[10px] text-[13px] text-status-warn-fg"
            role="note"
            data-testid="review-v2-dropped-criteria"
          >
            <p className="mb-[4px]! text-[13px]! text-status-warn-fg!">
              {t('v2EditDroppedNotice')}
            </p>
            <ul className="mb-[0px]! list-disc! pl-[18px]!">
              {editSplit.dropped.map((d) => (
                <li key={d.key} data-testid={`review-v2-dropped-${d.key}`}>
                  <strong>
                    {d.label
                      ? getRatingCriterionLabel({ label: d.label }, locale)
                      : d.key}
                  </strong>
                  {d.star != null && `: ${formatDecimal(d.star, locale, 1)} ★`}
                  {[...d.pros, ...d.cons].length > 0 &&
                    ` (${[...d.pros, ...d.cons].join('; ')})`}
                </li>
              ))}
            </ul>
          </div>
        )}
        {criteria.map((c) => {
          const value = draft.ratings[c.key] ?? null;
          // Skipped on purpose: null; not rated yet: no key at all.
          const skipped =
            Object.prototype.hasOwnProperty.call(draft.ratings, c.key) &&
            value == null;
          const label = labelOf(c);
          const error = errorFor(`criterion.${c.key}`);
          const errorId = `${fieldId}-${c.key}-err`;
          const pointsOpen = openPoints === c.key && value != null;
          const points = draft.points[c.key] ?? { pros: [], cons: [] };
          return (
            <div
              key={c.key}
              className="border-b-[1px] border-solid border-border-subtle py-[8px]"
            >
              <div className="flex flex-wrap items-center gap-[8px]">
                <span className="min-w-[9rem] text-[13px] text-fg-primary">
                  {label}
                  {c.required && (
                    <span className="text-ink-danger" aria-hidden="true">
                      {' '}
                      *
                    </span>
                  )}
                </span>
                <HalfStarPicker
                  value={value}
                  label={label}
                  invalid={Boolean(error)}
                  required={c.required}
                  describedBy={error ? errorId : undefined}
                  onChange={(star) => setRating(c.key, star)}
                />
                <span className="rate-tabular min-w-[2rem] text-[13px] font-bold text-fg-primary">
                  {value == null ? '' : formatDecimal(value, locale, 1)}
                </span>
                {!c.required && (
                  <Button
                    type="button"
                    variant={skipped ? 'secondary' : 'outline'}
                    size="sm"
                    aria-pressed={skipped}
                    onClick={() => setRating(c.key, null)}
                  >
                    {t('v2Skip')}
                  </Button>
                )}
                {value != null && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-expanded={pointsOpen}
                    onClick={() => setOpenPoints(pointsOpen ? null : c.key)}
                  >
                    {t('v2CriterionPoints')}
                  </Button>
                )}
              </div>
              {error && (
                <div id={errorId} className="text-[13px] text-ink-danger">
                  {error}
                </div>
              )}
              {pointsOpen && (
                <div className="mt-[4px] grid grid-cols-1 gap-[8px] md:grid-cols-2">
                  <div>
                    <LineList
                      label={`${t('v2Pros')}: ${label}`}
                      field={`points.${c.key}.pros`}
                      lines={points.pros}
                      max={REVIEW_CRITERION_POINTS_MAX}
                      errorFor={errorFor}
                      onChange={(lines) => setPoints(c.key, 'pros', lines)}
                    />
                  </div>
                  <div>
                    <LineList
                      label={`${t('v2Cons')}: ${label}`}
                      field={`points.${c.key}.cons`}
                      lines={points.cons}
                      max={REVIEW_CRITERION_POINTS_MAX}
                      errorFor={errorFor}
                      onChange={(lines) => setPoints(c.key, 'cons', lines)}
                    />
                  </div>
                </div>
              )}
            </div>
          );
        })}
        {skippedError && (
          <div
            id={`${fieldId}-skipped-err`}
            className="mt-[4px] text-[13px] text-ink-danger"
          >
            {skippedError}
          </div>
        )}
      </Card>

      <div className="mb-[12px]">
        <label
          className="mb-[4px] block text-[13px] font-semibold text-fg-primary"
          htmlFor={`${fieldId}-verdict`}
        >
          {t('v2Verdict')}
        </label>
        <textarea
          id={`${fieldId}-verdict`}
          rows={2}
          value={draft.verdict}
          maxLength={REVIEW_VERDICT_MAX + 50}
          placeholder={t('v2VerdictHint')}
          aria-invalid={verdictError ? true : undefined}
          aria-describedby={verdictError ? `${fieldId}-verdict-err` : undefined}
          onChange={(e) =>
            update((prev) => ({ ...prev, verdict: e.target.value }))
          }
          className={`${textareaBaseCls} ${verdictError ? 'border-status-bad-fg' : 'border-[var(--rate-input-border)]'}`}
        />
        <div className="flex justify-between text-[13px]">
          <span id={`${fieldId}-verdict-err`} className="text-ink-danger">
            {verdictError}
          </span>
          <span className="text-fg-secondary">
            {verdictLength}/{REVIEW_VERDICT_MAX}
          </span>
        </div>
      </div>

      <div className="mb-[8px] grid grid-cols-1 gap-[12px] md:grid-cols-2">
        <div>
          <LineList
            label={t('v2Pros')}
            field="pros"
            lines={draft.pros}
            max={REVIEW_POINTS_MAX}
            errorFor={errorFor}
            onChange={(lines) => update((prev) => ({ ...prev, pros: lines }))}
          />
        </div>
        <div>
          <LineList
            label={t('v2Cons')}
            hint={t('v2ConsHint')}
            field="cons"
            lines={draft.cons}
            max={REVIEW_POINTS_MAX}
            errorFor={errorFor}
            onChange={(lines) => update((prev) => ({ ...prev, cons: lines }))}
          />
        </div>
      </div>

      <div className="mb-[12px]">
        <label
          className="mb-[4px] block text-[13px] font-semibold text-fg-primary"
          htmlFor={`${fieldId}-comment`}
        >
          {t('v2Comment')}
        </label>
        <textarea
          id={`${fieldId}-comment`}
          rows={3}
          value={draft.comment}
          maxLength={3000}
          aria-invalid={commentError ? true : undefined}
          aria-describedby={commentError ? `${fieldId}-comment-err` : undefined}
          onChange={(e) =>
            update((prev) => ({ ...prev, comment: e.target.value }))
          }
          className={`${textareaBaseCls} ${commentError ? 'border-status-bad-fg' : 'border-[var(--rate-input-border)]'}`}
        />
        {commentError && (
          <div
            id={`${fieldId}-comment-err`}
            className="text-[13px] text-ink-danger"
          >
            {commentError}
          </div>
        )}
      </div>

      <div className="flex justify-end gap-[8px]">
        {isEditMode && onCancel && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onCancel}
            disabled={submitting}
            data-testid="review-edit-cancel-btn"
          >
            {t('cancelEditBtn')}
          </Button>
        )}
        <Button
          type="submit"
          variant="primary"
          size="sm"
          disabled={submitting}
          data-testid={
            isEditMode ? 'review-edit-submit-btn' : 'review-v2-submit-btn'
          }
        >
          {submitting
            ? t(isEditMode ? 'savingEditBtn' : 'v2Submitting')
            : t(isEditMode ? 'saveEditBtn' : 'v2Submit')}
        </Button>
      </div>
    </form>
  );
}
