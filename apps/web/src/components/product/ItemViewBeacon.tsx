'use client';

import { useEffect } from 'react';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';

export const ITEM_VIEW_BEACON_ENDPOINT = '/api/v1/rate/telemetry/item-view';
export const ITEM_VIEW_SESSION_KEY_PREFIX = 'rate:item-view:v1:';
const MAX_IN_MEMORY_SEEN_ITEMS = 256;
const IDLE_CALLBACK_TIMEOUT_MS = 1_500;
const FALLBACK_TIMER_DELAY_MS = 350;

const ITEM_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALL_ZEROS_HEX_RE = /^0+$/;
const CANONICAL_SLUG_SHAPE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const inMemorySeenItems = new Set<string>();

export interface ItemViewBeaconProps {
  readonly itemId?: string | null;
  readonly categorySlug?: string | null;
}

export interface NormalizedItemViewInput {
  readonly itemId: string;
  readonly categorySlug: string;
}

export interface ItemViewStorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
}

export type ItemViewFetchLike = (
  input: string,
  init: RequestInit
) => PromiseLike<unknown>;

export interface ItemViewDispatchEnv {
  readonly storage?: ItemViewStorageLike | null;
  readonly memorySeen?: Set<string>;
  readonly maxMemoryEntries?: number;
  readonly fetchImpl?: ItemViewFetchLike | null;
  readonly isAutomated?: boolean;
}

export function isAutomatedBrowserEnvironment(): boolean {
  if (typeof navigator === 'undefined' || navigator === null) {
    return false;
  }
  try {
    return navigator.webdriver === true;
  } catch {
    return false;
  }
}

export interface IdleSchedulerWindowLike {
  readonly requestIdleCallback?: (
    callback: () => void,
    options?: { timeout?: number }
  ) => number;
  readonly cancelIdleCallback?: (handle: number) => void;
  readonly setTimeout: (
    callback: () => void,
    delayMs: number
  ) => ReturnType<typeof globalThis.setTimeout>;
  readonly clearTimeout: (
    handle: ReturnType<typeof globalThis.setTimeout>
  ) => void;
}

export interface VisibilityDocumentLike {
  readonly visibilityState?: string;
  readonly prerendering?: boolean;
  addEventListener: (
    type: string,
    listener: () => void,
    options?: AddEventListenerOptions | boolean
  ) => void;
  removeEventListener: (
    type: string,
    listener: () => void,
    options?: EventListenerOptions | boolean
  ) => void;
}

export function normalizeItemViewBeaconInput(
  rawItemId: unknown,
  rawCategorySlug: unknown
): NormalizedItemViewInput | null {
  if (typeof rawItemId !== 'string' || typeof rawCategorySlug !== 'string') {
    return null;
  }
  const itemId = rawItemId.trim().toLowerCase();
  if (
    !ITEM_UUID_RE.test(itemId) ||
    ALL_ZEROS_HEX_RE.test(itemId.replace(/-/g, ''))
  ) {
    return null;
  }
  const categorySlug = rawCategorySlug.trim().toLowerCase();
  if (
    categorySlug.length === 0 ||
    categorySlug.length > 64 ||
    !CANONICAL_SLUG_SHAPE_RE.test(categorySlug)
  ) {
    return null;
  }
  return { itemId, categorySlug };
}

export function buildItemViewSessionKey(itemId: string): string {
  return `${ITEM_VIEW_SESSION_KEY_PREFIX}${itemId}`;
}

function recordInBoundedMemorySet(
  seen: Set<string>,
  itemId: string,
  maxEntries: number
): void {
  if (seen.has(itemId)) {
    seen.delete(itemId);
  } else {
    while (seen.size >= maxEntries) {
      const oldest = seen.keys().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
  }
  seen.add(itemId);
}

function resolveDefaultSessionStorage(): ItemViewStorageLike | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function resolveDefaultFetch(): ItemViewFetchLike | null {
  if (typeof globalThis.fetch !== 'function') return null;
  return (url, init) =>
    globalThis.fetch(url, {
      ...init,
      redirect: 'error',
    });
}

/**
 * Fires `POST /api/v1/rate/telemetry/item-view` at most once per tab session
 * for a given `itemId`. Returns `true` when a beacon request was dispatched,
 * or `false` when skipped due to invalid input, session deduplication, or
 * missing runtime `fetch`.
 */
export function dispatchItemViewBeaconOnce(
  rawItemId: unknown,
  rawCategorySlug: unknown,
  env?: ItemViewDispatchEnv
): boolean {
  const isAutomated =
    env && typeof env.isAutomated === 'boolean'
      ? env.isAutomated
      : isAutomatedBrowserEnvironment();
  if (isAutomated) {
    return false;
  }

  const normalized = normalizeItemViewBeaconInput(rawItemId, rawCategorySlug);
  if (!normalized) {
    return false;
  }

  const seen = env?.memorySeen ?? inMemorySeenItems;
  const maxEntries =
    typeof env?.maxMemoryEntries === 'number' && env.maxMemoryEntries > 0
      ? Math.trunc(env.maxMemoryEntries)
      : MAX_IN_MEMORY_SEEN_ITEMS;

  if (seen.has(normalized.itemId)) {
    return false;
  }

  const storage =
    env && 'storage' in env
      ? (env.storage ?? null)
      : resolveDefaultSessionStorage();
  const sessionKey = buildItemViewSessionKey(normalized.itemId);

  if (storage) {
    try {
      if (storage.getItem(sessionKey) !== null) {
        recordInBoundedMemorySet(seen, normalized.itemId, maxEntries);
        return false;
      }
    } catch {
      // Private browsing or blocked Web Storage: fall back to in-memory set.
    }
  }

  const fetchImpl =
    env && 'fetchImpl' in env ? (env.fetchImpl ?? null) : resolveDefaultFetch();
  if (!fetchImpl) {
    return false;
  }

  let pending: PromiseLike<unknown>;
  try {
    pending = fetchImpl(ITEM_VIEW_BEACON_ENDPOINT, {
      method: 'POST',
      keepalive: true,
      credentials: 'same-origin',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        itemId: normalized.itemId,
        categorySlug: normalized.categorySlug,
      }),
    });
  } catch {
    return false;
  }

  recordInBoundedMemorySet(seen, normalized.itemId, maxEntries);
  if (storage) {
    try {
      storage.setItem(sessionKey, '1');
    } catch {
      // Ignore storage quota or SecurityError after in-memory mark.
    }
  }

  void Promise.resolve(pending)
    .then((res) => {
      cancelUnreadResponseBody(
        res as { body?: { cancel?: () => unknown } | null } | null | undefined
      );
    })
    .catch(() => undefined);
  return true;
}

/**
 * Schedules a non-blocking idle callback once the document is visible and not
 * prerendering, returning a cleanup function that cancels pending timers and
 * listeners on unmount.
 */
export function scheduleIdleItemViewBeacon(
  onFire: () => void,
  win: IdleSchedulerWindowLike,
  doc?: VisibilityDocumentLike | null
): () => void {
  let cancelled = false;
  let idleHandle: number | null = null;
  let timerHandle: ReturnType<typeof globalThis.setTimeout> | null = null;
  let waitingForVisible = false;
  let waitingForPrerenderExit = false;

  const runScheduledCallback = () => {
    if (cancelled) return;
    if (doc?.prerendering === true || doc?.visibilityState === 'hidden') {
      maybeStartWhenVisible();
      return;
    }
    onFire();
  };

  const scheduleIdle = () => {
    if (cancelled) return;
    if (typeof win.requestIdleCallback === 'function') {
      idleHandle = win.requestIdleCallback(
        () => {
          idleHandle = null;
          runScheduledCallback();
        },
        { timeout: IDLE_CALLBACK_TIMEOUT_MS }
      );
      return;
    }
    timerHandle = win.setTimeout(() => {
      timerHandle = null;
      runScheduledCallback();
    }, FALLBACK_TIMER_DELAY_MS);
  };

  const maybeStartWhenVisible = () => {
    if (cancelled) return;
    if (doc?.prerendering === true) {
      if (!waitingForPrerenderExit) {
        waitingForPrerenderExit = true;
        doc.addEventListener('prerenderingchange', onPrerenderChange);
      }
      return;
    }
    if (doc?.visibilityState === 'hidden') {
      if (!waitingForVisible) {
        waitingForVisible = true;
        doc.addEventListener('visibilitychange', onVisibilityChange);
      }
      return;
    }
    scheduleIdle();
  };

  function onPrerenderChange() {
    if (doc && waitingForPrerenderExit) {
      waitingForPrerenderExit = false;
      doc.removeEventListener('prerenderingchange', onPrerenderChange);
    }
    maybeStartWhenVisible();
  }

  function onVisibilityChange() {
    if (!doc || doc.visibilityState === 'hidden') return;
    if (waitingForVisible) {
      waitingForVisible = false;
      doc.removeEventListener('visibilitychange', onVisibilityChange);
    }
    maybeStartWhenVisible();
  }

  maybeStartWhenVisible();

  return () => {
    cancelled = true;
    if (idleHandle !== null && typeof win.cancelIdleCallback === 'function') {
      win.cancelIdleCallback(idleHandle);
      idleHandle = null;
    }
    if (timerHandle !== null) {
      win.clearTimeout(timerHandle);
      timerHandle = null;
    }
    if (doc && waitingForVisible) {
      waitingForVisible = false;
      doc.removeEventListener('visibilitychange', onVisibilityChange);
    }
    if (doc && waitingForPrerenderExit) {
      waitingForPrerenderExit = false;
      doc.removeEventListener('prerenderingchange', onPrerenderChange);
    }
  };
}

/**
 * Zero-CLS, zero-DOM-node client view beacon mounted on canonical item detail
 * pages. Defers execution until post-hydration browser idle time.
 */
export default function ItemViewBeacon({
  itemId,
  categorySlug,
}: ItemViewBeaconProps) {
  useEffect(() => {
    const normalized = normalizeItemViewBeaconInput(itemId, categorySlug);
    if (
      !normalized ||
      typeof window === 'undefined' ||
      isAutomatedBrowserEnvironment()
    ) {
      return;
    }
    return scheduleIdleItemViewBeacon(
      () => {
        dispatchItemViewBeaconOnce(normalized.itemId, normalized.categorySlug);
      },
      window,
      typeof document !== 'undefined' ? document : null
    );
  }, [itemId, categorySlug]);

  return null;
}

ItemViewBeacon.displayName = 'ItemViewBeacon';
