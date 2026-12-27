'use client';

import { useEffect } from 'react';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
} from '@/lib/client-guards';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';

export const ITEM_VIEW_BEACON_ENDPOINT = '/api/v1/rate/telemetry/item-view';
export const ITEM_VIEW_SESSION_KEY_PREFIX = 'rate:item-view:v1:';
export const ITEM_VIEW_FETCH_TIMEOUT_MS = 8_000;
const MIN_FETCH_TIMEOUT_MS = 100;
const MAX_FETCH_TIMEOUT_MS = 30_000;
const MAX_IN_MEMORY_SEEN_ITEMS = 256;
const MIN_MEMORY_SEEN_ENTRIES = 1;
const MAX_MEMORY_SEEN_ENTRIES = 10_000;
const MAX_RAW_INPUT_LENGTH = 128;
const IDLE_CALLBACK_TIMEOUT_MS = 1_500;
const FALLBACK_TIMER_DELAY_MS = 350;
const MAX_PROTO_CHAIN_DEPTH = 16;

const ITEM_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALL_ZEROS_HEX_RE = /^0+$/;
const CANONICAL_SLUG_SHAPE_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ASCII_EDGE_SPACES_RE = /^ +| +$/g;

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
  readonly timeoutMs?: number;
}

interface EnvPropertyLookup {
  readonly present: boolean;
  readonly value: unknown;
  readonly threw: boolean;
}

function readOwnEnvProperty(
  env: Record<string, unknown>,
  key: string
): EnvPropertyLookup {
  let present = false;
  try {
    present = Object.hasOwn(env, key);
  } catch {
    return { present: false, value: undefined, threw: true };
  }
  if (!present) {
    return { present: false, value: undefined, threw: false };
  }
  try {
    return { present: true, value: env[key], threw: false };
  } catch {
    return { present: true, value: undefined, threw: true };
  }
}

function hasNonObjectProtoProperty(target: object, key: string): boolean {
  let current: object | null = target;
  for (
    let depth = 0;
    current !== null && depth < MAX_PROTO_CHAIN_DEPTH;
    depth += 1
  ) {
    if (current === Object.prototype) {
      return false;
    }
    if (Object.hasOwn(current, key)) {
      return true;
    }
    current = Object.getPrototypeOf(current) as object | null;
  }
  return false;
}

function readSafeProp(target: unknown, key: string): unknown {
  if (
    target === null ||
    (typeof target !== 'object' && typeof target !== 'function')
  ) {
    return undefined;
  }
  if (isPlainRecord(target)) {
    try {
      return Object.hasOwn(target, key) ? target[key] : undefined;
    } catch {
      return undefined;
    }
  }
  try {
    if (!hasNonObjectProtoProperty(target, key)) {
      return undefined;
    }
    return (target as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function readSafeMethod(
  target: unknown,
  key: string
): ((...args: never[]) => unknown) | null {
  const prop = readSafeProp(target, key);
  return typeof prop === 'function'
    ? (prop as (...args: never[]) => unknown)
    : null;
}

function isSafeStringSet(value: unknown): value is Set<string> {
  try {
    return value instanceof Set;
  } catch {
    return false;
  }
}

function resolveMaxMemoryEntries(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return MAX_IN_MEMORY_SEEN_ITEMS;
  }
  const truncated = Math.trunc(raw);
  if (truncated < MIN_MEMORY_SEEN_ENTRIES) {
    return MIN_MEMORY_SEEN_ENTRIES;
  }
  return Math.min(truncated, MAX_MEMORY_SEEN_ENTRIES);
}

function resolveFetchTimeoutMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return ITEM_VIEW_FETCH_TIMEOUT_MS;
  }
  const truncated = Math.trunc(raw);
  if (truncated < MIN_FETCH_TIMEOUT_MS) {
    return MIN_FETCH_TIMEOUT_MS;
  }
  return Math.min(truncated, MAX_FETCH_TIMEOUT_MS);
}

export function isAutomatedBrowserEnvironment(): boolean {
  let nav: unknown;
  try {
    nav = typeof navigator === 'undefined' ? null : navigator;
  } catch {
    return false;
  }
  if (nav === null || (typeof nav !== 'object' && typeof nav !== 'function')) {
    return false;
  }
  try {
    return readSafeProp(nav, 'webdriver') === true;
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
  if (
    rawItemId.length === 0 ||
    rawItemId.length > MAX_RAW_INPUT_LENGTH ||
    rawCategorySlug.length === 0 ||
    rawCategorySlug.length > MAX_RAW_INPUT_LENGTH
  ) {
    return null;
  }
  if (
    HAS_CONTROL_CHAR_RE.test(rawItemId) ||
    HAS_LONE_SURROGATE_RE.test(rawItemId) ||
    HAS_CONTROL_CHAR_RE.test(rawCategorySlug) ||
    HAS_LONE_SURROGATE_RE.test(rawCategorySlug)
  ) {
    return null;
  }

  const itemId = rawItemId.replace(ASCII_EDGE_SPACES_RE, '').toLowerCase();
  if (
    !ITEM_UUID_RE.test(itemId) ||
    ALL_ZEROS_HEX_RE.test(itemId.replace(/-/g, ''))
  ) {
    return null;
  }
  const categorySlug = rawCategorySlug
    .replace(ASCII_EDGE_SPACES_RE, '')
    .toLowerCase();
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

function safeSetHas(seen: Set<string>, itemId: string): boolean {
  try {
    return seen.has(itemId);
  } catch {
    return false;
  }
}

function recordInBoundedMemorySet(
  seen: Set<string>,
  itemId: string,
  maxEntries: number
): void {
  try {
    if (seen.has(itemId)) {
      seen.delete(itemId);
    } else {
      while (seen.size >= maxEntries) {
        const oldest = seen.keys().next().value;
        if (oldest === undefined) break;
        const sizeBefore = seen.size;
        seen.delete(oldest);
        if (seen.size >= sizeBefore) break;
      }
    }
    seen.add(itemId);
  } catch {
    // Ignore errors from custom or broken Set subclasses.
  }
}

function resolveDefaultSessionStorage(): unknown {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function resolveDefaultFetch(): ItemViewFetchLike | null {
  try {
    if (typeof globalThis.fetch !== 'function') return null;
  } catch {
    return null;
  }
  return (url, init) =>
    globalThis.fetch(url, {
      ...init,
      redirect: 'error',
    });
}

function readStorageItemSafe(storage: unknown, key: string): unknown {
  const getItem = readSafeMethod(storage, 'getItem');
  if (!getItem) {
    return null;
  }
  try {
    return (getItem as (this: unknown, k: string) => unknown).call(
      storage,
      key
    );
  } catch {
    // Private browsing or blocked Web Storage: fall back to in-memory set.
    return null;
  }
}

function writeStorageItemSafe(
  storage: unknown,
  key: string,
  value: string
): void {
  const setItem = readSafeMethod(storage, 'setItem');
  if (!setItem) {
    return;
  }
  try {
    (setItem as (this: unknown, k: string, v: string) => unknown).call(
      storage,
      key,
      value
    );
  } catch {
    // Ignore storage quota or SecurityError after in-memory mark.
  }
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
  const safeEnv = isPlainRecord(env) ? env : null;

  const automatedProp = safeEnv
    ? readOwnEnvProperty(safeEnv, 'isAutomated')
    : null;
  const isAutomated =
    automatedProp &&
    automatedProp.present &&
    !automatedProp.threw &&
    typeof automatedProp.value === 'boolean'
      ? automatedProp.value
      : isAutomatedBrowserEnvironment();
  if (isAutomated) {
    return false;
  }

  const normalized = normalizeItemViewBeaconInput(rawItemId, rawCategorySlug);
  if (!normalized) {
    return false;
  }

  const memorySeenProp = safeEnv
    ? readOwnEnvProperty(safeEnv, 'memorySeen')
    : null;
  const seen =
    memorySeenProp &&
    memorySeenProp.present &&
    !memorySeenProp.threw &&
    isSafeStringSet(memorySeenProp.value)
      ? memorySeenProp.value
      : inMemorySeenItems;

  const maxEntriesProp = safeEnv
    ? readOwnEnvProperty(safeEnv, 'maxMemoryEntries')
    : null;
  const maxEntries =
    maxEntriesProp && maxEntriesProp.present && !maxEntriesProp.threw
      ? resolveMaxMemoryEntries(maxEntriesProp.value)
      : MAX_IN_MEMORY_SEEN_ITEMS;

  if (safeSetHas(seen, normalized.itemId)) {
    return false;
  }

  const storageProp = safeEnv ? readOwnEnvProperty(safeEnv, 'storage') : null;
  const storage =
    storageProp && storageProp.present
      ? storageProp.threw
        ? null
        : (storageProp.value ?? null)
      : resolveDefaultSessionStorage();
  const sessionKey = buildItemViewSessionKey(normalized.itemId);

  if (storage !== null) {
    const existing = readStorageItemSafe(storage, sessionKey);
    if (existing !== null && existing !== undefined) {
      recordInBoundedMemorySet(seen, normalized.itemId, maxEntries);
      return false;
    }
  }

  const fetchImplProp = safeEnv
    ? readOwnEnvProperty(safeEnv, 'fetchImpl')
    : null;
  const fetchImpl: ItemViewFetchLike | null =
    fetchImplProp && fetchImplProp.present
      ? !fetchImplProp.threw && typeof fetchImplProp.value === 'function'
        ? (fetchImplProp.value as ItemViewFetchLike)
        : null
      : resolveDefaultFetch();
  if (!fetchImpl) {
    return false;
  }

  const timeoutProp = safeEnv ? readOwnEnvProperty(safeEnv, 'timeoutMs') : null;
  const timeoutMs =
    timeoutProp && timeoutProp.present && !timeoutProp.threw
      ? resolveFetchTimeoutMs(timeoutProp.value)
      : ITEM_VIEW_FETCH_TIMEOUT_MS;

  let controller: AbortController | null = null;
  let signal: AbortSignal | undefined;
  try {
    if (typeof globalThis.AbortController === 'function') {
      const candidate = new globalThis.AbortController();
      if (candidate && typeof candidate.abort === 'function') {
        controller = candidate;
        signal = candidate.signal;
      }
    }
  } catch {
    controller = null;
    signal = undefined;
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
      ...(signal ? { signal } : {}),
    });
  } catch {
    return false;
  }

  recordInBoundedMemorySet(seen, normalized.itemId, maxEntries);
  if (storage !== null) {
    writeStorageItemSafe(storage, sessionKey, '1');
  }

  let abortTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  const clearAbortTimer = (): void => {
    if (abortTimer === null) return;
    const handle = abortTimer;
    abortTimer = null;
    try {
      if (typeof globalThis.clearTimeout === 'function') {
        globalThis.clearTimeout(handle);
      }
    } catch {
      // Ignore clearTimeout errors on custom timer environments.
    }
  };

  if (controller !== null) {
    const activeController = controller;
    try {
      if (typeof globalThis.setTimeout === 'function') {
        abortTimer = globalThis.setTimeout(() => {
          abortTimer = null;
          try {
            activeController.abort();
          } catch {
            // Ignore abort errors on custom or already-aborted controllers.
          }
        }, timeoutMs);
      }
    } catch {
      abortTimer = null;
    }
  }

  try {
    void Promise.resolve(pending)
      .then((res) => {
        try {
          cancelUnreadResponseBody(
            res as
              { body?: { cancel?: () => unknown } | null } | null | undefined
          );
        } catch {
          // Ignore unread response cleanup failures.
        }
      })
      .catch(() => undefined)
      .finally(() => {
        clearAbortTimer();
      });
  } catch {
    clearAbortTimer();
  }
  return true;
}

function readDocumentPrerendering(doc: unknown): boolean {
  return readSafeProp(doc, 'prerendering') === true;
}

function readDocumentVisibilityState(doc: unknown): string | undefined {
  const value = readSafeProp(doc, 'visibilityState');
  return typeof value === 'string' ? value : undefined;
}

function safeAddEventListener(
  doc: unknown,
  type: string,
  listener: () => void
): boolean {
  const addEventListener = readSafeMethod(doc, 'addEventListener');
  if (!addEventListener) {
    return false;
  }
  try {
    (
      addEventListener as (
        this: unknown,
        eventType: string,
        fn: () => void
      ) => unknown
    ).call(doc, type, listener);
    return true;
  } catch {
    return false;
  }
}

function safeRemoveEventListener(
  doc: unknown,
  type: string,
  listener: () => void
): void {
  const removeEventListener = readSafeMethod(doc, 'removeEventListener');
  if (!removeEventListener) {
    return;
  }
  try {
    (
      removeEventListener as (
        this: unknown,
        eventType: string,
        fn: () => void
      ) => unknown
    ).call(doc, type, listener);
  } catch {
    // Ignore removeEventListener failures during teardown.
  }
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
  if (
    typeof onFire !== 'function' ||
    win === null ||
    (typeof win !== 'object' && typeof win !== 'function')
  ) {
    return () => undefined;
  }

  const safeDoc =
    doc !== null &&
    doc !== undefined &&
    (typeof doc === 'object' || typeof doc === 'function')
      ? doc
      : null;

  let cancelled = false;
  let fired = false;
  let idleHandle: number | null = null;
  let timerHandle: ReturnType<typeof globalThis.setTimeout> | null = null;
  let waitingForVisible = false;
  let waitingForPrerenderExit = false;

  const detachListeners = (): void => {
    if (waitingForVisible) {
      waitingForVisible = false;
      safeRemoveEventListener(safeDoc, 'visibilitychange', onVisibilityChange);
    }
    if (waitingForPrerenderExit) {
      waitingForPrerenderExit = false;
      safeRemoveEventListener(safeDoc, 'prerenderingchange', onPrerenderChange);
    }
  };

  const runScheduledCallback = (): void => {
    if (cancelled || fired) return;
    if (
      readDocumentPrerendering(safeDoc) ||
      readDocumentVisibilityState(safeDoc) === 'hidden'
    ) {
      maybeStartWhenVisible();
      return;
    }
    fired = true;
    detachListeners();
    try {
      onFire();
    } catch {
      // Never let telemetry callback failures escape idle scheduling.
    }
  };

  const scheduleIdle = (): void => {
    if (cancelled || fired || idleHandle !== null || timerHandle !== null) {
      return;
    }
    const requestIdle = readSafeMethod(win, 'requestIdleCallback');
    if (requestIdle) {
      let ranSync = false;
      try {
        const handle = (
          requestIdle as (
            this: unknown,
            callback: () => void,
            options?: { timeout?: number }
          ) => number
        ).call(
          win,
          () => {
            ranSync = true;
            idleHandle = null;
            runScheduledCallback();
          },
          { timeout: IDLE_CALLBACK_TIMEOUT_MS }
        );
        if (
          !ranSync &&
          !cancelled &&
          !fired &&
          handle !== null &&
          handle !== undefined
        ) {
          idleHandle = handle;
        }
        return;
      } catch {
        if (ranSync || cancelled || fired) {
          return;
        }
        // Fall back to setTimeout when requestIdleCallback throws.
      }
    }

    const scheduleTimeout = readSafeMethod(win, 'setTimeout');
    if (!scheduleTimeout) {
      return;
    }
    let ranSync = false;
    try {
      const handle = (
        scheduleTimeout as (
          this: unknown,
          callback: () => void,
          delayMs: number
        ) => ReturnType<typeof globalThis.setTimeout>
      ).call(
        win,
        () => {
          ranSync = true;
          timerHandle = null;
          runScheduledCallback();
        },
        FALLBACK_TIMER_DELAY_MS
      );
      if (
        !ranSync &&
        !cancelled &&
        !fired &&
        handle !== null &&
        handle !== undefined
      ) {
        timerHandle = handle;
      }
    } catch {
      timerHandle = null;
    }
  };

  const maybeStartWhenVisible = (): void => {
    if (cancelled || fired) return;
    if (readDocumentPrerendering(safeDoc)) {
      if (!waitingForPrerenderExit) {
        if (
          safeAddEventListener(safeDoc, 'prerenderingchange', onPrerenderChange)
        ) {
          waitingForPrerenderExit = true;
        }
      }
      return;
    }
    if (readDocumentVisibilityState(safeDoc) === 'hidden') {
      if (!waitingForVisible) {
        if (
          safeAddEventListener(safeDoc, 'visibilitychange', onVisibilityChange)
        ) {
          waitingForVisible = true;
        }
      }
      return;
    }
    scheduleIdle();
  };

  function onPrerenderChange() {
    if (waitingForPrerenderExit) {
      waitingForPrerenderExit = false;
      safeRemoveEventListener(safeDoc, 'prerenderingchange', onPrerenderChange);
    }
    if (cancelled || fired) return;
    maybeStartWhenVisible();
  }

  function onVisibilityChange() {
    if (cancelled || fired) {
      if (waitingForVisible) {
        waitingForVisible = false;
        safeRemoveEventListener(
          safeDoc,
          'visibilitychange',
          onVisibilityChange
        );
      }
      return;
    }
    if (!safeDoc || readDocumentVisibilityState(safeDoc) === 'hidden') return;
    if (waitingForVisible) {
      waitingForVisible = false;
      safeRemoveEventListener(safeDoc, 'visibilitychange', onVisibilityChange);
    }
    maybeStartWhenVisible();
  }

  maybeStartWhenVisible();

  return () => {
    cancelled = true;
    if (idleHandle !== null) {
      const handle = idleHandle;
      idleHandle = null;
      const cancelIdle = readSafeMethod(win, 'cancelIdleCallback');
      if (cancelIdle) {
        try {
          (cancelIdle as (this: unknown, id: number) => unknown).call(
            win,
            handle
          );
        } catch {
          // Ignore cancelIdleCallback errors during teardown.
        }
      }
    }
    if (timerHandle !== null) {
      const handle = timerHandle;
      timerHandle = null;
      const clearTimer = readSafeMethod(win, 'clearTimeout');
      if (clearTimer) {
        try {
          (
            clearTimer as (
              this: unknown,
              id: ReturnType<typeof globalThis.setTimeout>
            ) => unknown
          ).call(win, handle);
        } catch {
          // Ignore clearTimeout errors during teardown.
        }
      }
    }
    detachListeners();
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
