'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentType,
} from 'react';
import styles from '@/app/[locale]/merchants/[id]/merchant-profile.module.css';
import {
  CONTROL_CHARS_RE,
  normalizeZero,
  sanitizeInlineText,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import type { BaitPriceReportDialogLoaderProps } from './BaitPriceReportDialogLoader';

export const MAX_BAIT_REPORT_SEARCH_LENGTH = 4_096;
export const MAX_BAIT_REPORT_PRICE_VND = 10_000_000_000;
export const MAX_BAIT_REPORT_MERCHANT_ID_LENGTH = 128;
export const MAX_BAIT_REPORT_MERCHANT_NAME_LENGTH = 200;
export const MAX_BAIT_REPORT_BUTTON_LABEL_LENGTH = 200;

const MAX_BAIT_REPORT_SEARCH_CAP_LIMIT = 16_384;
const MAX_BAIT_REPORT_QUERY_PARAM_LENGTH = 256;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRICE_DIGITS_REGEX = /^\d{1,11}$/;
const EN_LOCALE_TAG_REGEX = /^en(?:[-_][a-z]{2,3})?$/;
const UNSET = Symbol('unset');
const REACT_MEMO_TYPE = Symbol.for('react.memo');
const REACT_FORWARD_REF_TYPE = Symbol.for('react.forward_ref');

export type BaitReportLocale = 'vi' | 'en';
export type DialogLoaderComponent =
  ComponentType<BaitPriceReportDialogLoaderProps>;
export type BaitDialogLoaderImporter = () => Promise<unknown>;

export interface RetryableBaitDialogLoader {
  readonly load: () => Promise<DialogLoaderComponent>;
  readonly getCached: () => DialogLoaderComponent | null;
  readonly reset: () => void;
  readonly hasInflight: () => boolean;
}

export interface BaitReportDeepLinkParams {
  readonly open: true;
  readonly productId: string | null;
  readonly listedPriceVnd: number | null;
}

export interface SafeWindowSearchLike {
  readonly location?: {
    readonly search?: unknown;
  } | null;
}

export interface FocusableTriggerButtonLike {
  readonly isConnected?: unknown;
  readonly focus?: () => void;
}

export interface SafeFocusRestoreOptions {
  readonly isMounted?: () => boolean;
  readonly scheduleMicrotask?: unknown;
}

export interface MerchantBaitReportButtonProps {
  readonly merchantId: string;
  readonly merchantName: string;
  readonly buttonLabel: string;
  readonly locale: string;
}

function normalizeMaxSearchLength(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 1) {
    return Math.min(MAX_BAIT_REPORT_SEARCH_CAP_LIMIT, Math.floor(raw));
  }
  return MAX_BAIT_REPORT_SEARCH_LENGTH;
}

export function sanitizeBaitReportMerchantId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const bounded = sliceUtf16Safe(raw, MAX_BAIT_REPORT_MERCHANT_ID_LENGTH * 4);
  const cleaned = stripLoneSurrogates(bounded)
    .replace(CONTROL_CHARS_RE, '')
    .trim();
  return sliceUtf16Safe(cleaned, MAX_BAIT_REPORT_MERCHANT_ID_LENGTH).trim();
}

export function sanitizeBaitReportMerchantName(raw: unknown): string {
  return sanitizeInlineText(raw, MAX_BAIT_REPORT_MERCHANT_NAME_LENGTH, true);
}

export function sanitizeBaitReportButtonLabel(raw: unknown): string {
  return sanitizeInlineText(raw, MAX_BAIT_REPORT_BUTTON_LABEL_LENGTH, true);
}

export function normalizeBaitReportLocale(raw: unknown): BaitReportLocale {
  if (typeof raw !== 'string') return 'vi';
  const cleaned = sanitizeInlineText(raw, 32, true).toLowerCase();
  return EN_LOCALE_TAG_REGEX.test(cleaned) ? 'en' : 'vi';
}

export function readSafeWindowSearch(
  winOverride: unknown = UNSET,
  maxLength: number = MAX_BAIT_REPORT_SEARCH_LENGTH
): string | null {
  const limit = normalizeMaxSearchLength(maxLength);
  try {
    const win =
      winOverride === UNSET
        ? typeof window !== 'undefined'
          ? window
          : undefined
        : winOverride;
    if (win === null || typeof win !== 'object') {
      return null;
    }
    const loc = (win as SafeWindowSearchLike).location;
    if (loc === null || typeof loc !== 'object') {
      return null;
    }
    const search = loc.search;
    if (
      typeof search !== 'string' ||
      search.length === 0 ||
      search.length > limit
    ) {
      return null;
    }
    return search;
  } catch {
    return null;
  }
}

export function sanitizeBaitReportProductId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (raw.length === 0 || raw.length > MAX_BAIT_REPORT_QUERY_PARAM_LENGTH) {
    return null;
  }
  const cleaned = stripLoneSurrogates(raw).replace(CONTROL_CHARS_RE, '').trim();
  return UUID_REGEX.test(cleaned) ? cleaned : null;
}

export function sanitizeBaitReportPriceVnd(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  if (raw.length === 0 || raw.length > MAX_BAIT_REPORT_QUERY_PARAM_LENGTH) {
    return null;
  }
  const cleaned = stripLoneSurrogates(raw).replace(CONTROL_CHARS_RE, '').trim();
  if (!PRICE_DIGITS_REGEX.test(cleaned)) {
    return null;
  }
  const parsed = Number.parseInt(cleaned, 10);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed <= 0 ||
    parsed > MAX_BAIT_REPORT_PRICE_VND
  ) {
    return null;
  }
  return normalizeZero(parsed);
}

export function parseBaitReportDeepLink(
  rawSearch: unknown,
  options?: { readonly maxSearchLength?: number }
): BaitReportDeepLinkParams | null {
  if (typeof rawSearch !== 'string') return null;

  let requestedMaxLength: unknown;
  try {
    requestedMaxLength = options?.maxSearchLength;
  } catch {
    requestedMaxLength = undefined;
  }
  const limit = normalizeMaxSearchLength(requestedMaxLength);
  if (rawSearch.length === 0 || rawSearch.length > limit) {
    return null;
  }

  const cleanSearch = stripLoneSurrogates(rawSearch);
  try {
    if (typeof URLSearchParams !== 'function') {
      return null;
    }
    const params = new URLSearchParams(cleanSearch);
    if (params.get('report_bait') !== '1') {
      return null;
    }
    const productId = sanitizeBaitReportProductId(params.get('product'));
    const listedPriceVnd = sanitizeBaitReportPriceVnd(params.get('price'));
    return {
      open: true,
      productId,
      listedPriceVnd,
    };
  } catch {
    return null;
  }
}

export function focusSafeTriggerButton(
  button: unknown,
  isMounted?: () => boolean
): boolean {
  if (typeof isMounted === 'function') {
    try {
      if (!isMounted()) return false;
    } catch {
      return false;
    }
  }
  if (button === null || typeof button !== 'object') {
    return false;
  }
  try {
    const candidate = button as FocusableTriggerButtonLike;
    if (candidate.isConnected !== true) {
      return false;
    }
    const focusFn = candidate.focus;
    if (typeof focusFn !== 'function') {
      return false;
    }
    focusFn.call(candidate);
    return true;
  } catch {
    return false;
  }
}

export function scheduleSafeFocusRestore(
  getButton: () => unknown,
  options?: SafeFocusRestoreOptions
): boolean {
  let isMountedFn: (() => boolean) | undefined;
  let hasCustomScheduler = false;
  let customScheduler: unknown;
  try {
    if (
      options !== null &&
      options !== undefined &&
      typeof options === 'object'
    ) {
      if (typeof options.isMounted === 'function') {
        isMountedFn = options.isMounted;
      }
      if (Object.hasOwn(options, 'scheduleMicrotask')) {
        hasCustomScheduler = true;
        customScheduler = options.scheduleMicrotask;
      }
    }
  } catch {
    return false;
  }

  if (isMountedFn) {
    try {
      if (!isMountedFn()) return false;
    } catch {
      return false;
    }
  }

  const runFocus = () => {
    try {
      if (isMountedFn) {
        try {
          if (!isMountedFn()) return;
        } catch {
          return;
        }
      }
      let target: unknown;
      try {
        target = typeof getButton === 'function' ? getButton() : getButton;
      } catch {
        return;
      }
      focusSafeTriggerButton(target, isMountedFn);
    } catch {
      // Never surface an unhandled microtask exception
    }
  };

  if (hasCustomScheduler) {
    if (typeof customScheduler !== 'function') {
      return false;
    }
    try {
      (customScheduler as (callback: () => void) => void)(runFocus);
      return true;
    } catch {
      return false;
    }
  }

  try {
    if (typeof queueMicrotask !== 'function') {
      return false;
    }
    queueMicrotask(runFocus);
    return true;
  } catch {
    return false;
  }
}

export function isValidDialogLoaderComponent(
  value: unknown
): value is DialogLoaderComponent {
  if (typeof value === 'function') {
    return true;
  }
  if (value === null || typeof value !== 'object') {
    return false;
  }
  try {
    if (Array.isArray(value)) return false;
    const record = value as {
      readonly $$typeof?: unknown;
      readonly type?: unknown;
      readonly render?: unknown;
    };
    const tag = record.$$typeof;
    if (tag === REACT_FORWARD_REF_TYPE) {
      return typeof record.render === 'function';
    }
    if (tag === REACT_MEMO_TYPE) {
      const inner = record.type;
      if (typeof inner === 'function') return true;
      if (inner !== null && typeof inner === 'object') {
        const innerRecord = inner as {
          readonly $$typeof?: unknown;
          readonly render?: unknown;
        };
        return (
          innerRecord.$$typeof === REACT_FORWARD_REF_TYPE &&
          typeof innerRecord.render === 'function'
        );
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function extractValidDialogLoader(
  mod: unknown
): DialogLoaderComponent | null {
  if (mod === null || typeof mod !== 'object') {
    return null;
  }
  try {
    if (Array.isArray(mod)) return null;
    if (!Object.hasOwn(mod, 'default')) return null;
    const candidate = (mod as { readonly default?: unknown }).default;
    return isValidDialogLoaderComponent(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

export function createRetryableBaitDialogLoader(
  importer: BaitDialogLoaderImporter
): RetryableBaitDialogLoader {
  let cachedComponent: DialogLoaderComponent | null = null;
  let inFlightPromise: Promise<DialogLoaderComponent> | null = null;
  let generation = 0;

  const load = (): Promise<DialogLoaderComponent> => {
    if (cachedComponent !== null) {
      return Promise.resolve(cachedComponent);
    }
    if (inFlightPromise !== null) {
      return inFlightPromise;
    }
    if (typeof importer !== 'function') {
      return Promise.reject(
        new TypeError('Invalid bait dialog loader importer')
      );
    }

    const loadGen = generation;
    let rawPromise: Promise<unknown>;
    try {
      rawPromise = Promise.resolve(importer());
    } catch (err) {
      return Promise.reject(err);
    }

    const pending = rawPromise
      .then((mod) => {
        const loader = extractValidDialogLoader(mod);
        if (!loader) {
          if (inFlightPromise === pending) {
            inFlightPromise = null;
          }
          throw new TypeError('Invalid bait dialog loader module');
        }
        if (generation === loadGen && inFlightPromise === pending) {
          cachedComponent = loader;
          inFlightPromise = null;
        }
        return loader;
      })
      .catch((err) => {
        if (inFlightPromise === pending) {
          inFlightPromise = null;
        }
        throw err;
      });

    inFlightPromise = pending;
    return pending;
  };

  const getCached = (): DialogLoaderComponent | null => cachedComponent;

  const reset = (): void => {
    generation += 1;
    cachedComponent = null;
    inFlightPromise = null;
  };

  const hasInflight = (): boolean => inFlightPromise !== null;

  return { load, getCached, reset, hasInflight };
}

const defaultDialogLoader = createRetryableBaitDialogLoader(
  () => import('./BaitPriceReportDialogLoader')
);

/**
 * Lightweight client trigger for `/merchants/[id]` `#mer-reviews`. Renders only
 * the button on initial paint (zero dialog JS and zero `baitReport` i18n payload
 * in SSR HTML) and dynamically loads the modal chunk on click or `?report_bait=1`
 * deep-link with graceful retryable error handling (DOS/Rate#3741).
 */
export default function MerchantBaitReportButton({
  merchantId,
  merchantName,
  buttonLabel,
  locale,
}: MerchantBaitReportButtonProps) {
  const safeMerchantId = sanitizeBaitReportMerchantId(merchantId);
  const safeMerchantName = sanitizeBaitReportMerchantName(merchantName);
  const safeButtonLabel = sanitizeBaitReportButtonLabel(buttonLabel);
  const safeLocale = normalizeBaitReportLocale(locale);

  const [dialogState, setDialogState] = useState<{
    open: boolean;
    productId: string | null;
    listedPriceVnd: number | null;
  }>({ open: false, productId: null, listedPriceVnd: null });
  const [DialogLoader, setDialogLoader] =
    useState<DialogLoaderComponent | null>(() =>
      defaultDialogLoader.getCached()
    );
  const triggerButtonRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const search = readSafeWindowSearch();
    if (!search) return;
    const parsed = parseBaitReportDeepLink(search);
    if (!parsed) return;
    setDialogState({
      open: true,
      productId: parsed.productId,
      listedPriceVnd: parsed.listedPriceVnd,
    });
  }, []);

  const handleClose = useCallback(() => {
    if (!mountedRef.current) return;
    setDialogState((prev) => (prev.open ? { ...prev, open: false } : prev));
    scheduleSafeFocusRestore(() => triggerButtonRef.current, {
      isMounted: () => mountedRef.current,
    });
  }, []);

  useEffect(() => {
    if (!dialogState.open || DialogLoader) return;
    let cancelled = false;
    void defaultDialogLoader
      .load()
      .then((loader) => {
        if (!cancelled && mountedRef.current) {
          setDialogLoader(() => loader);
        }
      })
      .catch(() => {
        if (!cancelled && mountedRef.current) {
          handleClose();
        }
      });
    return () => {
      cancelled = true;
    };
  }, [dialogState.open, DialogLoader, handleClose]);

  return (
    <>
      <button
        ref={triggerButtonRef}
        type="button"
        aria-busy={dialogState.open && !DialogLoader ? true : undefined}
        onClick={() =>
          setDialogState((prev) => (prev.open ? prev : { ...prev, open: true }))
        }
        data-testid="merchant-report-bait-btn"
        className={styles.baitBtn}
      >
        {safeButtonLabel}
      </button>

      {dialogState.open && DialogLoader && (
        <DialogLoader
          locale={safeLocale}
          merchantId={safeMerchantId}
          merchantName={safeMerchantName}
          productId={dialogState.productId}
          listedPriceVnd={dialogState.listedPriceVnd}
          onClose={handleClose}
        />
      )}
    </>
  );
}
