'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Link } from '@/lib/navigation';
import {
  BAIT_REPORT_REASONS,
  type BaitReportReason,
} from '@/lib/merchant-bait-signals';
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

interface ExistingReportState {
  status: 'active' | 'retracted' | 'dismissed';
  reason: BaitReportReason;
  quoted_price_vnd: number | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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

  useEffect(() => {
    closeButtonRef.current?.focus();

    let cancelled = false;
    const query = productId
      ? `?productId=${encodeURIComponent(productId)}`
      : '';
    void fetch(
      `/api/v1/rate/merchants/${encodeURIComponent(merchantId)}/bait-report${query}`,
      { credentials: 'include', redirect: 'error' }
    )
      .then(async (res) => {
        if (!res.ok) return null;
        return (await res.json()) as unknown;
      })
      .then((payload) => {
        if (cancelled || !isPlainRecord(payload)) return;
        const data = isPlainRecord(payload.data) ? payload.data : null;
        const rep = data && isPlainRecord(data.report) ? data.report : null;
        if (!rep) {
          setExisting(null);
          return;
        }
        const status = rep.status;
        const repReason = rep.reason;
        if (
          (status === 'active' ||
            status === 'retracted' ||
            status === 'dismissed') &&
          typeof repReason === 'string' &&
          (BAIT_REPORT_REASONS as readonly string[]).includes(repReason)
        ) {
          const quoted =
            typeof rep.quoted_price_vnd === 'number' &&
            Number.isFinite(rep.quoted_price_vnd)
              ? rep.quoted_price_vnd
              : null;
          setExisting({
            status,
            reason: repReason as BaitReportReason,
            quoted_price_vnd: quoted,
          });
          setReason(repReason as BaitReportReason);
          if (quoted !== null) setQuotedPriceInput(String(quoted));
        }
      })
      .catch(() => {
        // Ignore silent pre-fetch failures (e.g. unauthenticated visitor).
      });

    return () => {
      cancelled = true;
    };
  }, [merchantId, productId]);

  const handleSubmit = useCallback(
    async (action: 'report' | 'retract') => {
      setSubmitting(true);
      setFeedback(null);
      try {
        const digitsOnly = quotedPriceInput.replace(/[^\d]/g, '');
        const parsedQuoted =
          action === 'report' &&
          reason === 'quoted_higher_price' &&
          digitsOnly.length > 0
            ? Number.parseInt(digitsOnly, 10)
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
          if (
            parsedQuoted &&
            Number.isFinite(parsedQuoted) &&
            parsedQuoted > 0
          ) {
            body.quotedPriceVnd = parsedQuoted;
          }
          const trimmedNote = note.trim();
          if (trimmedNote.length > 0) {
            body.note = trimmedNote;
          }
        }

        const res = await fetch(
          `/api/v1/rate/merchants/${encodeURIComponent(merchantId)}/bait-report`,
          {
            method: 'POST',
            credentials: 'include',
            redirect: 'error',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }
        );
        const payload = (await res.json().catch(() => null)) as unknown;
        const code =
          isPlainRecord(payload) && typeof payload.code === 'string'
            ? payload.code
            : '';

        if (res.status === 401) {
          setFeedback({
            kind: 'auth',
            message: t('baitReportAuthRequired'),
          });
          return;
        }
        if (res.status === 403) {
          setFeedback({
            kind: 'error',
            message:
              code === 'REPORT_DISMISSED'
                ? t('baitReportDismissedError')
                : t('baitReportEligibilityError'),
          });
          return;
        }
        if (res.status === 429) {
          setFeedback({
            kind: 'error',
            message: t('baitReportRateLimitError'),
          });
          return;
        }
        if (!res.ok) {
          setFeedback({
            kind: 'error',
            message: t('baitReportGenericError'),
          });
          return;
        }

        if (action === 'retract') {
          setExisting((prev) =>
            prev ? { ...prev, status: 'retracted' } : null
          );
          setFeedback({
            kind: 'success',
            message: t('baitReportRetractedSuccess'),
          });
        } else {
          setExisting({
            status: 'active',
            reason,
            quoted_price_vnd: parsedQuoted,
          });
          setFeedback({
            kind: 'success',
            message: t('baitReportSubmittedSuccess'),
          });
        }
      } catch {
        setFeedback({
          kind: 'error',
          message: t('baitReportGenericError'),
        });
      } finally {
        setSubmitting(false);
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
                <Link
                  href={`/login?callbackUrl=${encodeURIComponent(
                    typeof window !== 'undefined'
                      ? `${window.location.pathname}${window.location.search}`
                      : `/merchants/${merchantId}`
                  )}`}
                  className="font-semibold text-accent-primary underline"
                >
                  {t('baitReportSignInCta')}
                </Link>
              </div>
            )}
          </div>
        )}
      </div>

      <DialogFooter>
        {existing?.status === 'active' && (
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleSubmit('retract')}
            className="cursor-pointer rounded-[8px] border-[1px] border-solid border-border-default bg-transparent px-[12px] py-[8px] text-[12px] font-medium text-fg-secondary hover:text-fg-primary disabled:opacity-50"
          >
            {t('baitReportRetractButton')}
          </button>
        )}
        <button
          type="button"
          disabled={submitting}
          onClick={onClose}
          className="cursor-pointer rounded-[8px] border-[1px] border-solid border-border-default bg-transparent px-[12px] py-[8px] text-[12px] font-medium text-fg-secondary hover:text-fg-primary disabled:opacity-50"
        >
          {t('baitReportClose')}
        </button>
        <button
          type="button"
          disabled={submitting || existing?.status === 'dismissed'}
          data-testid="bait-report-submit-btn"
          onClick={() => void handleSubmit('report')}
          className="cursor-pointer rounded-[8px] border-0 bg-accent-primary px-[14px] py-[8px] text-[12px] font-semibold text-white hover:opacity-90 disabled:opacity-50"
        >
          {submitting ? t('baitReportSubmitting') : t('baitReportSubmit')}
        </button>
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
