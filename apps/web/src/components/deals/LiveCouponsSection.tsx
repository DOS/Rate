'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import StoreBadge, { StoreLogoIcon } from '@/components/elementary/StoreBadge';
import {
  CONTROL_CHARS_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  appendItem,
  isPlainRecord,
  readSafeOwnProp,
  safeExternalHttpUrl,
  safeIsArray,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import { contentLang } from '@/lib/content-lang';
import type { LiveCouponItem } from '@/lib/live-coupons';
import styles from './LiveCouponsSection.module.css';

export interface LiveCouponsSectionProps {
  readonly coupons: readonly LiveCouponItem[];
  readonly initialCopiedId?: string | null;
  readonly onStatusMessageChange?: (message: string) => void;
}

export interface CouponStoreOption {
  readonly domain: string;
  readonly storeName: string;
}

export interface ClipboardWriteLike {
  readonly writeText?: (text: string) => unknown;
}

export interface WriteCouponCodeToClipboardOptions {
  readonly timeoutMs?: number;
  readonly clipboard?: ClipboardWriteLike | null;
}

export interface GuardedCouponCopyController {
  readonly mountedRef: { readonly current: boolean };
  readonly copySeqRef: { current: number };
  readonly copyInFlightRef?: { current: number };
  readonly copyTimerRef: { current: ReturnType<typeof setTimeout> | null };
  readonly clearCopyTimer: () => void;
  readonly setCopiedId: (
    next: string | null | ((prev: string | null) => string | null)
  ) => void;
  readonly timeoutMs?: number;
  readonly resetDelayMs?: number;
  readonly clipboard?: ClipboardWriteLike | null;
}

const INITIAL_VISIBLE_COUPONS = 6;
const EXPANDED_VISIBLE_COUPONS = 18;
export const CLIPBOARD_WRITE_TIMEOUT_MS = 5_000;
const MAX_CLIPBOARD_WRITE_TIMEOUT_MS = 30_000;
export const COPIED_RESET_DELAY_MS = 2_000;
const MAX_COPIED_RESET_DELAY_MS = 30_000;
export const MAX_COUPON_SCAN_ENTRIES = 256;
export const MAX_NORMALIZED_COUPONS = 128;
const MAX_COUPON_ID_LENGTH = 256;
const MAX_COUPON_DOMAIN_LENGTH = 128;
const MAX_COUPON_STORE_NAME_LENGTH = 128;
const MAX_COUPON_CODE_LENGTH = 128;
const MAX_COUPON_DESCRIPTION_LENGTH = 512;
const MAX_COUPON_EXPIRES_LABEL_LENGTH = 64;
const MAX_OUTBOUND_URL_CODE_POINTS = 2_048;

const CLIPBOARD_TIMEOUT_SENTINEL = Symbol('live_coupons_clipboard_timeout');

function noop(): void {}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    return (
      !Object.hasOwn(value, '__proto__') &&
      !Object.hasOwn(value, 'constructor') &&
      !Object.hasOwn(value, 'prototype')
    );
  } catch {
    return false;
  }
}

function sanitizeCouponText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const bounded = sliceUtf16Safe(raw, Math.max(maxLen * 4, 4_096));
  if (
    !HAS_CONTROL_CHAR_RE.test(bounded) &&
    !HAS_LONE_SURROGATE_RE.test(bounded) &&
    bounded.length <= maxLen
  ) {
    return bounded;
  }
  const cleaned = stripLoneSurrogates(bounded).replace(CONTROL_CHARS_RE, '');
  return sliceUtf16Safe(cleaned, maxLen);
}

function normalizeInitialCopiedId(raw: unknown): string | null {
  const sanitized = sanitizeCouponText(raw, MAX_COUPON_ID_LENGTH);
  return sanitized.trim().length > 0 ? sanitized : null;
}

function resolveBoundedDelayMs(
  rawMs: unknown,
  fallbackMs: number,
  maxMs: number
): number {
  if (typeof rawMs === 'number' && Number.isFinite(rawMs) && rawMs >= 1) {
    return Math.min(Math.floor(rawMs), maxMs);
  }
  return fallbackMs;
}

function resolveClipboardTarget(options?: WriteCouponCodeToClipboardOptions): {
  readonly clipboard: ClipboardWriteLike;
  readonly writeText: (text: string) => unknown;
} | null {
  try {
    let clipboard: ClipboardWriteLike | null = null;
    if (
      options !== undefined &&
      isSafePlainRecord(options) &&
      Object.hasOwn(options, 'clipboard')
    ) {
      const candidate = readSafeOwnProp(options, 'clipboard');
      clipboard =
        candidate !== null && typeof candidate === 'object'
          ? (candidate as ClipboardWriteLike)
          : null;
    } else if (typeof navigator !== 'undefined' && navigator !== null) {
      const navClipboard = navigator.clipboard;
      clipboard =
        navClipboard !== null && typeof navClipboard === 'object'
          ? (navClipboard as ClipboardWriteLike)
          : null;
    }
    if (!clipboard) return null;
    const writeText = clipboard.writeText;
    if (typeof writeText !== 'function') return null;
    return { clipboard, writeText };
  } catch {
    return null;
  }
}

/**
 * Defensively normalizes an untrusted coupon list via bounded dense iteration,
 * plain-record checks, safe own-property reads, and control-char / lone-surrogate
 * sanitization without altering valid strings or URLs (DOS/Rate#5534).
 */
export function normalizeLiveCouponsList(coupons: unknown): LiveCouponItem[] {
  if (!safeIsArray(coupons)) return [];

  let len: number;
  try {
    const rawLen = coupons.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen <= 0
    ) {
      return [];
    }
    len = rawLen;
  } catch {
    return [];
  }

  const normalized: LiveCouponItem[] = [];
  const seenIds = new Set<string>();
  const scanLimit = Math.min(len, MAX_COUPON_SCAN_ENTRIES);

  for (
    let i = 0;
    i < scanLimit && normalized.length < MAX_NORMALIZED_COUPONS;
    i += 1
  ) {
    let entry: unknown;
    try {
      if (!Object.hasOwn(coupons, i)) continue;
      entry = coupons[i];
    } catch {
      continue;
    }

    if (!isSafePlainRecord(entry)) continue;

    const id = sanitizeCouponText(
      readSafeOwnProp(entry, 'id'),
      MAX_COUPON_ID_LENGTH
    );
    const domain = sanitizeCouponText(
      readSafeOwnProp(entry, 'domain'),
      MAX_COUPON_DOMAIN_LENGTH
    );
    const storeName = sanitizeCouponText(
      readSafeOwnProp(entry, 'storeName'),
      MAX_COUPON_STORE_NAME_LENGTH
    );
    const code = sanitizeCouponText(
      readSafeOwnProp(entry, 'code'),
      MAX_COUPON_CODE_LENGTH
    );

    if (
      id.trim().length === 0 ||
      domain.trim().length === 0 ||
      storeName.trim().length === 0 ||
      code.trim().length === 0 ||
      seenIds.has(id)
    ) {
      continue;
    }

    const description = sanitizeCouponText(
      readSafeOwnProp(entry, 'description'),
      MAX_COUPON_DESCRIPTION_LENGTH
    );

    const rawOutboundUrl = readSafeOwnProp(entry, 'outboundUrl');
    const outboundUrl =
      typeof rawOutboundUrl === 'string' &&
      safeExternalHttpUrl(rawOutboundUrl, MAX_OUTBOUND_URL_CODE_POINTS) !== null
        ? rawOutboundUrl
        : '';

    const rawExpires = readSafeOwnProp(entry, 'expiresDateLabel');
    const sanitizedExpires = sanitizeCouponText(
      rawExpires,
      MAX_COUPON_EXPIRES_LABEL_LENGTH
    );
    const expiresDateLabel =
      sanitizedExpires.trim().length > 0 ? sanitizedExpires : null;

    seenIds.add(id);
    appendItem(normalized, {
      id,
      domain,
      storeName,
      code,
      description,
      outboundUrl,
      expiresDateLabel,
    });
  }

  return normalized;
}

/**
 * Resolves the active store domain filter, falling back to `'all'` whenever
 * the currently selected domain is no longer present in `storeOptions`
 * (DOS/Rate#5534).
 */
export function resolveEffectiveCouponDomain(
  selectedDomain: unknown,
  storeOptions: unknown
): string {
  if (
    typeof selectedDomain !== 'string' ||
    selectedDomain === 'all' ||
    selectedDomain.length === 0 ||
    !safeIsArray(storeOptions)
  ) {
    return 'all';
  }

  let len: number;
  try {
    const rawLen = storeOptions.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen <= 0
    ) {
      return 'all';
    }
    len = rawLen;
  } catch {
    return 'all';
  }

  const scanLimit = Math.min(len, MAX_COUPON_SCAN_ENTRIES);
  for (let i = 0; i < scanLimit; i += 1) {
    try {
      if (!Object.hasOwn(storeOptions, i)) continue;
      const option = storeOptions[i];
      if (!isSafePlainRecord(option)) continue;
      const domain = readSafeOwnProp(option, 'domain');
      if (typeof domain === 'string' && domain === selectedDomain) {
        return selectedDomain;
      }
    } catch {
      continue;
    }
  }

  return 'all';
}

/**
 * Writes a coupon code to the clipboard under a bounded timeout (default
 * 5,000 ms), catching restricted `navigator.clipboard` access errors
 * (e.g. `SecurityError`), synchronous throws, and async rejections, and
 * always clearing the timeout timer in `finally` (DOS/Rate#5534).
 */
export async function writeCouponCodeToClipboardWithTimeout(
  code: unknown,
  options?: WriteCouponCodeToClipboardOptions
): Promise<boolean> {
  const safeCode = sanitizeCouponText(code, MAX_COUPON_CODE_LENGTH);
  if (safeCode.trim().length === 0) return false;

  const rawTimeoutMs = isSafePlainRecord(options)
    ? readSafeOwnProp(options, 'timeoutMs')
    : undefined;
  const timeoutMs = resolveBoundedDelayMs(
    rawTimeoutMs,
    CLIPBOARD_WRITE_TIMEOUT_MS,
    MAX_CLIPBOARD_WRITE_TIMEOUT_MS
  );

  const resolved = resolveClipboardTarget(options);
  if (!resolved) return false;

  let timerId: ReturnType<typeof setTimeout> | null = null;
  try {
    // Invoke writeText synchronously to preserve browser user-activation gesture.
    const rawWriteResult = resolved.writeText.call(
      resolved.clipboard,
      safeCode
    );
    const writePromise = Promise.resolve(rawWriteResult);
    writePromise.then(noop, noop);

    const timeoutPromise = new Promise<typeof CLIPBOARD_TIMEOUT_SENTINEL>(
      (resolve) => {
        timerId = setTimeout(() => {
          timerId = null;
          resolve(CLIPBOARD_TIMEOUT_SENTINEL);
        }, timeoutMs);
      }
    );

    const outcome = await Promise.race([writePromise, timeoutPromise]);
    return outcome !== CLIPBOARD_TIMEOUT_SENTINEL;
  } catch {
    return false;
  } finally {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  }
}

/**
 * Coordinates a single coupon copy attempt with mount and monotonic sequence
 * guards so stale async completions or post-unmount timers never mutate state
 * (DOS/Rate#5534).
 */
export async function runGuardedCouponCopy(
  coupon: Pick<LiveCouponItem, 'id' | 'code'>,
  controller: GuardedCouponCopyController
): Promise<boolean> {
  if (!controller.mountedRef.current) return false;
  const seq = ++controller.copySeqRef.current;
  if (controller.copyInFlightRef) {
    controller.copyInFlightRef.current += 1;
  }

  const clipboardOptions: WriteCouponCodeToClipboardOptions =
    controller.clipboard !== undefined
      ? {
          timeoutMs: controller.timeoutMs,
          clipboard: controller.clipboard,
        }
      : {
          timeoutMs: controller.timeoutMs,
        };

  let copied = false;
  try {
    copied = await writeCouponCodeToClipboardWithTimeout(
      coupon.code,
      clipboardOptions
    );
  } finally {
    if (controller.copyInFlightRef && controller.copyInFlightRef.current > 0) {
      controller.copyInFlightRef.current -= 1;
    }
  }

  if (!controller.mountedRef.current || controller.copySeqRef.current !== seq) {
    return false;
  }

  if (!copied) {
    controller.clearCopyTimer();
    controller.setCopiedId(null);
    return false;
  }

  const resetDelayMs = resolveBoundedDelayMs(
    controller.resetDelayMs,
    COPIED_RESET_DELAY_MS,
    MAX_COPIED_RESET_DELAY_MS
  );

  controller.setCopiedId(coupon.id);
  controller.clearCopyTimer();
  const timer = setTimeout(() => {
    if (controller.copyTimerRef.current === timer) {
      controller.copyTimerRef.current = null;
    }
    if (
      !controller.mountedRef.current ||
      controller.copySeqRef.current !== seq
    ) {
      return;
    }
    controller.setCopiedId((prev) => (prev === coupon.id ? null : prev));
  }, resetDelayMs);
  controller.copyTimerRef.current = timer;
  return true;
}

export interface InitialCopiedEffectController {
  readonly mountedRef: { readonly current: boolean };
  readonly copySeqRef: { readonly current: number };
  readonly copyInFlightRef: { readonly current: number };
  readonly copyTimerRef: { current: ReturnType<typeof setTimeout> | null };
  readonly clearCopyTimer: () => void;
  readonly setCopiedId: (
    next: string | null | ((prev: string | null) => string | null)
  ) => void;
  readonly resetDelayMs?: number;
}

/**
 * Applies `initialCopiedId` with a bounded reset timer and cleanup. If the
 * prop clears before the timer fires and no newer live copy has taken over,
 * cleanup cancels the timer and clears the stale copied state instead of
 * stranding the "Copied" indicator (DOS/Rate#5534).
 */
export function applyInitialCopiedEffect(
  normalizedInitialCopiedId: string | null,
  controller: InitialCopiedEffectController
): (() => void) | undefined {
  if (!normalizedInitialCopiedId) return undefined;
  // Do not clobber or cancel an in-flight live user copy with a late facade copy result.
  if (controller.copyInFlightRef.current > 0) return undefined;

  const expectedSeq = controller.copySeqRef.current;
  const resetDelayMs = resolveBoundedDelayMs(
    controller.resetDelayMs,
    COPIED_RESET_DELAY_MS,
    MAX_COPIED_RESET_DELAY_MS
  );

  controller.setCopiedId(normalizedInitialCopiedId);
  controller.clearCopyTimer();

  const timer = setTimeout(() => {
    if (controller.copyTimerRef.current === timer) {
      controller.copyTimerRef.current = null;
    }
    if (
      !controller.mountedRef.current ||
      controller.copySeqRef.current !== expectedSeq
    ) {
      return;
    }
    controller.setCopiedId((prev) =>
      prev === normalizedInitialCopiedId ? null : prev
    );
  }, resetDelayMs);
  controller.copyTimerRef.current = timer;

  return () => {
    clearTimeout(timer);
    if (controller.copyTimerRef.current === timer) {
      controller.copyTimerRef.current = null;
      if (
        controller.mountedRef.current &&
        controller.copySeqRef.current === expectedSeq
      ) {
        controller.setCopiedId((prev) =>
          prev === normalizedInitialCopiedId ? null : prev
        );
      }
    }
  };
}

export default function LiveCouponsSection({
  coupons,
  initialCopiedId = null,
  onStatusMessageChange,
}: LiveCouponsSectionProps) {
  const locale = useLocale();
  const t = useTranslations('deals');
  const normalizedCoupons = useMemo(
    () => normalizeLiveCouponsList(coupons),
    [coupons]
  );
  const normalizedInitialCopiedId = useMemo(
    () => normalizeInitialCopiedId(initialCopiedId),
    [initialCopiedId]
  );
  const [selectedDomain, setSelectedDomain] = useState<string>('all');
  const [expanded, setExpanded] = useState<boolean>(false);
  const [copiedId, setCopiedId] = useState<string | null>(
    () => normalizedInitialCopiedId
  );
  const mountedRef = useRef(true);
  const copySeqRef = useRef(0);
  const copyInFlightRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearCopyTimer = useCallback(() => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      clearCopyTimer();
    };
  }, [clearCopyTimer]);

  useEffect(() => {
    return applyInitialCopiedEffect(normalizedInitialCopiedId, {
      mountedRef,
      copySeqRef,
      copyInFlightRef,
      copyTimerRef,
      clearCopyTimer,
      setCopiedId,
    });
  }, [normalizedInitialCopiedId, clearCopyTimer]);

  const storeOptions = useMemo<CouponStoreOption[]>(() => {
    const seen = new Map<string, string>();
    for (const coupon of normalizedCoupons) {
      if (!seen.has(coupon.domain)) {
        seen.set(coupon.domain, coupon.storeName);
      }
    }
    return Array.from(seen.entries()).map(([domain, storeName]) => ({
      domain,
      storeName,
    }));
  }, [normalizedCoupons]);

  const effectiveSelectedDomain = useMemo(
    () => resolveEffectiveCouponDomain(selectedDomain, storeOptions),
    [selectedDomain, storeOptions]
  );

  const filteredCoupons = useMemo(() => {
    const filtered =
      effectiveSelectedDomain === 'all'
        ? normalizedCoupons
        : normalizedCoupons.filter((c) => c.domain === effectiveSelectedDomain);
    return filtered.slice(0, EXPANDED_VISIBLE_COUPONS);
  }, [normalizedCoupons, effectiveSelectedDomain]);

  const visibleCoupons = useMemo(
    () =>
      expanded
        ? filteredCoupons
        : filteredCoupons.slice(0, INITIAL_VISIBLE_COUPONS),
    [expanded, filteredCoupons]
  );
  const remainingCoupons = Math.max(
    0,
    filteredCoupons.length - visibleCoupons.length
  );
  const copiedCoupon = useMemo(
    () =>
      copiedId
        ? (normalizedCoupons.find((c) => c.id === copiedId) ?? null)
        : null,
    [copiedId, normalizedCoupons]
  );
  const statusAnnouncement = copiedCoupon
    ? t('couponsCopiedAnnouncement', {
        code: copiedCoupon.code,
        store: copiedCoupon.storeName,
      })
    : '';

  useEffect(() => {
    if (typeof onStatusMessageChange !== 'function') return;
    try {
      onStatusMessageChange(statusAnnouncement);
    } catch {
      // Isolate host callback errors so status updates never break coupon UI.
    }
  }, [onStatusMessageChange, statusAnnouncement]);

  if (normalizedCoupons.length === 0) return null;

  const handleCopy = async (coupon: LiveCouponItem) => {
    await runGuardedCouponCopy(coupon, {
      mountedRef,
      copySeqRef,
      copyInFlightRef,
      copyTimerRef,
      clearCopyTimer,
      setCopiedId,
    });
  };

  const sectionClassName = [
    styles.section,
    'mt-[24px] scroll-mt-[24px] p-[20px] sm:p-[24px]',
  ]
    .filter(Boolean)
    .join(' ');
  const gridClassName = [
    styles.grid,
    'grid grid-cols-1 gap-[12px] sm:grid-cols-2 lg:grid-cols-3',
  ]
    .filter(Boolean)
    .join(' ');
  const cardClassName = [
    styles.card,
    'flex flex-col justify-between gap-[12px] rounded-[12px] border border-border-subtle bg-elevated p-[16px]',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <Card
      id="live-coupons"
      className={sectionClassName}
      data-testid="live-coupons-section"
    >
      <div className="mb-[16px] flex flex-wrap items-end justify-between gap-[12px]">
        <div>
          <div className="rate-eyebrow mb-[6px]">{t('couponsEyebrow')}</div>
          <h2 className="mt-[0px]! mb-[4px]! text-[20px]! leading-[1.3]! font-bold! text-fg-primary!">
            {t('couponsTitle', { count: normalizedCoupons.length })}
          </h2>
          <p className="mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
            {t('couponsSubtitle')}
          </p>
        </div>

        {storeOptions.length > 1 && (
          <div
            className="flex flex-wrap gap-[8px]"
            role="group"
            aria-label={t('couponsStoreFilterAria')}
          >
            <Button
              type="button"
              size="sm"
              variant={
                effectiveSelectedDomain === 'all' ? 'primary' : 'outline'
              }
              aria-pressed={effectiveSelectedDomain === 'all'}
              className="min-h-[44px] sm:min-h-9"
              data-coupon-store="all"
              onClick={() => {
                setSelectedDomain('all');
                setExpanded(false);
              }}
            >
              {t('couponsAllStores')}
            </Button>
            {storeOptions.map((store) => (
              <Button
                key={store.domain}
                type="button"
                size="sm"
                variant={
                  effectiveSelectedDomain === store.domain
                    ? 'primary'
                    : 'outline'
                }
                aria-pressed={effectiveSelectedDomain === store.domain}
                className="min-h-[44px] gap-[6px] sm:min-h-9"
                data-coupon-store={store.domain}
                onClick={() => {
                  setSelectedDomain(store.domain);
                  setExpanded(false);
                }}
              >
                <StoreLogoIcon platform={store.domain} size="2xs" />
                <span lang={contentLang(store.storeName, locale)}>
                  {store.storeName}
                </span>
              </Button>
            ))}
          </div>
        )}
      </div>

      <div className={gridClassName}>
        {visibleCoupons.map((coupon) => {
          const isCopied = copiedId === coupon.id;
          const safeOutboundUrl = safeExternalHttpUrl(
            coupon.outboundUrl,
            MAX_OUTBOUND_URL_CODE_POINTS
          );
          return (
            <div
              key={coupon.id}
              className={cardClassName}
              data-coupon-card={coupon.id}
            >
              <div className="flex flex-col gap-[8px]">
                <div className="flex items-center justify-between gap-[8px]">
                  <StoreBadge
                    platform={coupon.domain}
                    merchantName={coupon.storeName}
                    locale={locale}
                    size="sm"
                    showSeller={false}
                  />
                  {coupon.expiresDateLabel && (
                    <span className="text-[12px] text-fg-secondary">
                      {t('couponsExpiresLabel', {
                        date: coupon.expiresDateLabel,
                      })}
                    </span>
                  )}
                </div>

                <p className="mt-[0px]! mb-[0px]! line-clamp-2 text-[13px] leading-[1.45] text-fg-primary">
                  {coupon.description}
                </p>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-[8px] border-t border-border-subtle pt-[10px]">
                <code className="rounded-[6px] border border-dashed border-border-subtle bg-surface px-[8px] py-[4px] font-mono text-[13px] font-semibold tracking-wide text-fg-primary">
                  {coupon.code}
                </code>

                <div className="flex items-center gap-[6px]">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-[44px] sm:min-h-9"
                    aria-label={
                      isCopied
                        ? t('couponsCopiedAnnouncement', {
                            code: coupon.code,
                            store: coupon.storeName,
                          })
                        : t('couponsCopyAria', {
                            code: coupon.code,
                            store: coupon.storeName,
                          })
                    }
                    data-coupon-copy-id={coupon.id}
                    onClick={() => void handleCopy(coupon)}
                  >
                    {isCopied ? t('couponsCopiedBtn') : t('couponsCopyBtn')}
                  </Button>
                  {safeOutboundUrl ? (
                    <Button
                      size="sm"
                      variant="primary"
                      className="min-h-[44px] sm:min-h-9"
                      asChild
                    >
                      <a
                        href={safeOutboundUrl}
                        target="_blank"
                        rel="noopener noreferrer nofollow sponsored"
                        aria-label={t('couponsApplyAria', {
                          code: coupon.code,
                          store: coupon.storeName,
                        })}
                      >
                        {t('couponsApplyBtn')}
                      </a>
                    </Button>
                  ) : null}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {(remainingCoupons > 0 || expanded) && (
        <div className="mt-[16px] text-center">
          <Button
            type="button"
            variant="outline"
            size="sm"
            wrap
            className="min-h-[44px] sm:min-h-9"
            data-coupon-show-more="true"
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded
              ? t('couponsShowLess')
              : t('couponsShowMore', { count: remainingCoupons })}
          </Button>
        </div>
      )}

      {typeof onStatusMessageChange !== 'function' && (
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className="sr-only"
          data-testid="live-coupons-status"
        >
          {statusAnnouncement}
        </div>
      )}
    </Card>
  );
}
