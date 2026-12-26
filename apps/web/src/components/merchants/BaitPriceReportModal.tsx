'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import {
  BAIT_REPORT_REASONS,
  type BaitReportReason,
} from '@/lib/merchant-bait-signals';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  UNSAFE_OBJECT_KEYS,
  isPlainRecord,
  readSafeOwnProp,
} from '@/lib/client-guards';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JSON_SUFFIX_MIME_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+\+json$/;
const VALID_REPORT_STATUSES: ReadonlySet<string> = new Set([
  'active',
  'retracted',
  'dismissed',
]);
const VALID_REPORT_REASONS: ReadonlySet<string> = new Set(BAIT_REPORT_REASONS);

export const BAIT_REPORT_ELIGIBILITY_403_CODES: ReadonlySet<string> = new Set([
  'REPORTER_NOT_ELIGIBLE',
  'ACCOUNT_ANONYMOUS',
  'ACCOUNT_UNCONFIRMED',
  'ACCOUNT_TOO_NEW',
  'ACCOUNT_INELIGIBLE',
]);

export type BaitReportStatus = 'active' | 'retracted' | 'dismissed';
export type BaitReportAction = 'report' | 'retract';

export type BaitReportFeedbackKey =
  | 'baitReportSubmittedSuccess'
  | 'baitReportRetractedSuccess'
  | 'baitReportAuthRequired'
  | 'baitReportEligibilityError'
  | 'baitReportDismissedError'
  | 'baitReportRateLimitError'
  | 'baitReportGenericError';

export interface BaitReportResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly headers?: { get?: (name: string) => string | null } | null;
  readonly body?: { cancel?: () => unknown } | null;
  json: () => Promise<unknown>;
}

export interface BaitPriceReportDialogProps {
  merchantId: string;
  merchantName: string;
  productId?: string | null;
  productTitle?: string | null;
  listedPriceVnd?: number | null;
  onClose: () => void;
  /** Optional pre-loaded `baitReport` message map so lazy loaders avoid mounting a nested NextIntlClientProvider. */
  messages?: Readonly<Record<string, string>>;
}

export interface BaitPriceReportModalProps {
  merchantId: string;
  merchantName: string;
  productId?: string | null;
  productTitle?: string | null;
  listedPriceVnd?: number | null;
  triggerVariant?: 'button' | 'compact';
  initialOpen?: boolean;
}

export interface ExistingReportState {
  readonly status: BaitReportStatus;
  readonly reason: BaitReportReason;
  readonly quoted_price_vnd: number | null;
}

export type ExistingBaitReportParseResult =
  | { readonly ok: true; readonly report: ExistingReportState | null }
  | { readonly ok: false };

export type BaitReportSubmitOutcome =
  | {
      readonly kind: 'success';
      readonly messageKey:
        'baitReportSubmittedSuccess' | 'baitReportRetractedSuccess';
      readonly report: ExistingReportState | null;
    }
  | {
      readonly kind: 'auth';
      readonly messageKey: 'baitReportAuthRequired';
    }
  | {
      readonly kind: 'error';
      readonly messageKey:
        | 'baitReportDismissedError'
        | 'baitReportEligibilityError'
        | 'baitReportRateLimitError'
        | 'baitReportGenericError';
    };

function hasOwnPropSafe(source: Record<string, unknown>, key: string): boolean {
  if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) return false;
  try {
    return Object.hasOwn(source, key);
  } catch {
    return false;
  }
}

function isJsonContentType(res: BaitReportResponseLike): boolean {
  let raw: string | null | undefined;
  try {
    raw = res.headers?.get?.('content-type');
  } catch {
    return false;
  }
  if (typeof raw !== 'string') return false;
  const mime = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return mime === 'application/json' || JSON_SUFFIX_MIME_RE.test(mime);
}

function parseExistingReportRecord(raw: unknown): ExistingReportState | null {
  if (!isPlainRecord(raw)) return null;
  const status = readSafeOwnProp(raw, 'status');
  const reason = readSafeOwnProp(raw, 'reason');
  if (
    typeof status !== 'string' ||
    !VALID_REPORT_STATUSES.has(status) ||
    typeof reason !== 'string' ||
    !VALID_REPORT_REASONS.has(reason)
  ) {
    return null;
  }
  const rawQuoted = readSafeOwnProp(raw, 'quoted_price_vnd');
  const quoted =
    typeof rawQuoted === 'number' && Number.isFinite(rawQuoted) && rawQuoted > 0
      ? rawQuoted
      : null;
  return {
    status: status as BaitReportStatus,
    reason: reason as BaitReportReason,
    quoted_price_vnd: quoted,
  };
}

/**
 * Strictly validates a parsed JSON payload from
 * `GET /api/v1/rate/merchants/[id]/bait-report`.
 */
export function parseExistingBaitReportPayload(
  raw: unknown
): ExistingBaitReportParseResult {
  if (!isPlainRecord(raw)) return { ok: false };
  if (readSafeOwnProp(raw, 'ok') !== true) return { ok: false };
  const data = readSafeOwnProp(raw, 'data');
  if (!isPlainRecord(data)) return { ok: false };
  if (!hasOwnPropSafe(data, 'report')) return { ok: false };
  const rawReport = readSafeOwnProp(data, 'report');
  if (rawReport === null) {
    return { ok: true, report: null };
  }
  const parsedReport = parseExistingReportRecord(rawReport);
  if (!parsedReport) return { ok: false };
  return { ok: true, report: parsedReport };
}

/**
 * Validates a `GET /api/v1/rate/merchants/[id]/bait-report` fetch response,
 * rejecting non-ok, HTTP 204/205, non-JSON, and malformed envelopes while
 * canceling unread response bodies.
 */
export async function parseExistingBaitReportResponse(
  res: BaitReportResponseLike
): Promise<ExistingBaitReportParseResult> {
  if (
    !res.ok ||
    res.status === 204 ||
    res.status === 205 ||
    !isJsonContentType(res)
  ) {
    cancelUnreadResponseBody(res);
    return { ok: false };
  }
  let raw: unknown;
  try {
    raw = await res.json();
  } catch {
    cancelUnreadResponseBody(res);
    return { ok: false };
  }
  return parseExistingBaitReportPayload(raw);
}

/**
 * Pure mapper for `POST /api/v1/rate/merchants/[id]/bait-report` outcomes.
 * Allowlists 403 error codes and fails closed on 204/205 or malformed 2xx
 * envelopes without mutating state.
 */
export function mapBaitReportSubmitOutcome(
  status: number,
  ok: boolean,
  action: BaitReportAction,
  payload: unknown
): BaitReportSubmitOutcome {
  if (status === 401) {
    return { kind: 'auth', messageKey: 'baitReportAuthRequired' };
  }
  if (status === 403) {
    const rawCode = readSafeOwnProp(payload, 'code');
    const code = typeof rawCode === 'string' ? rawCode.trim() : '';
    if (code === 'REPORT_DISMISSED') {
      return { kind: 'error', messageKey: 'baitReportDismissedError' };
    }
    if (BAIT_REPORT_ELIGIBILITY_403_CODES.has(code)) {
      return { kind: 'error', messageKey: 'baitReportEligibilityError' };
    }
    return { kind: 'error', messageKey: 'baitReportGenericError' };
  }
  if (status === 429) {
    return { kind: 'error', messageKey: 'baitReportRateLimitError' };
  }
  if (!ok || status === 204 || status === 205) {
    return { kind: 'error', messageKey: 'baitReportGenericError' };
  }

  if (!isPlainRecord(payload) || readSafeOwnProp(payload, 'ok') !== true) {
    return { kind: 'error', messageKey: 'baitReportGenericError' };
  }

  const data = readSafeOwnProp(payload, 'data');
  if (!isPlainRecord(data)) {
    return { kind: 'error', messageKey: 'baitReportGenericError' };
  }

  const hasStatus = hasOwnPropSafe(data, 'status');
  const rawStatus = hasStatus ? readSafeOwnProp(data, 'status') : undefined;
  const hasReport = hasOwnPropSafe(data, 'report');
  const rawReport = hasReport ? readSafeOwnProp(data, 'report') : undefined;

  if (action === 'retract') {
    if (rawStatus !== 'retracted') {
      return { kind: 'error', messageKey: 'baitReportGenericError' };
    }
    if (rawReport === undefined || rawReport === null) {
      return {
        kind: 'success',
        messageKey: 'baitReportRetractedSuccess',
        report: null,
      };
    }
    const parsedReport = parseExistingReportRecord(rawReport);
    if (!parsedReport || parsedReport.status !== 'retracted') {
      return { kind: 'error', messageKey: 'baitReportGenericError' };
    }
    return {
      kind: 'success',
      messageKey: 'baitReportRetractedSuccess',
      report: parsedReport,
    };
  }

  if (rawStatus !== undefined && rawStatus !== 'active') {
    return { kind: 'error', messageKey: 'baitReportGenericError' };
  }

  if (rawReport !== undefined && rawReport !== null) {
    const parsedReport = parseExistingReportRecord(rawReport);
    if (!parsedReport || parsedReport.status !== 'active') {
      return { kind: 'error', messageKey: 'baitReportGenericError' };
    }
    return {
      kind: 'success',
      messageKey: 'baitReportSubmittedSuccess',
      report: parsedReport,
    };
  }

  if (rawStatus === 'active') {
    return {
      kind: 'success',
      messageKey: 'baitReportSubmittedSuccess',
      report: null,
    };
  }

  return { kind: 'error', messageKey: 'baitReportGenericError' };
}

/**
 * Resolves a `POST /api/v1/rate/merchants/[id]/bait-report` response while
 * canceling unread bodies for 401, 429, 204/205, non-403 errors, non-JSON,
 * and malformed JSON responses.
 */
export async function resolveBaitReportSubmitResponse(
  res: BaitReportResponseLike,
  action: BaitReportAction
): Promise<BaitReportSubmitOutcome> {
  if (res.status === 401) {
    cancelUnreadResponseBody(res);
    return { kind: 'auth', messageKey: 'baitReportAuthRequired' };
  }
  if (res.status === 429) {
    cancelUnreadResponseBody(res);
    return { kind: 'error', messageKey: 'baitReportRateLimitError' };
  }
  if (res.status === 204 || res.status === 205) {
    cancelUnreadResponseBody(res);
    return { kind: 'error', messageKey: 'baitReportGenericError' };
  }
  if (!res.ok && res.status !== 403) {
    cancelUnreadResponseBody(res);
    return { kind: 'error', messageKey: 'baitReportGenericError' };
  }
  if (!isJsonContentType(res)) {
    cancelUnreadResponseBody(res);
    return mapBaitReportSubmitOutcome(res.status, res.ok, action, null);
  }
  let raw: unknown = null;
  try {
    raw = await res.json();
  } catch {
    cancelUnreadResponseBody(res);
    raw = null;
  }
  return mapBaitReportSubmitOutcome(res.status, res.ok, action, raw);
}

/**
 * Executes the initial `GET /api/v1/rate/merchants/[id]/bait-report` pre-fetch
 * with `cache: 'no-store'`, `credentials: 'include'`, `redirect: 'error'`,
 * `AbortSignal`, and stale/aborted unread body cleanup.
 */
export async function executeBaitReportPrefetch(options: {
  readonly merchantId: string;
  readonly productId?: string | null;
  readonly signal?: AbortSignal;
  readonly isStale?: () => boolean;
  readonly fetchImpl?: typeof fetch;
}): Promise<ExistingBaitReportParseResult | null> {
  const fetchFn = options.fetchImpl ?? fetch;
  const isStale = () =>
    Boolean(options.isStale?.()) || Boolean(options.signal?.aborted);

  if (isStale()) return null;

  const query = options.productId
    ? `?productId=${encodeURIComponent(options.productId)}`
    : '';
  try {
    const res = await fetchFn(
      `/api/v1/rate/merchants/${encodeURIComponent(options.merchantId)}/bait-report${query}`,
      {
        method: 'GET',
        cache: 'no-store',
        credentials: 'include',
        redirect: 'error',
        signal: options.signal,
      }
    );
    if (isStale()) {
      cancelUnreadResponseBody(res);
      return null;
    }
    const parsed = await parseExistingBaitReportResponse(res);
    if (isStale()) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Executes `POST /api/v1/rate/merchants/[id]/bait-report` with
 * `cache: 'no-store'`, `credentials: 'include'`, `redirect: 'error'`,
 * `AbortSignal`, and stale/aborted unread body cleanup.
 */
export async function executeBaitReportSubmit(options: {
  readonly merchantId: string;
  readonly action: BaitReportAction;
  readonly body: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
  readonly isStale?: () => boolean;
  readonly fetchImpl?: typeof fetch;
}): Promise<BaitReportSubmitOutcome | null> {
  const fetchFn = options.fetchImpl ?? fetch;
  const isStale = () =>
    Boolean(options.isStale?.()) || Boolean(options.signal?.aborted);

  if (isStale()) return null;

  try {
    const res = await fetchFn(
      `/api/v1/rate/merchants/${encodeURIComponent(options.merchantId)}/bait-report`,
      {
        method: 'POST',
        cache: 'no-store',
        credentials: 'include',
        redirect: 'error',
        signal: options.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(options.body),
      }
    );
    if (isStale()) {
      cancelUnreadResponseBody(res);
      return null;
    }
    const outcome = await resolveBaitReportSubmitResponse(res, options.action);
    if (isStale()) return null;
    return outcome;
  } catch {
    if (isStale()) return null;
    return { kind: 'error', messageKey: 'baitReportGenericError' };
  }
}

function BaitPriceReportDialogCore({
  merchantId,
  merchantName,
  productId = null,
  productTitle = null,
  listedPriceVnd = null,
  onClose,
  t,
}: Omit<BaitPriceReportDialogProps, 'messages'> & {
  readonly t: (key: string) => string;
}) {
  const dialogId = useId();
  const [reason, setReason] = useState<BaitReportReason>(
    'messaged_out_of_stock'
  );
  const [quotedPriceInput, setQuotedPriceInput] = useState('');
  const [note, setNote] = useState('');
  const [existing, setExisting] = useState<ExistingReportState | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error' | 'auth';
    message: string;
  } | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);
  const prefetchAbortRef = useRef<AbortController | null>(null);
  const submitAbortRef = useRef<AbortController | null>(null);
  const submittingRef = useRef(false);
  const targetSeqRef = useRef(0);
  const requestSeqRef = useRef(0);
  const prevTargetKeyRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      prefetchAbortRef.current?.abort();
      prefetchAbortRef.current = null;
      submitAbortRef.current?.abort();
      submitAbortRef.current = null;
      submittingRef.current = false;
    };
  }, []);

  useEffect(() => {
    closeButtonRef.current?.focus();

    const targetKey = `${merchantId}\0${productId ?? ''}`;
    const targetChanged =
      prevTargetKeyRef.current !== null &&
      prevTargetKeyRef.current !== targetKey;
    prevTargetKeyRef.current = targetKey;

    targetSeqRef.current += 1;
    requestSeqRef.current += 1;
    const targetSeq = targetSeqRef.current;
    const requestSeq = requestSeqRef.current;

    prefetchAbortRef.current?.abort();
    const controller = new AbortController();
    prefetchAbortRef.current = controller;

    if (targetChanged) {
      submitAbortRef.current?.abort();
      submitAbortRef.current = null;
      submittingRef.current = false;
      setExisting(null);
      setFeedback(null);
      setSubmitting(false);
      setReason('messaged_out_of_stock');
      setQuotedPriceInput('');
      setNote('');
    }

    const isStale = () =>
      !mountedRef.current ||
      controller.signal.aborted ||
      targetSeqRef.current !== targetSeq ||
      requestSeqRef.current !== requestSeq;

    void executeBaitReportPrefetch({
      merchantId,
      productId,
      signal: controller.signal,
      isStale,
    }).then((result) => {
      if (!result || !result.ok || isStale()) return;
      if (!result.report) {
        setExisting(null);
        return;
      }
      setExisting(result.report);
      setReason(result.report.reason);
      if (result.report.quoted_price_vnd !== null) {
        setQuotedPriceInput(String(result.report.quoted_price_vnd));
      }
    });

    return () => {
      controller.abort();
      if (prefetchAbortRef.current === controller) {
        prefetchAbortRef.current = null;
      }
    };
  }, [merchantId, productId]);

  const handleSubmit = useCallback(
    async (action: BaitReportAction) => {
      if (submittingRef.current || !mountedRef.current) return;
      submittingRef.current = true;
      setSubmitting(true);
      setFeedback(null);

      prefetchAbortRef.current?.abort();
      prefetchAbortRef.current = null;

      submitAbortRef.current?.abort();
      const controller = new AbortController();
      submitAbortRef.current = controller;

      requestSeqRef.current += 1;
      const submitTargetSeq = targetSeqRef.current;
      const submitRequestSeq = requestSeqRef.current;

      const isStale = () =>
        !mountedRef.current ||
        controller.signal.aborted ||
        targetSeqRef.current !== submitTargetSeq ||
        requestSeqRef.current !== submitRequestSeq;

      try {
        const digitsOnly = quotedPriceInput.replace(/[^\d]/g, '');
        const parsedQuoted =
          action === 'report' &&
          reason === 'quoted_higher_price' &&
          digitsOnly.length > 0
            ? Number.parseInt(digitsOnly, 10)
            : null;
        const normalizedQuoted =
          parsedQuoted !== null &&
          Number.isFinite(parsedQuoted) &&
          parsedQuoted > 0
            ? parsedQuoted
            : null;

        const body: Record<string, unknown> = {
          action,
          productId,
        };
        if (action === 'report') {
          body.reason = reason;
          if (
            typeof listedPriceVnd === 'number' &&
            Number.isFinite(listedPriceVnd) &&
            listedPriceVnd > 0
          ) {
            body.listedPriceVnd = Math.round(listedPriceVnd);
          }
          if (normalizedQuoted !== null) {
            body.quotedPriceVnd = normalizedQuoted;
          }
          const trimmedNote = note.trim();
          if (trimmedNote.length > 0) {
            body.note = trimmedNote;
          }
        }

        const outcome = await executeBaitReportSubmit({
          merchantId,
          action,
          body,
          signal: controller.signal,
          isStale,
        });

        if (!outcome || isStale()) return;

        if (outcome.kind === 'success') {
          if (action === 'retract') {
            setExisting((prev) =>
              outcome.report
                ? outcome.report
                : prev
                  ? { ...prev, status: 'retracted' }
                  : null
            );
          } else {
            setExisting(
              outcome.report ?? {
                status: 'active',
                reason,
                quoted_price_vnd: normalizedQuoted,
              }
            );
          }
        }

        setFeedback({
          kind: outcome.kind,
          message: t(outcome.messageKey),
        });
      } finally {
        if (submitAbortRef.current === controller) {
          submitAbortRef.current = null;
          submittingRef.current = false;
          if (mountedRef.current) {
            setSubmitting(false);
          }
        }
      }
    },
    [merchantId, productId, listedPriceVnd, reason, quotedPriceInput, note, t]
  );

  const reasonLabel = (r: BaitReportReason): string => {
    if (r === 'messaged_out_of_stock') return t('baitReportReasonOos');
    if (r === 'quoted_higher_price') return t('baitReportReasonHigherPrice');
    return t('baitReportReasonSwitchModel');
  };

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      data-testid="bait-report-modal"
      className="w-[min(460px,calc(100vw-2rem))]"
    >
      <DialogHeader className="flex-row items-start justify-between gap-[12px]">
        <div>
          <DialogTitle className="text-[16px]">
            {t('baitReportModalTitle')}
          </DialogTitle>
          <DialogDescription className="mt-[4px] text-[13px]">
            {merchantName}
            {productTitle ? ` - ${productTitle}` : ''}
          </DialogDescription>
        </div>
        <DialogClose
          ref={closeButtonRef}
          aria-label={t('baitReportClose')}
          className="h-auto w-auto rounded-[6px] border-[1px] border-solid border-border-default px-[8px] py-[4px] text-[12px]"
        >
          ✕
        </DialogClose>
      </DialogHeader>

      <div className="min-h-0 flex-1 overflow-y-auto px-[20px] py-[16px]">
        {existing?.status === 'active' && (
          <div className="mb-[12px] rounded-[8px] border-[1px] border-solid border-status-warn-fg/35 bg-status-warn-bg px-[10px] py-[8px] text-[12px] text-fg-primary">
            {t('baitReportAlreadyActive')}
          </div>
        )}

        {existing?.status === 'dismissed' && (
          <div className="mb-[12px] rounded-[8px] border-[1px] border-solid border-status-danger-fg/40 bg-status-danger-bg px-[10px] py-[8px] text-[12px] text-fg-primary">
            {t('baitReportDismissedError')}
          </div>
        )}

        <fieldset className="mb-[12px] border-0 p-0">
          <legend className="mb-[8px] text-[13px] font-semibold text-fg-primary">
            {t('baitReportSelectReason')}
          </legend>
          <div className="flex flex-col gap-[8px]">
            {BAIT_REPORT_REASONS.map((item) => (
              <label
                key={item}
                className="flex cursor-pointer items-start gap-[8px] rounded-[8px] border-[1px] border-solid border-border-default bg-bg-elevated px-[10px] py-[8px] text-[13px] text-fg-primary"
              >
                <input
                  type="radio"
                  name={`${dialogId}-reason`}
                  value={item}
                  checked={reason === item}
                  onChange={() => setReason(item)}
                  className="mt-[3px]"
                />
                <span>{reasonLabel(item)}</span>
              </label>
            ))}
          </div>
        </fieldset>

        {reason === 'quoted_higher_price' && (
          <div className="mb-[12px]">
            <label
              htmlFor={`${dialogId}-quoted`}
              className="mb-[4px] block text-[12px] font-medium text-fg-secondary"
            >
              {t('baitReportQuotedPriceLabel')}
            </label>
            <input
              id={`${dialogId}-quoted`}
              type="text"
              inputMode="numeric"
              placeholder={t('baitReportQuotedPricePlaceholder')}
              value={quotedPriceInput}
              onChange={(e) => setQuotedPriceInput(e.target.value)}
              className="w-full rounded-[8px] border-[1px] border-solid border-border-default bg-bg-base px-[10px] py-[8px] text-[13px] text-fg-primary"
            />
          </div>
        )}

        <div className="mb-[12px]">
          <label
            htmlFor={`${dialogId}-note`}
            className="mb-[4px] block text-[12px] font-medium text-fg-secondary"
          >
            {t('baitReportNoteLabel')}
          </label>
          <textarea
            id={`${dialogId}-note`}
            rows={2}
            maxLength={280}
            placeholder={t('baitReportNotePlaceholder')}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className="w-full rounded-[8px] border-[1px] border-solid border-border-default bg-bg-base px-[10px] py-[8px] text-[13px] text-fg-primary"
          />
        </div>

        <p className="m-[0px]! text-[11px]! leading-[1.45]! text-fg-muted!">
          {t('baitReportAntiAbuseHint')}
        </p>

        {feedback && (
          <div
            role="status"
            data-testid="bait-report-feedback"
            className={
              feedback.kind === 'success'
                ? 'mt-[12px] rounded-[8px] border-[1px] border-solid border-status-ok-fg/40 bg-status-ok-bg px-[10px] py-[8px] text-[12px] text-fg-primary'
                : 'mt-[12px] rounded-[8px] border-[1px] border-solid border-status-danger-fg/40 bg-status-danger-bg px-[10px] py-[8px] text-[12px] text-fg-primary'
            }
          >
            <span>{feedback.message}</span>
            {feedback.kind === 'auth' && (
              <div className="mt-[6px]">
                <IntentLink
                  href={`/login?callbackUrl=${encodeURIComponent(
                    typeof window !== 'undefined'
                      ? `${window.location.pathname}${window.location.search}`
                      : `/merchants/${merchantId}`
                  )}`}
                  className="font-semibold text-accent-primary underline"
                >
                  {t('baitReportSignInCta')}
                </IntentLink>
              </div>
            )}
          </div>
        )}
      </div>

      <DialogFooter>
        {existing?.status === 'active' && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={submitting}
            onClick={() => void handleSubmit('retract')}
          >
            {t('baitReportRetractButton')}
          </Button>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={submitting}
          onClick={onClose}
        >
          {t('baitReportClose')}
        </Button>
        <Button
          type="button"
          variant="primary"
          size="sm"
          disabled={submitting || existing?.status === 'dismissed'}
          data-testid="bait-report-submit-btn"
          onClick={() => void handleSubmit('report')}
        >
          {submitting ? t('baitReportSubmitting') : t('baitReportSubmit')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

function BaitPriceReportDialogWithIntl(
  props: Omit<BaitPriceReportDialogProps, 'messages'>
) {
  const t = useTranslations('baitReport');
  const translate = useCallback((key: string) => t(key), [t]);
  return <BaitPriceReportDialogCore {...props} t={translate} />;
}

export function BaitPriceReportDialog({
  messages,
  ...rest
}: BaitPriceReportDialogProps) {
  const translateFromMap = useCallback(
    (key: string) =>
      messages && Object.hasOwn(messages, key) ? (messages[key] ?? key) : key,
    [messages]
  );
  if (messages) {
    return <BaitPriceReportDialogCore {...rest} t={translateFromMap} />;
  }
  return <BaitPriceReportDialogWithIntl {...rest} />;
}

export function BaitPriceReportModal({
  merchantId,
  merchantName,
  productId = null,
  productTitle = null,
  listedPriceVnd = null,
  triggerVariant = 'button',
  initialOpen = false,
}: BaitPriceReportModalProps) {
  const t = useTranslations('baitReport');
  const [open, setOpen] = useState(initialOpen);
  const triggerButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (initialOpen) setOpen(true);
  }, [initialOpen]);

  const handleClose = useCallback(() => {
    setOpen(false);
    queueMicrotask(() => {
      triggerButtonRef.current?.focus();
    });
  }, []);

  return (
    <>
      <button
        ref={triggerButtonRef}
        type="button"
        onClick={() => setOpen(true)}
        data-testid={
          triggerVariant === 'compact'
            ? 'offer-report-bait-btn'
            : 'merchant-report-bait-btn'
        }
        className={
          triggerVariant === 'compact'
            ? 'inline-flex cursor-pointer items-center gap-[4px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-default bg-transparent px-[8px] py-[4px] text-[11px] font-medium text-fg-secondary transition-colors hover:border-status-warn-fg/50 hover:text-status-warn-fg'
            : 'inline-flex cursor-pointer items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-status-warn-fg/40 bg-status-warn-bg px-[10px] py-[6px] text-[12px] font-semibold text-status-warn-fg transition-colors hover:border-status-warn-fg'
        }
      >
        {triggerVariant === 'compact'
          ? t('baitReportCompactButton')
          : t('baitReportButton')}
      </button>

      {open && (
        <BaitPriceReportDialog
          merchantId={merchantId}
          merchantName={merchantName}
          productId={productId}
          productTitle={productTitle}
          listedPriceVnd={listedPriceVnd}
          onClose={handleClose}
        />
      )}
    </>
  );
}

/**
 * Client wrapper for `/merchants/[id]` `#mer-reviews` that reads `?report_bait=1`
 * from `window.location.search` on mount (preserving static/ISR rendering).
 */
export function MerchantBaitReportTrigger({
  merchantId,
  merchantName,
}: {
  merchantId: string;
  merchantName: string;
}) {
  const [deepLink, setDeepLink] = useState<{
    open: boolean;
    productId: string | null;
    listedPriceVnd: number | null;
  }>({ open: false, productId: null, listedPriceVnd: null });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('report_bait') !== '1') return;
    const rawProduct = params.get('product')?.trim() || '';
    const productId = UUID_REGEX.test(rawProduct) ? rawProduct : null;
    const rawPrice = params.get('price')?.trim() || '';
    const parsedPrice = /^\d{1,11}$/.test(rawPrice)
      ? Number.parseInt(rawPrice, 10)
      : null;
    setDeepLink({
      open: true,
      productId,
      listedPriceVnd:
        parsedPrice && parsedPrice > 0 && parsedPrice <= 10_000_000_000
          ? parsedPrice
          : null,
    });
  }, []);

  return (
    <BaitPriceReportModal
      merchantId={merchantId}
      merchantName={merchantName}
      productId={deepLink.productId}
      listedPriceVnd={deepLink.listedPriceVnd}
      triggerVariant="button"
      initialOpen={deepLink.open}
    />
  );
}
