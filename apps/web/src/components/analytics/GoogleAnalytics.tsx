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

interface AnalyticsWindow {
  dataLayer?: unknown[];
  gtag?: GtagFunction;
}

interface AnalyticsSchedulerWindow extends AnalyticsWindow {
  addEventListener: (
    type: string,
    listener: () => void,
    options?: { once?: boolean; passive?: boolean }
  ) => void;
  removeEventListener: (type: string, listener: () => void) => void;
  setTimeout: (callback: () => void, delayMs: number) => number;
  clearTimeout: (handle: number) => void;
}

interface AnalyticsScriptElement {
  id: string;
  async: boolean;
  src: string;
}

interface AnalyticsDocument {
  readyState: string;
  getElementById: (id: string) => unknown;
  createElement: (tagName: 'script') => AnalyticsScriptElement;
  head: { appendChild: (node: AnalyticsScriptElement) => unknown } | null;
  documentElement: {
    appendChild: (node: AnalyticsScriptElement) => unknown;
  } | null;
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
  if (doc.getElementById(GA_SCRIPT_ELEMENT_ID)) return false;

  const container = doc.head ?? doc.documentElement;
  if (!container) return false;

  const dataLayer = Array.isArray(win.dataLayer) ? win.dataLayer : [];
  win.dataLayer = dataLayer;

  // gtag.js expects raw `arguments` objects pushed onto window.dataLayer.
  const gtag: GtagFunction = function gtag() {
    // eslint-disable-next-line prefer-rest-params
    dataLayer.push(arguments);
  };
  win.gtag = gtag;

  gtag('js', new Date());
  gtag('config', safeId, { transport_type: 'beacon' });

  const script = doc.createElement('script');
  script.id = GA_SCRIPT_ELEMENT_ID;
  script.async = true;
  script.src = scriptSrc;
  container.appendChild(script);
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
  if (!safeId) return () => {};

  let timerHandle: number | null = null;
  let done = false;

  const teardown = () => {
    win.removeEventListener('load', armFallbackTimer);
    for (const eventName of GA_INTERACTION_EVENTS) {
      win.removeEventListener(eventName, trigger);
    }
    if (timerHandle !== null) {
      win.clearTimeout(timerHandle);
      timerHandle = null;
    }
  };

  const trigger = () => {
    if (done) return;
    done = true;
    teardown();
    injectGoogleAnalytics(safeId, win, doc);
  };

  const armFallbackTimer = () => {
    if (done || timerHandle !== null) return;
    timerHandle = win.setTimeout(trigger, GA_FALLBACK_DELAY_MS);
  };

  for (const eventName of GA_INTERACTION_EVENTS) {
    win.addEventListener(eventName, trigger, { once: true, passive: true });
  }

  if (doc.readyState === 'complete') {
    armFallbackTimer();
  } else {
    win.addEventListener('load', armFallbackTimer, { once: true });
  }

  return () => {
    done = true;
    teardown();
  };
}

/**
 * Lightweight, interaction-deferred Google Analytics 4 loader.
 */
export function GoogleAnalytics({ measurementId }: { measurementId: string }) {
  const safeId = sanitizeGaMeasurementId(measurementId);

  useEffect(() => {
    if (!safeId) return;
    return scheduleGoogleAnalytics(
      safeId,
      window as unknown as AnalyticsSchedulerWindow,
      document as unknown as AnalyticsDocument
    );
  }, [safeId]);

  return null;
}
