'use client';

import React, { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import { Link } from '@/lib/navigation';
import { MAX_VALID_VND_PRICE } from '@/lib/rate-domain';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  BsCheckCircleFill,
  BsExclamationTriangleFill,
  BsSendFill,
  BsShieldCheck,
} from 'react-icons/bs';

// Body of POST /api/v1/rate/extension/ingest: { ok, data } on 200, { ok: false,
// error } otherwise.
interface IngestResponse {
  ok?: boolean;
  data?: { accepted?: boolean; jobState?: string; jobId?: string | null };
}

type SubmitOutcome =
  | 'accepted'
  | 'noConsent'
  | 'invalidUrl'
  | 'platformPending'
  | 'invalidPrice'
  | 'accessory'
  | 'rateLimited'
  | 'invalidInput'
  | 'failed';

interface SubmitResult {
  accepted: boolean;
  outcome: SubmitOutcome;
  jobId: string | null;
}

export function outcomeFromJobState(
  jobState: string | undefined
): SubmitOutcome {
  switch (jobState) {
    case 'skipped_no_consent':
      return 'noConsent';
    case 'rejected_invalid_url':
      return 'invalidUrl';
    // A valid link from a store whose checking worker is not running yet.
    case 'platform_worker_pending_phase_5_1':
      return 'platformPending';
    case 'rejected_invalid_price':
      return 'invalidPrice';
    case 'skipped_accessory':
      return 'accessory';
    default:
      return 'failed';
  }
}

export function sanitizeQuarantinePriceVnd(
  value: unknown,
  minVnd = 1000
): number | null {
  if (typeof value === 'string' && !value.trim()) return null;
  if (value === null || value === undefined || typeof value === 'boolean') {
    return null;
  }
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return null;
  const rounded = Math.round(num);
  const safeMin =
    Number.isFinite(minVnd) && minVnd >= 1 ? Math.round(minVnd) : 1;
  if (rounded < safeMin || rounded > MAX_VALID_VND_PRICE) return null;
  return rounded;
}

export function sanitizeQuarantineTextField(
  value: unknown,
  maxLength = 320
): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .slice(0, maxLength);
}

export interface QuarantineIngestPayload {
  url: string;
  title: string;
  price: number;
  originalPrice?: number;
  selectedVariant?: string;
  userConsentOptIn: boolean;
}

export interface QuarantineSubmitCallbacks {
  readonly isMounted?: () => boolean;
  readonly onResult: (result: SubmitResult) => void;
  readonly onClearSubmitting: () => void;
}

function isSubmitAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name?: unknown }).name === 'AbortError'
  );
}

/**
 * Submits a community quarantine payload with redirect error mode,
 * unmount-safe abort tracking, and unread stream cancellation.
 */
export async function submitCommunityQuarantine(
  payload: QuarantineIngestPayload,
  submitAbortRef: { current: AbortController | null },
  callbacks: QuarantineSubmitCallbacks
): Promise<void> {
  submitAbortRef.current?.abort();
  const controller = new AbortController();
  submitAbortRef.current = controller;

  const isCurrent = () =>
    (callbacks.isMounted ? callbacks.isMounted() : true) &&
    !controller.signal.aborted &&
    submitAbortRef.current === controller;

  try {
    const res = await fetch('/api/v1/rate/extension/ingest', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      redirect: 'error',
      signal: controller.signal,
      body: JSON.stringify(payload),
    });
    if (!isCurrent()) {
      cancelUnreadResponseBody(res);
      return;
    }
    if (!res.ok) {
      cancelUnreadResponseBody(res);
      callbacks.onResult({
        accepted: false,
        outcome:
          res.status === 429
            ? 'rateLimited'
            : res.status === 400
              ? 'invalidInput'
              : 'failed',
        jobId: null,
      });
      return;
    }
    const body = (await res.json().catch(() => null)) as IngestResponse | null;
    if (!isCurrent()) {
      return;
    }
    if (body?.ok && body.data) {
      // A dry run (no database configured) queues nothing, so it is not
      // reported as received.
      const accepted =
        body.data.accepted === true &&
        body.data.jobState !== 'quarantined_dry_run';
      callbacks.onResult({
        accepted,
        outcome: accepted
          ? 'accepted'
          : outcomeFromJobState(body.data.jobState),
        jobId: accepted ? (body.data.jobId ?? null) : null,
      });
    } else {
      callbacks.onResult({
        accepted: false,
        outcome: 'failed',
        jobId: null,
      });
    }
  } catch (err) {
    if (
      (callbacks.isMounted && !callbacks.isMounted()) ||
      controller.signal.aborted ||
      isSubmitAbortError(err) ||
      submitAbortRef.current !== controller
    ) {
      return;
    }
    callbacks.onResult({ accepted: false, outcome: 'failed', jobId: null });
  } finally {
    if (submitAbortRef.current === controller) {
      submitAbortRef.current = null;
      if (!callbacks.isMounted || callbacks.isMounted()) {
        callbacks.onClearSubmitting();
      }
    }
  }
}

export default function CommunityQuarantineSubmitForm() {
  const t = useTranslations('staticPages');
  const fieldId = useId();
  const [url, setUrl] = useState('');
  const [title, setTitle] = useState('');
  const [currentPrice, setCurrentPrice] = useState('');
  const [originalPrice, setOriginalPrice] = useState('');
  const [skuText, setSkuText] = useState('');
  const [consentGranted, setConsentGranted] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [result, setResult] = useState<SubmitResult | null>(null);
  const mountedRef = useRef(true);
  const submitAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submitAbortRef.current?.abort();
      submitAbortRef.current = null;
    };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setIsSubmitting(true);
    setResult(null);

    const safeUrl = sanitizeQuarantineTextField(url, 1024);
    const safeTitle = sanitizeQuarantineTextField(title, 320);
    const safePrice = sanitizeQuarantinePriceVnd(currentPrice, 50_000);
    const hasOriginalInput = originalPrice.trim().length > 0;
    const safeOriginalPrice = hasOriginalInput
      ? sanitizeQuarantinePriceVnd(originalPrice, 1000)
      : null;
    const safeSku = sanitizeQuarantineTextField(skuText, 160);

    if (!safeUrl || safeTitle.length < 3 || safePrice === null) {
      setResult({
        accepted: false,
        outcome: safePrice === null ? 'invalidPrice' : 'invalidInput',
        jobId: null,
      });
      setIsSubmitting(false);
      return;
    }

    if (hasOriginalInput && safeOriginalPrice === null) {
      setResult({
        accepted: false,
        outcome: 'invalidPrice',
        jobId: null,
      });
      setIsSubmitting(false);
      return;
    }

    await submitCommunityQuarantine(
      {
        url: safeUrl,
        title: safeTitle,
        price: safePrice,
        originalPrice: safeOriginalPrice ?? undefined,
        selectedVariant: safeSku || undefined,
        userConsentOptIn: consentGranted,
      },
      submitAbortRef,
      {
        isMounted: () => mountedRef.current,
        onResult: setResult,
        onClearSubmitting: () => setIsSubmitting(false),
      }
    );
  };

  return (
    <Card>
      <CardContent className="p-[20px] sm:p-[28px] md:p-[36px]">
        <div className="mb-[20px] flex flex-wrap items-center justify-between gap-[12px]">
          <div>
            <Badge variant="brand" className="mb-[8px]">
              {t('quarantineBadge')}
            </Badge>
            <h2 className="mb-[4px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary! sm:text-[22px]!">
              {t('quarantineTitle')}
            </h2>
            <p className="mb-[0px]! text-[13px] leading-[1.5]! text-fg-secondary!">
              {t('quarantineSubtitle')}
            </p>
          </div>
          <Button variant="outline-primary" size="sm" wrap asChild>
            <Link
              href={`/inspect?q=${encodeURIComponent(sanitizeQuarantineTextField(url, 1024))}`}
            >
              {t('quarantineOpenInspectBtn')}
            </Link>
          </Button>
        </div>

        <form
          onSubmit={handleSubmit}
          className="grid grid-cols-1 gap-[14px] sm:grid-cols-2 md:grid-cols-12"
        >
          <div className="sm:col-span-2 md:col-span-7">
            <label
              className="mb-[6px] block text-[13px] font-bold text-fg-secondary"
              htmlFor={`${fieldId}-url`}
            >
              {t('quarantineUrlLabel')}
            </label>
            <Input
              id={`${fieldId}-url`}
              type="url"
              required
              maxLength={1024}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={t('quarantineUrlPlaceholder')}
            />
          </div>

          <div className="sm:col-span-2 md:col-span-5">
            <label
              className="mb-[6px] block text-[13px] font-bold text-fg-secondary"
              htmlFor={`${fieldId}-title`}
            >
              {t('quarantineTitleLabel')}
            </label>
            <Input
              id={`${fieldId}-title`}
              type="text"
              required
              minLength={3}
              maxLength={320}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t('quarantineTitlePlaceholder')}
            />
          </div>

          <div className="md:col-span-4">
            <label
              className="mb-[6px] block text-[13px] font-bold text-fg-secondary"
              htmlFor={`${fieldId}-current-price`}
            >
              {t('quarantineCurrentPriceLabel')}
            </label>
            <Input
              id={`${fieldId}-current-price`}
              type="number"
              required
              min={50000}
              inputMode="numeric"
              value={currentPrice}
              onChange={(e) => setCurrentPrice(e.target.value)}
              className="rate-tabular"
            />
          </div>

          <div className="md:col-span-4">
            <label
              className="mb-[6px] block text-[13px] font-bold text-fg-secondary"
              htmlFor={`${fieldId}-original-price`}
            >
              {t('quarantineOriginalPriceLabel')}
            </label>
            <Input
              id={`${fieldId}-original-price`}
              type="number"
              min={1000}
              inputMode="numeric"
              value={originalPrice}
              onChange={(e) => setOriginalPrice(e.target.value)}
              className="rate-tabular"
              placeholder={t('quarantineOptionalPlaceholder')}
            />
          </div>

          <div className="sm:col-span-2 md:col-span-4">
            <label
              className="mb-[6px] block text-[13px] font-bold text-fg-secondary"
              htmlFor={`${fieldId}-sku`}
            >
              {t('quarantineSkuLabel')}
            </label>
            <Input
              id={`${fieldId}-sku`}
              type="text"
              maxLength={160}
              value={skuText}
              onChange={(e) => setSkuText(e.target.value)}
              placeholder={t('quarantineSkuPlaceholder')}
            />
          </div>

          <div className="sm:col-span-2 md:col-span-12">
            <div className="flex items-start gap-[10px] rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[14px]">
              <input
                id="community-quarantine-consent"
                type="checkbox"
                required
                checked={consentGranted}
                onChange={(e) => setConsentGranted(e.target.checked)}
                className="mt-[2px] h-[18px] w-[18px] shrink-0 cursor-pointer accent-[var(--rate-brand)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring"
              />
              <label
                htmlFor="community-quarantine-consent"
                className="cursor-pointer text-[13px] leading-[1.5] text-fg-secondary"
              >
                <strong className="font-semibold text-fg-primary">
                  {t('quarantineConsentStrong')}
                </strong>{' '}
                {t('quarantineConsentText')}
              </label>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-[12px] sm:col-span-2 md:col-span-12">
            <div className="flex items-center gap-[6px] text-[13px] text-fg-secondary">
              <BsShieldCheck
                className="shrink-0 text-[18px] text-ink-success"
                aria-hidden="true"
              />
              <span>{t('quarantineAccessoryNote')}</span>
            </div>
            <Button
              type="submit"
              variant="primary"
              disabled={isSubmitting}
              wrap
              className="px-[20px]"
            >
              <BsSendFill aria-hidden="true" />
              <span>
                {isSubmitting
                  ? t('quarantineSubmittingBtn')
                  : t('quarantineSubmitBtn')}
              </span>
            </Button>
          </div>
        </form>

        <div role="status" aria-live="polite">
          {result && (
            <div
              className={`mt-[20px] rounded-[12px] border-[1px] border-solid p-[16px] ${
                result.accepted
                  ? 'border-status-good-fg/35 bg-status-good-bg text-status-good-fg'
                  : 'border-status-warn-fg/35 bg-status-warn-bg text-status-warn-fg'
              }`}
            >
              <div className="flex items-start gap-[10px]">
                {result.accepted ? (
                  <BsCheckCircleFill
                    className="mt-[2px] shrink-0 text-[20px] text-status-good-fg"
                    aria-hidden="true"
                  />
                ) : (
                  <BsExclamationTriangleFill
                    className="mt-[2px] shrink-0 text-[20px] text-status-warn-fg"
                    aria-hidden="true"
                  />
                )}
                <div>
                  <div className="mb-[4px] text-[15px] font-bold">
                    {result.accepted
                      ? t('quarantineAcceptedTitle')
                      : t('quarantineRejectedTitle')}
                  </div>
                  <div className="mb-[4px] text-[13px] text-fg-primary">
                    {t(`quarantineOutcome.${result.outcome}`)}
                  </div>
                  {result.jobId && (
                    <div className="rate-tabular text-[13px] text-fg-secondary">
                      {t('quarantineJobRef', { id: result.jobId })}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
