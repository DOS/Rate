'use client';

import React, { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import { IntentLink } from '@/components/elementary/IntentLink';
import { MAX_VALID_VND_PRICE } from '@/lib/category-entity-slugs';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { TrustPageIcon } from '@/components/contact/TrustPageIcon';
import { isPlainRecord } from '@/lib/client-guards';

// Body of POST /api/v1/rate/extension/ingest: { ok, data } on 200, { ok: false,
// error } otherwise.
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const LONE_SURROGATE_TEST_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_CHARS_RE = /\p{Cc}+/gu;
const CONTROL_CHAR_TEST_RE = /\p{Cc}/u;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const STRICT_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const MAX_INGEST_RESPONSE_BYTES = 65_536;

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

export interface SubmitResult {
  accepted: boolean;
  outcome: SubmitOutcome;
  jobId: string | null;
}

function readSafeOwnProp(
  record: Record<string, unknown>,
  key: string
): unknown {
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

function sliceUtf16Safe(value: string, maxLength: number): string {
  if (maxLength <= 0 || value.length === 0) return '';
  if (value.length <= maxLength) return value;
  const lastCode = value.charCodeAt(maxLength - 1);
  return lastCode >= 0xd800 && lastCode <= 0xdbff
    ? value.slice(0, maxLength - 1)
    : value.slice(0, maxLength);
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
  let safeMinVnd = 1000;
  if (typeof minVnd === 'number' && Number.isFinite(minVnd) && minVnd >= 0) {
    const roundedMin = Object.is(minVnd, -0) ? 0 : Math.round(minVnd);
    safeMinVnd = Object.is(roundedMin, -0) ? 0 : roundedMin;
  }

  let num: number;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0) || value < 0) {
      return null;
    }
    num = value;
  } else if (typeof value === 'string') {
    if (
      LONE_SURROGATE_TEST_RE.test(value) ||
      CONTROL_CHAR_TEST_RE.test(value)
    ) {
      return null;
    }
    const trimmed = value.trim();
    if (
      !trimmed ||
      trimmed.length > 32 ||
      RADIX_PREFIX_RE.test(trimmed) ||
      !STRICT_DECIMAL_RE.test(trimmed)
    ) {
      return null;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || Object.is(parsed, -0) || parsed < 0) {
      return null;
    }
    num = parsed;
  } else {
    return null;
  }

  const rounded = Math.round(num);
  if (
    !Number.isFinite(rounded) ||
    Object.is(rounded, -0) ||
    rounded < safeMinVnd ||
    rounded > MAX_VALID_VND_PRICE
  ) {
    return null;
  }
  return rounded === 0 ? 0 : rounded;
}

export function sanitizeQuarantineTextField(
  value: unknown,
  maxLength = 320
): string {
  if (typeof value !== 'string') return '';
  const safeMax =
    typeof maxLength === 'number' && Number.isFinite(maxLength) && maxLength > 0
      ? Math.floor(maxLength)
      : 320;
  const cleaned = value
    .replace(LONE_SURROGATE_RE, '')
    .replace(CONTROL_CHARS_RE, '')
    .trim();
  return sliceUtf16Safe(cleaned, safeMax);
}

export function sanitizeQuarantineUrl(
  value: unknown,
  maxLength = 1024
): string {
  if (typeof value !== 'string') return '';
  const safeMax =
    typeof maxLength === 'number' && Number.isFinite(maxLength) && maxLength > 0
      ? Math.floor(maxLength)
      : 1024;
  const cleaned = value
    .replace(LONE_SURROGATE_RE, '')
    .replace(CONTROL_CHARS_RE, '')
    .trim();
  if (!cleaned || cleaned.length > safeMax || /[\s\\]/.test(cleaned)) {
    return '';
  }
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return '';
    }
    if (parsed.username || parsed.password || !parsed.hostname) {
      return '';
    }
    return parsed.href.length <= safeMax ? parsed.href : '';
  } catch {
    return '';
  }
}

export function parseQuarantineIngestResponse(raw: unknown): SubmitResult {
  if (!isPlainRecord(raw)) {
    return { accepted: false, outcome: 'failed', jobId: null };
  }
  if (readSafeOwnProp(raw, 'ok') !== true) {
    return { accepted: false, outcome: 'failed', jobId: null };
  }
  const data = readSafeOwnProp(raw, 'data');
  if (!isPlainRecord(data)) {
    return { accepted: false, outcome: 'failed', jobId: null };
  }
  const rawJobState = readSafeOwnProp(data, 'jobState');
  const jobState = typeof rawJobState === 'string' ? rawJobState : undefined;
  // A dry run (no database configured) queues nothing, so it is not
  // reported as received.
  const accepted =
    readSafeOwnProp(data, 'accepted') === true &&
    jobState !== 'quarantined_dry_run';
  const rawJobId = readSafeOwnProp(data, 'jobId');
  const safeJobId =
    accepted && typeof rawJobId === 'string'
      ? sanitizeQuarantineTextField(rawJobId, 128) || null
      : null;
  return {
    accepted,
    outcome: accepted ? 'accepted' : outcomeFromJobState(jobState),
    jobId: safeJobId,
  };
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
  if (typeof err !== 'object' || err === null) return false;
  try {
    return (err as { name?: unknown }).name === 'AbortError';
  } catch {
    return false;
  }
}

function readSafeHeader(res: Response, name: string): string | null {
  try {
    const headers = (
      res as { headers?: { get?: (k: string) => string | null } }
    ).headers;
    if (!headers || typeof headers.get !== 'function') return null;
    const val = headers.get(name);
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

async function readBoundedJsonResponse(res: Response): Promise<unknown> {
  const contentType = readSafeHeader(res, 'content-type');
  if (
    contentType &&
    !/\bapplication\/(?:[a-z0-9.+-]+\+)?json\b/i.test(contentType)
  ) {
    cancelUnreadResponseBody(res);
    return null;
  }
  const contentLength = readSafeHeader(res, 'content-length');
  if (contentLength) {
    const parsedLength = Number(contentLength.trim());
    if (
      Number.isFinite(parsedLength) &&
      parsedLength > MAX_INGEST_RESPONSE_BYTES
    ) {
      cancelUnreadResponseBody(res);
      return null;
    }
  }
  if (typeof res.text === 'function') {
    try {
      const rawText = await res.text();
      if (
        typeof rawText !== 'string' ||
        rawText.length === 0 ||
        rawText.length > MAX_INGEST_RESPONSE_BYTES
      ) {
        return null;
      }
      return JSON.parse(rawText);
    } catch {
      return null;
    }
  }
  if (typeof res.json === 'function') {
    try {
      return await res.json();
    } catch {
      return null;
    }
  }
  return null;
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
    const body = await readBoundedJsonResponse(res);
    if (!isCurrent()) {
      return;
    }
    callbacks.onResult(parseQuarantineIngestResponse(body));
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

    const safeUrl = sanitizeQuarantineUrl(url, 1024);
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
        outcome:
          safePrice === null
            ? 'invalidPrice'
            : !safeUrl
              ? 'invalidUrl'
              : 'invalidInput',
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
          <Button
            variant="outline-primary"
            size="sm"
            wrap
            asChild
            className="min-h-[44px] sm:min-h-9"
          >
            <IntentLink
              href={`/inspect?q=${encodeURIComponent(sanitizeQuarantineTextField(url, 1024))}`}
            >
              {t('quarantineOpenInspectBtn')}
            </IntentLink>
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
              className="h-[44px] sm:h-10"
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
              className="h-[44px] sm:h-10"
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
              className="rate-tabular h-[44px] sm:h-10"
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
              className="rate-tabular h-[44px] sm:h-10"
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
              className="h-[44px] sm:h-10"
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
                className="min-h-[44px] cursor-pointer text-[13px] leading-[1.5] text-fg-secondary sm:min-h-0"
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
              <TrustPageIcon
                name="shieldCheck"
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
              className="min-h-[44px] px-[20px] sm:min-h-10"
            >
              <TrustPageIcon name="sendFill" aria-hidden="true" />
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
                  <TrustPageIcon
                    name="checkCircleFill"
                    className="mt-[2px] shrink-0 text-[20px] text-status-good-fg"
                    aria-hidden="true"
                  />
                ) : (
                  <TrustPageIcon
                    name="exclamationTriangleFill"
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
