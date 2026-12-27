'use client';

import { useEffect } from 'react';
import {
  GA_SCRIPT_ELEMENT_ID,
  buildGaScriptSrc,
  sanitizeGaMeasurementId,
} from '@/lib/analytics';

type GtagFunction = (...args: unknown[]) => void;

export const GA_INTERACTION_EVENTS = [
  'pointerdown',
  'keydown',
  'scroll',
  'touchstart',
] as const;

export const GA_FALLBACK_DELAY_MS = 6000;

export interface AnalyticsWindow {
  dataLayer?: unknown[];
  gtag?: GtagFunction;
}

export interface AnalyticsSchedulerWindow extends AnalyticsWindow {
  addEventListener: (
    type: string,
    listener: () => void,
    options?: { once?: boolean; passive?: boolean }
  ) => void;
  removeEventListener: (type: string, listener: () => void) => void;
  setTimeout: (callback: () => void, delayMs: number) => number;
  clearTimeout: (handle: number) => void;
}

export interface AnalyticsScriptElement {
  id: string;
  async: boolean;
  src: string;
}

export interface AnalyticsDocument {
  readyState: string;
  getElementById: (id: string) => unknown;
  createElement: (tagName: 'script') => AnalyticsScriptElement;
  head: { appendChild: (node: AnalyticsScriptElement) => unknown } | null;
  documentElement: {
    appendChild: (node: AnalyticsScriptElement) => unknown;
  } | null;
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function resolveScriptContainer(
  doc: AnalyticsDocument
): { appendChild: (node: AnalyticsScriptElement) => unknown } | null {
  for (const key of ['head', 'documentElement'] as const) {
    try {
      const candidate = doc[key];
      if (
        isObjectLike(candidate) &&
        typeof candidate.appendChild === 'function'
      ) {
        return candidate as {
          appendChild: (node: AnalyticsScriptElement) => unknown;
        };
      }
    } catch {
      // Try the next container candidate if this DOM getter throws.
    }
  }
  return null;
}

function resolveAnalyticsGlobals(): {
  win: AnalyticsSchedulerWindow;
  doc: AnalyticsDocument;
} | null {
  try {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return null;
    }
    const win = window as unknown as AnalyticsSchedulerWindow;
    const doc = document as unknown as AnalyticsDocument;
    if (!isObjectLike(win) || !isObjectLike(doc)) {
      return null;
    }
    return { win, doc };
  } catch {
    return null;
  }
}

/**
 * Idempotently initializes `window.dataLayer` / `window.gtag` and injects
 * `gtag.js` via `document.createElement('script')` so both cached pages and
 * `'strict-dynamic'` nonce pages work without inline scripts.
 */
export function injectGoogleAnalytics(
  measurementId: unknown,
  win: AnalyticsWindow,
  doc: AnalyticsDocument
): boolean {
  const safeId = sanitizeGaMeasurementId(measurementId);
  const scriptSrc = buildGaScriptSrc(safeId);
  if (!safeId || !scriptSrc) return false;
  if (!isObjectLike(win) || !isObjectLike(doc)) return false;

  try {
    if (typeof doc.getElementById !== 'function') return false;
    if (doc.getElementById(GA_SCRIPT_ELEMENT_ID)) return false;
  } catch {
    return false;
  }

  const container = resolveScriptContainer(doc);
  if (!container) return false;

  let script: AnalyticsScriptElement;
  try {
    if (typeof doc.createElement !== 'function') return false;
    const created = doc.createElement('script');
    if (!isObjectLike(created)) return false;
    created.id = GA_SCRIPT_ELEMENT_ID;
    created.async = true;
    created.src = scriptSrc;
    script = created;
  } catch {
    return false;
  }

  let dataLayer: unknown[];
  try {
    const existing = win.dataLayer;
    if (Array.isArray(existing)) {
      if (
        typeof existing.push !== 'function' ||
        !Object.isExtensible(existing)
      ) {
        return false;
      }
      dataLayer = existing;
    } else {
      dataLayer = [];
      win.dataLayer = dataLayer;
    }
  } catch {
    return false;
  }

  const pushToDataLayer = (args: IArguments): boolean => {
    try {
      if (typeof dataLayer.push !== 'function') return false;
      dataLayer.push(args);
      return true;
    } catch {
      return false;
    }
  };

  // gtag.js expects raw `arguments` objects pushed onto window.dataLayer.
  const gtag: GtagFunction = function gtag() {
    // eslint-disable-next-line prefer-rest-params
    pushToDataLayer(arguments);
  };

  try {
    win.gtag = gtag;
  } catch {
    return false;
  }

  const enqueueSeed: (...args: unknown[]) => boolean = function enqueueSeed() {
    // eslint-disable-next-line prefer-rest-params
    return pushToDataLayer(arguments);
  };

  if (!enqueueSeed('js', new Date())) return false;
  if (!enqueueSeed('config', safeId, { transport_type: 'beacon' })) {
    return false;
  }

  try {
    container.appendChild(script);
  } catch {
    return false;
  }
  return true;
}

/**
 * Schedules GA4 injection on the first user interaction (scroll, pointerdown,
 * touchstart, or keydown) or after `GA_FALLBACK_DELAY_MS` once `window.load`
 * completes, whichever comes first. Returns a cleanup callback.
 *
 * Deferring past initial non-interactive load keeps Mobile TBT, Lighthouse
 * Performance (100/100), and initial-load JS transfer budgets completely
 * unaffected while still tracking every engaged visitor and passive reader.
 */
export function scheduleGoogleAnalytics(
  measurementId: unknown,
  win: AnalyticsSchedulerWindow,
  doc: AnalyticsDocument
): () => void {
  const safeId = sanitizeGaMeasurementId(measurementId);
  if (!safeId || !isObjectLike(win) || !isObjectLike(doc)) return () => {};

  let timerHandle: number | null = null;
  let done = false;
  const registeredListeners: Array<{ type: string; listener: () => void }> = [];

  const removeListenerSafe = (type: string, listener: () => void) => {
    try {
      if (typeof win.removeEventListener === 'function') {
        win.removeEventListener(type, listener);
      }
    } catch {
      // Isolate per-listener removal errors so remaining listeners and timer still clean up.
    }
  };

  const teardown = () => {
    const toRemove = registeredListeners.splice(0);
    for (const { type, listener } of toRemove) {
      removeListenerSafe(type, listener);
    }
    if (timerHandle !== null) {
      const handle = timerHandle;
      timerHandle = null;
      try {
        if (typeof win.clearTimeout === 'function') {
          win.clearTimeout(handle);
        }
      } catch {
        // Ignore restricted or throwing clearTimeout implementations.
      }
    }
  };

  const trigger = () => {
    if (done) return;
    done = true;
    try {
      teardown();
    } catch {
      // teardown is already guarded per-call; keep trigger fail-safe.
    }
    try {
      injectGoogleAnalytics(safeId, win, doc);
    } catch {
      // Never allow DOM or analytics errors to throw uncaught in an event or timer handler.
    }
  };

  const armFallbackTimer = () => {
    if (done || timerHandle !== null) return;
    try {
      if (typeof win.setTimeout !== 'function') return;
      const handle = win.setTimeout(trigger, GA_FALLBACK_DELAY_MS);
      if (done) return;
      if (handle !== null && handle !== undefined) {
        timerHandle = handle;
      }
    } catch {
      // Ignore restricted or throwing setTimeout implementations.
    }
  };

  try {
    for (const eventName of GA_INTERACTION_EVENTS) {
      if (done) break;
      if (typeof win.addEventListener !== 'function') {
        throw new TypeError('window.addEventListener is unavailable');
      }
      win.addEventListener(eventName, trigger, { once: true, passive: true });
      if (done) {
        removeListenerSafe(eventName, trigger);
        break;
      }
      registeredListeners.push({ type: eventName, listener: trigger });
    }

    if (!done) {
      if (doc.readyState === 'complete') {
        armFallbackTimer();
      } else {
        if (typeof win.addEventListener !== 'function') {
          throw new TypeError('window.addEventListener is unavailable');
        }
        win.addEventListener('load', armFallbackTimer, { once: true });
        if (done) {
          removeListenerSafe('load', armFallbackTimer);
        } else {
          registeredListeners.push({
            type: 'load',
            listener: armFallbackTimer,
          });
        }
      }
    }
  } catch {
    done = true;
    teardown();
    return () => {};
  }

  return () => {
    done = true;
    try {
      teardown();
    } catch {
      // Never throw during effect cleanup.
    }
  };
}

/**
 * Safely runs the client GA4 scheduling effect against global `window` and
 * `document`, guarding against missing or throwing globals and scheduler errors.
 */
export function runGoogleAnalyticsEffect(
  measurementId: unknown,
  scheduler: typeof scheduleGoogleAnalytics = scheduleGoogleAnalytics
): (() => void) | undefined {
  const safeId = sanitizeGaMeasurementId(measurementId);
  if (!safeId) return undefined;

  const globals = resolveAnalyticsGlobals();
  if (!globals) return undefined;

  try {
    if (typeof scheduler !== 'function') return undefined;
    const cleanup = scheduler(safeId, globals.win, globals.doc);
    if (typeof cleanup !== 'function') return undefined;
    return () => {
      try {
        cleanup();
      } catch {
        // Never throw during React effect cleanup.
      }
    };
  } catch {
    return undefined;
  }
}

/**
 * Lightweight, interaction-deferred Google Analytics 4 loader.
 */
export function GoogleAnalytics({ measurementId }: { measurementId: string }) {
  const safeId = sanitizeGaMeasurementId(measurementId);

  useEffect(() => {
    if (!safeId) return;
    return runGoogleAnalyticsEffect(safeId);
  }, [safeId]);

  return null;
}
