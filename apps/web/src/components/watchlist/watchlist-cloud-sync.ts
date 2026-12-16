'use client';

import { jsonWriteHeaders } from '@/lib/auth/access-token';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import {
  isCanonicalCategorySlug,
  isNonRetailCategoryOrEntity,
} from '@/lib/rate-domain-shell';
import { isSizeRequiredAnswer } from '@/lib/watchlist-sizes';
import {
  sanitizeWatchlistSlug,
  sanitizeWatchlistTargetPrice,
} from './watchlist-store';

const SESSION_COOKIE_RE =
  /(?:^|;\s*)sb-[a-z0-9_-]{1,64}-auth-token(?:\.\d{1,3})?=[^;\s]/i;
const MAX_COOKIE_LENGTH = 16_384;
const VALID_ALERT_SLUG_RE = /^[a-zA-Z0-9._-]{1,120}$/;

const inFlightCloudSyncControllers = new Map<string, AbortController>();

export function hasWatchlistSessionCookie(cookieSource?: unknown): boolean {
  if (
    typeof cookieSource !== 'string' ||
    cookieSource.length === 0 ||
    cookieSource.length > MAX_COOKIE_LENGTH
  ) {
    return false;
  }
  return SESSION_COOKIE_RE.test(cookieSource);
}

function isNonRetailCategoryPath(categoryPath: unknown): boolean {
  if (typeof categoryPath !== 'string' || !categoryPath) return false;
  const firstSegment = categoryPath
    .trim()
    .replace(/^\/+/, '')
    .split('/')[0]
    ?.toLowerCase();
  if (!firstSegment || !isCanonicalCategorySlug(firstSegment)) return false;
  return isNonRetailCategoryOrEntity(firstSegment);
}

function normalizeAlertLocale(rawLocale: unknown): 'vi' | 'en' | 'cs' {
  if (typeof rawLocale !== 'string') return 'vi';
  const base = rawLocale.trim().toLowerCase().split('-')[0];
  if (base === 'en' || base === 'cs' || base === 'vi') return base;
  return 'vi';
}

/**
 * Aborts any in-flight `/api/v1/rate/watchlist` sync for `slug` so an immediate
 * Unwatch/Remove action or newer target update cannot create a stale cloud alert.
 */
export function cancelWatchlistAlertCloudSync(slug: unknown): void {
  const safeSlug = sanitizeWatchlistSlug(slug);
  if (!safeSlug) return;
  const slugKey = safeSlug.toLowerCase();
  const controller = inFlightCloudSyncControllers.get(slugKey);
  if (controller) {
    inFlightCloudSyncControllers.delete(slugKey);
    controller.abort();
  }
}

export interface SyncWatchlistAlertOptions {
  readonly slug: unknown;
  readonly targetPrice: unknown;
  readonly fallbackBasePrice?: unknown;
  readonly currency?: string | null;
  readonly categoryPath?: string | null;
  readonly locale?: string | null;
  readonly signal?: AbortSignal;
  readonly hasSession?: () => boolean;
  readonly getHeaders?: () => Promise<Record<string, string> | null>;
  readonly fetchImpl?: typeof fetch;
}

export interface SyncWatchlistAlertResult {
  readonly synced: boolean;
  readonly sizeRequired: boolean;
  readonly status: number | null;
}

const NOT_SYNCED_RESULT: SyncWatchlistAlertResult = {
  synced: false,
  sizeRequired: false,
  status: null,
};

/**
 * Persists a local price-watch entry to `/api/v1/rate/watchlist` whenever the
 * visitor holds a Supabase session cookie. Signed-out visitors and non-retail
 * place/organization entities return immediately without loading the Supabase
 * browser client or sending a network request (#4176).
 */
export async function syncWatchlistAlertToCloudIfSignedIn(
  options: SyncWatchlistAlertOptions
): Promise<SyncWatchlistAlertResult> {
  let slugKey = '';
  let controller: AbortController | null = null;
  let detachParentSignal: (() => void) | null = null;
  try {
    const safeSlug = sanitizeWatchlistSlug(options.slug);
    if (!safeSlug || !VALID_ALERT_SLUG_RE.test(safeSlug)) {
      return NOT_SYNCED_RESULT;
    }
    if (isNonRetailCategoryPath(options.categoryPath)) {
      return NOT_SYNCED_RESULT;
    }
    const cleanTarget = sanitizeWatchlistTargetPrice(
      options.targetPrice,
      options.fallbackBasePrice,
      options.currency
    );
    if (!Number.isFinite(cleanTarget) || cleanTarget <= 0) {
      return NOT_SYNCED_RESULT;
    }

    const signedIn = options.hasSession
      ? Boolean(options.hasSession())
      : typeof document !== 'undefined' &&
        hasWatchlistSessionCookie(document.cookie);
    if (!signedIn || options.signal?.aborted) {
      return NOT_SYNCED_RESULT;
    }

    slugKey = safeSlug.toLowerCase();
    const prior = inFlightCloudSyncControllers.get(slugKey);
    if (prior) {
      inFlightCloudSyncControllers.delete(slugKey);
      prior.abort();
    }
    controller = new AbortController();
    const activeController = controller;
    inFlightCloudSyncControllers.set(slugKey, activeController);
    if (options.signal) {
      const parentSignal = options.signal;
      const onParentAbort = () => activeController.abort();
      if (parentSignal.aborted) {
        activeController.abort();
        return NOT_SYNCED_RESULT;
      }
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
      detachParentSignal = () =>
        parentSignal.removeEventListener('abort', onParentAbort);
    }

    const headers = await (options.getHeaders ?? jsonWriteHeaders)();
    if (!headers || activeController.signal.aborted) {
      return NOT_SYNCED_RESULT;
    }

    const fetchFn = options.fetchImpl ?? fetch;
    const res = await fetchFn('/api/v1/rate/watchlist', {
      method: 'POST',
      headers,
      redirect: 'error',
      signal: activeController.signal,
      body: JSON.stringify({
        slug: safeSlug,
        targetPrice: cleanTarget,
        locale: normalizeAlertLocale(options.locale),
      }),
    });

    if (activeController.signal.aborted) {
      cancelUnreadResponseBody(res);
      return NOT_SYNCED_RESULT;
    }

    if (res.ok) {
      cancelUnreadResponseBody(res);
      return {
        synced: true,
        sizeRequired: false,
        status: res.status,
      };
    }

    if (res.status === 422) {
      const payload: unknown = await res.json().catch(() => null);
      if (activeController.signal.aborted) {
        return NOT_SYNCED_RESULT;
      }
      return {
        synced: false,
        sizeRequired: isSizeRequiredAnswer(res.status, payload),
        status: 422,
      };
    }

    cancelUnreadResponseBody(res);
    return {
      synced: false,
      sizeRequired: false,
      status: res.status,
    };
  } catch {
    return NOT_SYNCED_RESULT;
  } finally {
    detachParentSignal?.();
    if (
      slugKey &&
      controller &&
      inFlightCloudSyncControllers.get(slugKey) === controller
    ) {
      inFlightCloudSyncControllers.delete(slugKey);
    }
  }
}
