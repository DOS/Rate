'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import styles from '@/app/[locale]/merchants/[id]/merchant-profile.module.css';
import type {
  MerchantAuditTranslateFn,
  MerchantShareAuditButtonProps,
  MerchantShareAuditLabelsTuple,
} from './merchant-audit-export';

export type {
  MerchantAuditTranslateFn,
  MerchantShareAuditButtonProps,
  MerchantShareAuditLabelsTuple,
};

type MerchantAuditExportModule = typeof import('./merchant-audit-export');

export type MerchantAuditExportLoader =
  () => Promise<MerchantAuditExportModule>;

export interface RetryableMerchantAuditExportLoader {
  readonly load: MerchantAuditExportLoader;
  readonly getCached: () => MerchantAuditExportModule | null;
  readonly reset: () => void;
}

export const CLIPBOARD_WRITE_TIMEOUT_MS = 5_000;
export const COPIED_MD_RESET_DELAY_MS = 2_200;
export const COPIED_URL_RESET_DELAY_MS = 2_000;
export const OBJECT_URL_REVOKE_DELAY_MS = 1_000;

const UNSET = Symbol('unset');

export interface ClipboardWriteLike {
  readonly write?: (data: ClipboardItems) => Promise<void> | void;
  readonly writeText?: (text: string) => Promise<void> | void;
}

export interface MerchantAuditLocaleModuleLike {
  readonly merchantAuditMessages: Readonly<Record<string, string>>;
}

export interface MerchantAuditTranslatorCache {
  readonly load: (rawLocale: unknown) => Promise<MerchantAuditTranslateFn>;
  readonly getCached: (rawLocale: unknown) => MerchantAuditTranslateFn | null;
  readonly reset: () => void;
  readonly getInflightSize: () => number;
}

export interface GuardedAuditCopyController {
  readonly mountedRef: { readonly current: boolean };
  readonly seqRef: { current: number };
  readonly timerRef: { current: ReturnType<typeof setTimeout> | null };
  readonly setCopied: (copied: boolean) => void;
  readonly clearTimer: () => void;
  readonly resetDelayMs: number;
}

export interface DownloadAnchorLike {
  href: string;
  download: string;
  click: () => void;
  remove: () => void;
}

export interface DownloadDocumentLike {
  readonly createElement: (tag: 'a') => DownloadAnchorLike;
  readonly body: {
    readonly appendChild: (node: DownloadAnchorLike) => unknown;
  } | null;
}

export interface DeferredObjectUrlRevoker {
  readonly schedule: (objectUrl: string) => void;
  readonly flushAll: () => void;
  readonly pendingCount: () => number;
}

function invokeAsync<T>(fn: () => Promise<T> | T): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (err) {
    return Promise.reject(err);
  }
}

function isValidMerchantAuditExportModule(
  mod: unknown
): mod is MerchantAuditExportModule {
  if (mod === null || typeof mod !== 'object') {
    return false;
  }
  try {
    if (Array.isArray(mod)) return false;
    const rec = mod as Record<string, unknown>;
    return (
      typeof rec.createMerchantAuditTranslator === 'function' &&
      typeof rec.sanitizeMerchantAuditText === 'function' &&
      typeof rec.readSafeOwnProp === 'function' &&
      typeof rec.sanitizeMerchantDownloadSlug === 'function' &&
      typeof rec.resolvePreRenderedMerchantAuditMarkdown === 'function' &&
      typeof rec.buildMerchantAuditMarkdown === 'function' &&
      typeof rec.sanitizeMerchantAuditProfileUrl === 'function' &&
      typeof rec.buildMerchantAuditCsvBlob === 'function' &&
      typeof rec.buildMerchantAuditJson === 'function'
    );
  } catch {
    return false;
  }
}

function isValidMerchantAuditLocaleModule(
  mod: unknown
): mod is MerchantAuditLocaleModuleLike {
  if (mod === null || typeof mod !== 'object') {
    return false;
  }
  try {
    if (Array.isArray(mod)) return false;
    const messages = (mod as { merchantAuditMessages?: unknown })
      .merchantAuditMessages;
    return (
      messages !== null &&
      typeof messages === 'object' &&
      !Array.isArray(messages)
    );
  } catch {
    return false;
  }
}

/**
 * Deduplicated, retryable dynamic loader for `./merchant-audit-export`.
 * Keeps the 19.5 KB Markdown/CSV/JSON serializer out of the initial
 * `/merchants/[id]` JS bundle until the visitor interacts with an export
 * action, and clears failed chunk promises so subsequent clicks recover.
 */
export function createRetryableMerchantAuditExportLoader(
  importer: MerchantAuditExportLoader
): RetryableMerchantAuditExportLoader {
  let cachedModule: MerchantAuditExportModule | null = null;
  let inFlightPromise: Promise<MerchantAuditExportModule> | null = null;

  const load: MerchantAuditExportLoader = () => {
    if (cachedModule) return Promise.resolve(cachedModule);
    if (!inFlightPromise) {
      if (typeof importer !== 'function') {
        return Promise.reject(
          new TypeError('Invalid merchant audit export importer')
        );
      }
      let rawPromise: Promise<MerchantAuditExportModule>;
      try {
        rawPromise = Promise.resolve(importer());
      } catch (err) {
        return Promise.reject(err);
      }
      const pending = rawPromise
        .then((mod) => {
          if (!isValidMerchantAuditExportModule(mod)) {
            if (inFlightPromise === pending) {
              inFlightPromise = null;
            }
            throw new TypeError('Invalid merchant audit export module');
          }
          if (inFlightPromise === pending) {
            cachedModule = mod;
            inFlightPromise = null;
          }
          return mod;
        })
        .catch((err) => {
          if (inFlightPromise === pending) {
            inFlightPromise = null;
          }
          throw err;
        });
      inFlightPromise = pending;
    }
    return inFlightPromise;
  };

  const getCached = () => cachedModule;

  const reset = () => {
    cachedModule = null;
    inFlightPromise = null;
  };

  return { load, getCached, reset };
}

const defaultExportLoader = createRetryableMerchantAuditExportLoader(
  () => import('./merchant-audit-export')
);

type SupportedAuditLocale = 'vi' | 'en';

function normalizeAuditLocale(rawLocale: unknown): SupportedAuditLocale {
  return rawLocale === 'en' ? 'en' : 'vi';
}

function readOwnProp(obj: unknown, key: string): unknown {
  if (
    obj === null ||
    typeof obj !== 'object' ||
    key === '__proto__' ||
    key === 'constructor' ||
    key === 'prototype'
  ) {
    return undefined;
  }
  try {
    if (Array.isArray(obj)) return undefined;
    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) return undefined;
    return Object.hasOwn(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

export function normalizeMerchantShareAuditLabels(
  rawLabels: unknown
): MerchantShareAuditLabelsTuple | null {
  try {
    if (!Array.isArray(rawLabels) || rawLabels.length !== 6) {
      return null;
    }
    const snapshot: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      if (!Object.hasOwn(rawLabels, i)) {
        return null;
      }
      const item: unknown = rawLabels[i];
      if (typeof item !== 'string' || item.trim().length === 0) {
        return null;
      }
      snapshot.push(item);
    }
    return snapshot as unknown as MerchantShareAuditLabelsTuple;
  } catch {
    return null;
  }
}

export function createMerchantAuditTranslatorCache(
  exportLoader: RetryableMerchantAuditExportLoader,
  localeImporter: (
    locale: SupportedAuditLocale
  ) => Promise<MerchantAuditLocaleModuleLike>
): MerchantAuditTranslatorCache {
  const cachedTranslators = new Map<
    SupportedAuditLocale,
    MerchantAuditTranslateFn
  >();
  const inflightTranslators = new Map<
    SupportedAuditLocale,
    Promise<MerchantAuditTranslateFn>
  >();

  const load = (rawLocale: unknown): Promise<MerchantAuditTranslateFn> => {
    const locale = normalizeAuditLocale(rawLocale);
    const existing = cachedTranslators.get(locale);
    if (existing) return Promise.resolve(existing);
    const inflight = inflightTranslators.get(locale);
    if (inflight) return inflight;

    if (
      !exportLoader ||
      typeof exportLoader.load !== 'function' ||
      typeof localeImporter !== 'function'
    ) {
      return Promise.reject(
        new TypeError('Invalid merchant audit translator loader')
      );
    }

    const pending = Promise.all([
      invokeAsync(() => exportLoader.load()),
      invokeAsync(() => localeImporter(locale)),
    ])
      .then(([exportMod, localeMod]) => {
        if (
          !isValidMerchantAuditExportModule(exportMod) ||
          !isValidMerchantAuditLocaleModule(localeMod)
        ) {
          throw new TypeError('Invalid merchant audit locale module');
        }
        const fn = exportMod.createMerchantAuditTranslator(
          locale,
          localeMod.merchantAuditMessages
        );
        if (typeof fn !== 'function') {
          throw new TypeError('Invalid merchant audit translator');
        }
        if (inflightTranslators.get(locale) === pending) {
          cachedTranslators.set(locale, fn);
        }
        return fn;
      })
      .finally(() => {
        if (inflightTranslators.get(locale) === pending) {
          inflightTranslators.delete(locale);
        }
      });

    inflightTranslators.set(locale, pending);
    return pending;
  };

  const getCached = (rawLocale: unknown): MerchantAuditTranslateFn | null => {
    return cachedTranslators.get(normalizeAuditLocale(rawLocale)) ?? null;
  };

  const reset = () => {
    cachedTranslators.clear();
    inflightTranslators.clear();
  };

  const getInflightSize = () => inflightTranslators.size;

  return { load, getCached, reset, getInflightSize };
}

const defaultTranslatorCache = createMerchantAuditTranslatorCache(
  defaultExportLoader,
  (locale) =>
    locale === 'en'
      ? import('./merchant-audit-locale-en')
      : import('./merchant-audit-locale-vi')
);

function normalizeClipboardTimeoutMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return CLIPBOARD_WRITE_TIMEOUT_MS;
  }
  return Math.min(30_000, Math.max(10, Math.floor(raw)));
}

type TimeoutRaceResult<T> =
  | { readonly status: 'resolved'; readonly value: T }
  | { readonly status: 'rejected' }
  | { readonly status: 'timed_out' };

function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number
): Promise<TimeoutRaceResult<T>> {
  promise.catch(() => {
    // Absorb late rejection if timeout wins the race
  });
  if (timeoutMs <= 0) {
    return Promise.resolve({ status: 'timed_out' });
  }
  return new Promise<TimeoutRaceResult<T>>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (result: TimeoutRaceResult<T>) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        try {
          clearTimeout(timer);
        } catch {
          // Ignore timer cleanup errors
        }
        timer = null;
      }
      resolve(result);
    };

    try {
      timer = setTimeout(() => {
        timer = null;
        finish({ status: 'timed_out' });
      }, timeoutMs);
    } catch {
      finish({ status: 'timed_out' });
      return;
    }

    promise.then(
      (value) => finish({ status: 'resolved', value }),
      () => finish({ status: 'rejected' })
    );
  });
}

function readSafeClipboardMethods(clipboard: unknown): {
  readonly writeFn: ClipboardWriteLike['write'] | undefined;
  readonly writeTextFn: ClipboardWriteLike['writeText'] | undefined;
} {
  if (!clipboard || typeof clipboard !== 'object') {
    return { writeFn: undefined, writeTextFn: undefined };
  }
  let writeFn: ClipboardWriteLike['write'] | undefined;
  let writeTextFn: ClipboardWriteLike['writeText'] | undefined;
  try {
    const candidate = (clipboard as ClipboardWriteLike).write;
    if (typeof candidate === 'function') {
      writeFn = candidate;
    }
  } catch {
    writeFn = undefined;
  }
  try {
    const candidate = (clipboard as ClipboardWriteLike).writeText;
    if (typeof candidate === 'function') {
      writeTextFn = candidate;
    }
  } catch {
    writeTextFn = undefined;
  }
  return { writeFn, writeTextFn };
}

function readSafeClipboardItemCtor(): typeof ClipboardItem | null {
  try {
    return typeof ClipboardItem === 'function' ? ClipboardItem : null;
  } catch {
    return null;
  }
}

export function readSafeClipboard(
  navOverride: unknown = UNSET
): ClipboardWriteLike | null {
  try {
    const nav =
      navOverride === UNSET
        ? typeof navigator !== 'undefined'
          ? navigator
          : undefined
        : navOverride;
    if (!nav || typeof nav !== 'object') return null;
    const clipboard = (nav as { clipboard?: unknown }).clipboard;
    if (!clipboard || typeof clipboard !== 'object') return null;
    return clipboard as ClipboardWriteLike;
  } catch {
    return null;
  }
}

function hasClipboardWriteCapability(clipboard: ClipboardWriteLike): boolean {
  const { writeFn, writeTextFn } = readSafeClipboardMethods(clipboard);
  return typeof writeTextFn === 'function' || typeof writeFn === 'function';
}

export function readSafeRuntimeProfileUrl(
  winOverride: unknown = UNSET
): string | null {
  try {
    const win =
      winOverride === UNSET
        ? typeof window !== 'undefined'
          ? window
          : undefined
        : winOverride;
    if (!win || typeof win !== 'object') return null;
    const loc = (win as { location?: unknown }).location;
    if (!loc || typeof loc !== 'object') return null;
    const origin = (loc as { origin?: unknown }).origin;
    const pathname = (loc as { pathname?: unknown }).pathname;
    if (typeof origin !== 'string' || typeof pathname !== 'string') {
      return null;
    }
    if (!origin || origin === 'null') {
      return pathname.startsWith('/') ? pathname : null;
    }
    return `${origin}${pathname}`;
  } catch {
    return null;
  }
}

export async function writeLazyTextToClipboard(
  clipboard: ClipboardWriteLike,
  textPromise: Promise<string>,
  timeoutMs = CLIPBOARD_WRITE_TIMEOUT_MS
): Promise<boolean> {
  const safeTextPromise = Promise.resolve(textPromise);
  safeTextPromise.catch(() => {
    // Prevent unhandledRejection when clipboard.write fails without fallback or times out
  });

  const { writeFn, writeTextFn } = readSafeClipboardMethods(clipboard);
  const safeTimeoutMs = normalizeClipboardTimeoutMs(timeoutMs);
  const deadline = Date.now() + safeTimeoutMs;
  const ClipboardItemCtor = readSafeClipboardItemCtor();

  if (ClipboardItemCtor !== null && typeof writeFn === 'function') {
    const blobPromise = safeTextPromise.then((text) => {
      if (typeof text !== 'string' || !text) throw new Error('empty');
      return new Blob([text], { type: 'text/plain' });
    });
    blobPromise.catch(() => {
      // Prevent unhandledRejection if ClipboardItem or clipboard.write discards blobPromise
    });

    let writePromise: Promise<unknown> | null = null;
    try {
      // Invoke clipboard.write synchronously with a Promise-backed Blob so
      // Safari/iOS WebKit preserves transient user activation across lazy
      // serializer/locale chunk fetches on a cold first tap.
      writePromise = Promise.resolve(
        writeFn.call(clipboard, [
          new ClipboardItemCtor({
            'text/plain': blobPromise,
          }),
        ])
      );
    } catch {
      writePromise = null;
    }

    if (writePromise !== null) {
      const writeResult = await raceWithTimeout(
        writePromise,
        Math.max(1, deadline - Date.now())
      );
      if (writeResult.status === 'resolved') return true;
      if (writeResult.status === 'timed_out') return false;
    }
  }

  if (typeof writeTextFn !== 'function') return false;

  const remainingForText = deadline - Date.now();
  if (remainingForText <= 0) return false;
  const textResult = await raceWithTimeout(safeTextPromise, remainingForText);
  if (
    textResult.status !== 'resolved' ||
    typeof textResult.value !== 'string' ||
    !textResult.value
  ) {
    return false;
  }

  const remainingForWrite = deadline - Date.now();
  if (remainingForWrite <= 0) return false;
  let writeTextPromise: Promise<unknown>;
  try {
    writeTextPromise = Promise.resolve(
      writeTextFn.call(clipboard, textResult.value)
    );
  } catch {
    return false;
  }
  const writeTextResult = await raceWithTimeout(
    writeTextPromise,
    remainingForWrite
  );
  return writeTextResult.status === 'resolved';
}

export async function writeSyncTextToClipboard(
  clipboard: ClipboardWriteLike,
  text: string,
  timeoutMs = CLIPBOARD_WRITE_TIMEOUT_MS
): Promise<boolean> {
  if (typeof text !== 'string' || !text) return false;
  const { writeFn, writeTextFn } = readSafeClipboardMethods(clipboard);
  const safeTimeoutMs = normalizeClipboardTimeoutMs(timeoutMs);

  if (typeof writeTextFn === 'function') {
    let writeTextPromise: Promise<unknown>;
    try {
      writeTextPromise = Promise.resolve(writeTextFn.call(clipboard, text));
    } catch {
      return false;
    }
    const res = await raceWithTimeout(writeTextPromise, safeTimeoutMs);
    return res.status === 'resolved';
  }

  const ClipboardItemCtor = readSafeClipboardItemCtor();
  if (ClipboardItemCtor !== null && typeof writeFn === 'function') {
    let writePromise: Promise<unknown>;
    try {
      writePromise = Promise.resolve(
        writeFn.call(clipboard, [
          new ClipboardItemCtor({
            'text/plain': new Blob([text], { type: 'text/plain' }),
          }),
        ])
      );
    } catch {
      return false;
    }
    const res = await raceWithTimeout(writePromise, safeTimeoutMs);
    return res.status === 'resolved';
  }

  return false;
}

export async function runGuardedAuditCopy(
  performCopy: () => Promise<boolean>,
  controller: GuardedAuditCopyController
): Promise<boolean> {
  const seq = controller.seqRef.current + 1;
  controller.seqRef.current = seq;
  let copied = false;
  try {
    copied = (await performCopy()) === true;
  } catch {
    copied = false;
  }
  if (!controller.mountedRef.current || controller.seqRef.current !== seq) {
    return false;
  }
  if (!copied) {
    controller.clearTimer();
    controller.setCopied(false);
    return false;
  }
  controller.setCopied(true);
  controller.clearTimer();
  controller.timerRef.current = setTimeout(() => {
    controller.timerRef.current = null;
    if (controller.mountedRef.current && controller.seqRef.current === seq) {
      controller.setCopied(false);
    }
  }, controller.resetDelayMs);
  return true;
}

export function serializeMerchantAuditJson(payload: unknown): string | null {
  try {
    const serialized = JSON.stringify(payload, null, 2);
    return typeof serialized === 'string' ? serialized : null;
  } catch {
    return null;
  }
}

export function createDeferredObjectUrlRevoker(options?: {
  readonly delayMs?: number;
  readonly revokeObjectURL?: (objectUrl: string) => void;
}): DeferredObjectUrlRevoker {
  const pending = new Map<ReturnType<typeof setTimeout>, string>();
  const delayMs =
    typeof options?.delayMs === 'number' &&
    Number.isFinite(options.delayMs) &&
    options.delayMs >= 0
      ? Math.min(60_000, Math.floor(options.delayMs))
      : OBJECT_URL_REVOKE_DELAY_MS;

  const revokeNow = (objectUrl: string) => {
    try {
      if (options?.revokeObjectURL) {
        options.revokeObjectURL(objectUrl);
      } else if (
        typeof URL !== 'undefined' &&
        typeof URL.revokeObjectURL === 'function'
      ) {
        URL.revokeObjectURL(objectUrl);
      }
    } catch {
      // Ignore revoke errors
    }
  };

  const schedule = (objectUrl: string) => {
    if (typeof objectUrl !== 'string' || !objectUrl) return;
    try {
      let fired = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      timer = setTimeout(() => {
        fired = true;
        if (timer !== null) pending.delete(timer);
        revokeNow(objectUrl);
      }, delayMs);
      if (!fired) {
        pending.set(timer, objectUrl);
      }
    } catch {
      revokeNow(objectUrl);
    }
  };

  const flushAll = () => {
    for (const [timer, objectUrl] of pending.entries()) {
      try {
        clearTimeout(timer);
      } catch {
        // Ignore timer cleanup errors
      }
      revokeNow(objectUrl);
    }
    pending.clear();
  };

  const pendingCount = () => pending.size;

  return { schedule, flushAll, pendingCount };
}

export function triggerBlobDownload(
  blob: Blob,
  filename: string,
  options?: {
    readonly document?: DownloadDocumentLike;
    readonly createObjectURL?: (blob: Blob) => string;
    readonly revokeObjectURL?: (objectUrl: string) => void;
    readonly revoker?: DeferredObjectUrlRevoker;
  }
): boolean {
  let doc: DownloadDocumentLike | undefined;
  try {
    doc =
      options?.document ??
      (typeof document !== 'undefined'
        ? (document as unknown as DownloadDocumentLike)
        : undefined);
  } catch {
    return false;
  }
  if (!doc || !doc.body || typeof doc.createElement !== 'function') {
    return false;
  }
  let createUrl: ((b: Blob) => string) | null = null;
  try {
    createUrl =
      options?.createObjectURL ??
      (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? (b: Blob) => URL.createObjectURL(b)
        : null);
  } catch {
    return false;
  }
  if (!createUrl) return false;

  let objectUrl: string | null = null;
  let anchor: DownloadAnchorLike | null = null;
  let appended = false;
  let scheduledDeferredRevoke = false;
  try {
    objectUrl = createUrl(blob);
    if (typeof objectUrl !== 'string' || !objectUrl) return false;
    anchor = doc.createElement('a');
    anchor.href = objectUrl;
    anchor.download = filename;
    doc.body.appendChild(anchor);
    appended = true;
    anchor.click();
    if (options?.revoker) {
      options.revoker.schedule(objectUrl);
      scheduledDeferredRevoke = true;
    }
    return true;
  } catch {
    return false;
  } finally {
    if (anchor && appended) {
      try {
        anchor.remove();
      } catch {
        // Ignore DOM removal errors
      }
    }
    if (objectUrl && !scheduledDeferredRevoke) {
      try {
        if (options?.revokeObjectURL) {
          options.revokeObjectURL(objectUrl);
        } else if (
          typeof URL !== 'undefined' &&
          typeof URL.revokeObjectURL === 'function'
        ) {
          URL.revokeObjectURL(objectUrl);
        }
      } catch {
        // Ignore revoke errors
      }
    }
  }
}

function buildDownloadFileBase(
  exportMod: MerchantAuditExportModule,
  auditProps: MerchantShareAuditButtonProps
): string {
  const safePlatform = exportMod.sanitizeMerchantAuditText(
    exportMod.readSafeOwnProp(auditProps, 'platform'),
    'shopee',
    32
  );
  const safeShopId = exportMod.sanitizeMerchantAuditText(
    exportMod.readSafeOwnProp(auditProps, 'platformShopId'),
    'shop',
    80
  );
  return `rate-merchant-${exportMod.sanitizeMerchantDownloadSlug(safePlatform, 'platform')}-${exportMod.sanitizeMerchantDownloadSlug(safeShopId, 'shop')}`;
}

function MerchantShareAuditButtonCore({
  auditProps,
  labels,
  translateMarkdown,
}: {
  readonly auditProps: MerchantShareAuditButtonProps;
  readonly labels: MerchantShareAuditLabelsTuple;
  readonly translateMarkdown?: MerchantAuditTranslateFn;
}) {
  const [copiedMd, setCopiedMd] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const mountedRef = useRef(true);
  const copiedMdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedUrlTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedMdSeqRef = useRef(0);
  const copiedUrlSeqRef = useRef(0);
  const objectUrlRevokerRef = useRef<DeferredObjectUrlRevoker | null>(null);

  const clearCopiedMdTimer = () => {
    if (copiedMdTimerRef.current !== null) {
      clearTimeout(copiedMdTimerRef.current);
      copiedMdTimerRef.current = null;
    }
  };

  const clearCopiedUrlTimer = () => {
    if (copiedUrlTimerRef.current !== null) {
      clearTimeout(copiedUrlTimerRef.current);
      copiedUrlTimerRef.current = null;
    }
  };

  const getObjectUrlRevoker = () => {
    if (!objectUrlRevokerRef.current) {
      objectUrlRevokerRef.current = createDeferredObjectUrlRevoker();
    }
    return objectUrlRevokerRef.current;
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copiedMdSeqRef.current += 1;
      copiedUrlSeqRef.current += 1;
      clearCopiedMdTimer();
      clearCopiedUrlTimer();
      objectUrlRevokerRef.current?.flushAll();
    };
  }, []);

  const preloadAuditExport = () => {
    void defaultExportLoader.load().catch(() => {
      // Retry on click if background preload fails
    });
  };

  const preloadMarkdownLocale = () => {
    preloadAuditExport();
    if (translateMarkdown) return;
    const preRendered = readOwnProp(auditProps, 'preRenderedMarkdown');
    if (typeof preRendered === 'string' && preRendered.trim().length > 0) {
      return;
    }
    const loc = readOwnProp(auditProps, 'locale');
    void defaultTranslatorCache.load(loc).catch(() => {
      // Retry on click if background preload fails
    });
  };

  const handleCopyMerchantMarkdown = async () => {
    if (typeof window === 'undefined') return;
    await runGuardedAuditCopy(
      async () => {
        const clipboard = readSafeClipboard();
        if (!clipboard || !hasClipboardWriteCapability(clipboard)) {
          return false;
        }
        const runtimeUrl = readSafeRuntimeProfileUrl() ?? '';
        const preRendered = readOwnProp(auditProps, 'preRenderedMarkdown');
        const hasPreRendered =
          typeof preRendered === 'string' && preRendered.trim().length > 0;
        const cachedExport = defaultExportLoader.getCached();
        let syncMd = '';

        if (cachedExport) {
          if (hasPreRendered) {
            syncMd = cachedExport.resolvePreRenderedMerchantAuditMarkdown(
              preRendered,
              runtimeUrl
            );
          } else if (typeof translateMarkdown === 'function') {
            syncMd = cachedExport.buildMerchantAuditMarkdown(
              auditProps,
              translateMarkdown,
              runtimeUrl
            );
          } else {
            const locale = normalizeAuditLocale(
              readOwnProp(auditProps, 'locale')
            );
            const cached = defaultTranslatorCache.getCached(locale);
            if (cached) {
              syncMd = cachedExport.buildMerchantAuditMarkdown(
                auditProps,
                cached,
                runtimeUrl
              );
            }
          }
        }

        return syncMd
          ? writeSyncTextToClipboard(clipboard, syncMd)
          : writeLazyTextToClipboard(
              clipboard,
              (async () => {
                const exportMod = await defaultExportLoader.load();
                if (hasPreRendered) {
                  return exportMod.resolvePreRenderedMerchantAuditMarkdown(
                    preRendered,
                    runtimeUrl
                  );
                }
                if (typeof translateMarkdown === 'function') {
                  return exportMod.buildMerchantAuditMarkdown(
                    auditProps,
                    translateMarkdown,
                    runtimeUrl
                  );
                }
                const locale = normalizeAuditLocale(
                  readOwnProp(auditProps, 'locale')
                );
                const fn = await defaultTranslatorCache.load(locale);
                return exportMod.buildMerchantAuditMarkdown(
                  auditProps,
                  fn,
                  runtimeUrl
                );
              })()
            );
      },
      {
        mountedRef,
        seqRef: copiedMdSeqRef,
        timerRef: copiedMdTimerRef,
        setCopied: setCopiedMd,
        clearTimer: clearCopiedMdTimer,
        resetDelayMs: COPIED_MD_RESET_DELAY_MS,
      }
    );
  };

  const handleCopyMerchantUrl = async () => {
    if (typeof window === 'undefined') return;
    await runGuardedAuditCopy(
      async () => {
        const clipboard = readSafeClipboard();
        if (!clipboard || !hasClipboardWriteCapability(clipboard)) {
          return false;
        }
        const rawUrl = readSafeRuntimeProfileUrl();
        if (!rawUrl) return false;
        const cachedExport = defaultExportLoader.getCached();
        return cachedExport
          ? writeSyncTextToClipboard(
              clipboard,
              cachedExport.sanitizeMerchantAuditProfileUrl(rawUrl)
            )
          : writeLazyTextToClipboard(
              clipboard,
              defaultExportLoader
                .load()
                .then((exportMod) =>
                  exportMod.sanitizeMerchantAuditProfileUrl(rawUrl)
                )
            );
      },
      {
        mountedRef,
        seqRef: copiedUrlSeqRef,
        timerRef: copiedUrlTimerRef,
        setCopied: setCopiedUrl,
        clearTimer: clearCopiedUrlTimer,
        resetDelayMs: COPIED_URL_RESET_DELAY_MS,
      }
    );
  };

  const handleDownloadMerchantCsv = async () => {
    if (typeof window === 'undefined') return;
    try {
      const exportMod = await defaultExportLoader.load();
      if (!mountedRef.current) return;
      const downloadFileBase = buildDownloadFileBase(exportMod, auditProps);
      const blob = exportMod.buildMerchantAuditCsvBlob(auditProps);
      triggerBlobDownload(blob, `${downloadFileBase}.csv`, {
        revoker: getObjectUrlRevoker(),
      });
    } catch {
      // Ignore chunk load or browser download / Blob API errors
    }
  };

  const handleDownloadMerchantJson = async () => {
    if (typeof window === 'undefined') return;
    try {
      const exportMod = await defaultExportLoader.load();
      if (!mountedRef.current) return;
      const downloadFileBase = buildDownloadFileBase(exportMod, auditProps);
      const payload = exportMod.buildMerchantAuditJson(auditProps);
      const serialized = serializeMerchantAuditJson(payload);
      if (typeof serialized !== 'string') return;
      const blob = new Blob([serialized], {
        type: 'application/json;charset=utf-8;',
      });
      triggerBlobDownload(blob, `${downloadFileBase}.json`, {
        revoker: getObjectUrlRevoker(),
      });
    } catch {
      // Ignore chunk load or browser download / Blob API errors
    }
  };

  return (
    <div className={styles.shareBar}>
      <button
        type="button"
        data-slot="button"
        data-v="p"
        onPointerEnter={preloadMarkdownLocale}
        onTouchStart={preloadMarkdownLocale}
        onFocus={preloadMarkdownLocale}
        onClick={() => void handleCopyMerchantMarkdown()}
        title={labels[0]}
      >
        {copiedMd ? labels[2] : labels[1]}
      </button>
      <button
        type="button"
        data-slot="button"
        data-v="o"
        onPointerEnter={preloadAuditExport}
        onTouchStart={preloadAuditExport}
        onFocus={preloadAuditExport}
        onClick={() => void handleDownloadMerchantCsv()}
        data-testid="merchant-export-csv-btn"
      >
        CSV
      </button>
      <button
        type="button"
        data-slot="button"
        data-v="o"
        onPointerEnter={preloadAuditExport}
        onTouchStart={preloadAuditExport}
        onFocus={preloadAuditExport}
        onClick={() => void handleDownloadMerchantJson()}
        data-testid="merchant-export-json-btn"
      >
        JSON
      </button>
      <button
        type="button"
        data-slot="button"
        data-v="o"
        onPointerEnter={preloadAuditExport}
        onTouchStart={preloadAuditExport}
        onFocus={preloadAuditExport}
        onClick={() => void handleCopyMerchantUrl()}
        title={labels[3]}
      >
        {copiedUrl ? labels[5] : labels[4]}
      </button>
    </div>
  );
}

function MerchantShareAuditButtonWithIntl(
  props: MerchantShareAuditButtonProps
) {
  const t = useTranslations('merchants');
  const labels: MerchantShareAuditLabelsTuple = [
    t('shareBtnTitle'),
    t('shareCopyMd'),
    t('shareCopiedMd'),
    t('shareCopyUrlTitle'),
    t('shareCopyUrl'),
    t('shareCopiedUrl'),
  ];
  return (
    <MerchantShareAuditButtonCore
      auditProps={props}
      labels={labels}
      translateMarkdown={(key, values) => t(key, values)}
    />
  );
}

export default function MerchantShareAuditButton(
  props: MerchantShareAuditButtonProps
) {
  const rawLabels = readOwnProp(props, 'labels');
  const normalizedLabels = normalizeMerchantShareAuditLabels(rawLabels);
  const preRenderedMarkdown = readOwnProp(props, 'preRenderedMarkdown');
  const locale = readOwnProp(props, 'locale');
  const hasMarkdownSource =
    (typeof preRenderedMarkdown === 'string' &&
      preRenderedMarkdown.trim().length > 0) ||
    (typeof locale === 'string' && locale.trim().length > 0);
  if (normalizedLabels !== null && hasMarkdownSource) {
    return (
      <MerchantShareAuditButtonCore
        auditProps={props}
        labels={normalizedLabels}
      />
    );
  }
  return <MerchantShareAuditButtonWithIntl {...props} />;
}
