'use client';

import React, { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import {
  cancelUnreadResponseBody,
  readBoundedJsonResponse as readBoundedJsonStreamResponse,
} from '@/lib/fetch-response';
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
export const MAX_INGEST_RESPONSE_BYTES = 65_536;
const MAX_CONTENT_TYPE_LENGTH = 512;
const JSON_MEDIA_TYPE_RE =
  /^application\/(?:json|[a-z0-9][a-z0-9!#$&^_.-]*\+json)$/;
const STRICT_CONTENT_LENGTH_RE = /^\d+$/;
const ABORTED_SENTINEL = Symbol('quarantine_submit_aborted');

function noop(): void {}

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

function makeFailedResult(): SubmitResult {
  return { accepted: false, outcome: 'failed', jobId: null };
}

function hasUnsafeOwnProto(record: Record<string, unknown>): boolean {
  try {
    return Object.hasOwn(record, '__proto__');
  } catch {
    return true;
  }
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
  if (typeof jobState !== 'string') return 'failed';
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
  if (!isPlainRecord(raw) || hasUnsafeOwnProto(raw)) {
    return makeFailedResult();
  }
  if (readSafeOwnProp(raw, 'ok') !== true) {
    return makeFailedResult();
  }
  const data = readSafeOwnProp(raw, 'data');
  if (!isPlainRecord(data) || hasUnsafeOwnProto(data)) {
    return makeFailedResult();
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

function safeIsMounted(isMounted?: () => boolean): boolean {
  if (typeof isMounted !== 'function') return true;
  try {
    return Boolean(isMounted());
  } catch {
    return false;
  }
}

function safeInvoke(fn: unknown): void {
  if (typeof fn !== 'function') return;
  try {
    (fn as () => void)();
  } catch {
    // Ignore callback errors so request teardown and lock release still complete.
  }
}

function safeInvokeResult(fn: unknown, result: SubmitResult): void {
  if (typeof fn !== 'function') return;
  try {
    (fn as (value: SubmitResult) => void)(result);
  } catch {
    // Ignore callback errors so request teardown and lock release still complete.
  }
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

async function raceWithSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal
): Promise<
  { readonly aborted: true } | { readonly aborted: false; readonly value: T }
> {
  if (!signal) {
    return { aborted: false, value: await promise };
  }
  if (signal.aborted) {
    promise.then(noop, noop);
    return { aborted: true };
  }
  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<typeof ABORTED_SENTINEL>((resolve) => {
    onAbort = () => resolve(ABORTED_SENTINEL);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  promise.then(noop, noop);
  try {
    const raced = await Promise.race([promise, abortPromise]);
    if (raced === ABORTED_SENTINEL || signal.aborted) {
      return { aborted: true };
    }
    return { aborted: false, value: raced };
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

function readSafeHeader(
  res: Response,
  name: string
):
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false } {
  try {
    const headers = (
      res as { headers?: { get?: (k: string) => string | null } | null }
    ).headers;
    if (headers == null) {
      return { ok: true, value: null };
    }
    if (typeof headers.get !== 'function') {
      return { ok: false };
    }
    const val = headers.get(name);
    if (val === null || val === undefined) {
      return { ok: true, value: null };
    }
    return typeof val === 'string' ? { ok: true, value: val } : { ok: false };
  } catch {
    return { ok: false };
  }
}

export async function readBoundedJsonResponse(
  res: Response,
  signal?: AbortSignal
): Promise<unknown> {
  if (res === null || res === undefined || typeof res !== 'object') {
    return null;
  }
  if (signal?.aborted) {
    cancelUnreadResponseBody(res);
    return null;
  }

  const contentTypeHeader = readSafeHeader(res, 'content-type');
  if (!contentTypeHeader.ok) {
    cancelUnreadResponseBody(res);
    return null;
  }
  if (contentTypeHeader.value !== null) {
    const rawType = contentTypeHeader.value;
    const mime = rawType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    if (
      rawType.length === 0 ||
      rawType.length > MAX_CONTENT_TYPE_LENGTH ||
      rawType.includes(',') ||
      CONTROL_CHAR_TEST_RE.test(rawType) ||
      LONE_SURROGATE_TEST_RE.test(rawType) ||
      !JSON_MEDIA_TYPE_RE.test(mime)
    ) {
      cancelUnreadResponseBody(res);
      return null;
    }
  }

  const contentLengthHeader = readSafeHeader(res, 'content-length');
  if (!contentLengthHeader.ok) {
    cancelUnreadResponseBody(res);
    return null;
  }
  if (contentLengthHeader.value !== null) {
    const trimmedLength = contentLengthHeader.value.trim();
    if (trimmedLength !== '') {
      if (!STRICT_CONTENT_LENGTH_RE.test(trimmedLength)) {
        cancelUnreadResponseBody(res);
        return null;
      }
      const parsedLength = Number(trimmedLength);
      if (
        !Number.isSafeInteger(parsedLength) ||
        parsedLength > MAX_INGEST_RESPONSE_BYTES
      ) {
        cancelUnreadResponseBody(res);
        return null;
      }
    }
  }

  let capturedBody: ReadableStream<Uint8Array> | null | undefined;
  let hasReadableBody = false;
  try {
    capturedBody = res.body;
    hasReadableBody =
      capturedBody != null && typeof capturedBody.getReader === 'function';
  } catch {
    cancelUnreadResponseBody(res);
    return null;
  }

  if (hasReadableBody && capturedBody != null) {
    const bounded = await readBoundedJsonStreamResponse(
      { body: capturedBody } as unknown as Response,
      MAX_INGEST_RESPONSE_BYTES,
      signal
    );
    return bounded.ok ? bounded.value : null;
  }

  let textFn: (() => unknown) | null = null;
  let jsonFn: (() => unknown) | null = null;
  try {
    textFn = typeof res.text === 'function' ? res.text : null;
    jsonFn = typeof res.json === 'function' ? res.json : null;
  } catch {
    cancelUnreadResponseBody(res);
    return null;
  }

  if (textFn) {
    try {
      const raced = await raceWithSignal(
        Promise.resolve(textFn.call(res)),
        signal
      );
      if (raced.aborted) {
        cancelUnreadResponseBody(res);
        return null;
      }
      const rawText = raced.value;
      if (
        typeof rawText !== 'string' ||
        rawText.length === 0 ||
        rawText.length > MAX_INGEST_RESPONSE_BYTES ||
        utf8ByteLength(rawText) > MAX_INGEST_RESPONSE_BYTES
      ) {
        return null;
      }
      return JSON.parse(rawText) as unknown;
    } catch {
      return null;
    }
  }

  if (jsonFn) {
    try {
      const raced = await raceWithSignal(
        Promise.resolve(jsonFn.call(res)),
        signal
      );
      if (raced.aborted) {
        cancelUnreadResponseBody(res);
        return null;
      }
      return raced.value;
    } catch {
      return null;
    }
  }

  cancelUnreadResponseBody(res);
  return null;
}

/**
 * Submits a community quarantine payload with redirect error mode,
 * synchronous in-flight double-submit lock, unmount-safe abort tracking,
 * bounded streaming JSON parsing, and unread stream cancellation.
 */
export async function submitCommunityQuarantine(
  payload: QuarantineIngestPayload,
  submitAbortRef: { current: AbortController | null },
  callbacks: QuarantineSubmitCallbacks,
  inFlightRef?: { current: boolean }
): Promise<void> {
  if (inFlightRef?.current) {
    return;
  }
  if (!safeIsMounted(callbacks?.isMounted)) {
    return;
  }
  if (inFlightRef) {
    inFlightRef.current = true;
  }

  let ownedController: AbortController | null = null;
  try {
    try {
      submitAbortRef.current?.abort();
    } catch {
      // Ignore abort errors from a previous controller.
    }
    const controller = new AbortController();
    ownedController = controller;
    submitAbortRef.current = controller;

    const isCurrent = (): boolean =>
      safeIsMounted(callbacks?.isMounted) &&
      !controller.signal.aborted &&
      submitAbortRef.current === controller;

    const fetchPromise = Promise.resolve(
      fetch('/api/v1/rate/extension/ingest', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        redirect: 'error',
        signal: controller.signal,
        body: JSON.stringify(payload),
      })
    );
    const racedFetch = await raceWithSignal(fetchPromise, controller.signal);
    if (racedFetch.aborted) {
      fetchPromise.then((lateRes) => {
        cancelUnreadResponseBody(lateRes);
      }, noop);
      return;
    }
    const res = racedFetch.value;
    if (!isCurrent()) {
      cancelUnreadResponseBody(res);
      return;
    }
    if (res === null || res === undefined || typeof res !== 'object') {
      safeInvokeResult(callbacks?.onResult, makeFailedResult());
      return;
    }

    let resType: unknown;
    let resOk: unknown;
    let resStatus: unknown;
    try {
      resType = res.type;
      resOk = res.ok;
      resStatus = res.status;
    } catch {
      cancelUnreadResponseBody(res);
      safeInvokeResult(callbacks?.onResult, makeFailedResult());
      return;
    }

    if (
      resType !== undefined &&
      (typeof resType !== 'string' ||
        (resType !== 'basic' && resType !== 'cors' && resType !== 'default'))
    ) {
      cancelUnreadResponseBody(res);
      safeInvokeResult(callbacks?.onResult, makeFailedResult());
      return;
    }

    if (
      typeof resOk !== 'boolean' ||
      typeof resStatus !== 'number' ||
      !Number.isInteger(resStatus) ||
      resStatus < 100 ||
      resStatus >= 600
    ) {
      cancelUnreadResponseBody(res);
      safeInvokeResult(callbacks?.onResult, makeFailedResult());
      return;
    }

    if (!resOk) {
      cancelUnreadResponseBody(res);
      safeInvokeResult(callbacks?.onResult, {
        accepted: false,
        outcome:
          resStatus === 429
            ? 'rateLimited'
            : resStatus === 400
              ? 'invalidInput'
              : 'failed',
        jobId: null,
      });
      return;
    }

    if (
      resStatus === 204 ||
      resStatus === 205 ||
      resStatus < 200 ||
      resStatus >= 300
    ) {
      cancelUnreadResponseBody(res);
      safeInvokeResult(callbacks?.onResult, makeFailedResult());
      return;
    }

    const body = await readBoundedJsonResponse(res, controller.signal);
    if (!isCurrent()) {
      return;
    }
    safeInvokeResult(callbacks?.onResult, parseQuarantineIngestResponse(body));
  } catch (err) {
    if (
      !safeIsMounted(callbacks?.isMounted) ||
      ownedController === null ||
      ownedController.signal.aborted ||
      isSubmitAbortError(err) ||
      submitAbortRef.current !== ownedController
    ) {
      return;
    }
    safeInvokeResult(callbacks?.onResult, makeFailedResult());
  } finally {
    const isOwner =
      ownedController !== null && submitAbortRef.current === ownedController;
    if (isOwner) {
      submitAbortRef.current = null;
    }
    if (
      inFlightRef &&
      (isOwner ||
        ownedController === null ||
        (ownedController.signal.aborted && submitAbortRef.current === null))
    ) {
      inFlightRef.current = false;
    }
    if (
      (isOwner || ownedController === null) &&
      safeIsMounted(callbacks?.isMounted)
    ) {
      safeInvoke(callbacks?.onClearSubmitting);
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
  const inFlightRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submitAbortRef.current?.abort();
      submitAbortRef.current = null;
      inFlightRef.current = false;
    };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mountedRef.current || inFlightRef.current || isSubmitting) return;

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
      return;
    }

    if (hasOriginalInput && safeOriginalPrice === null) {
      setResult({
        accepted: false,
        outcome: 'invalidPrice',
        jobId: null,
      });
      return;
    }

    setIsSubmitting(true);
    setResult(null);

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
      },
      inFlightRef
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
