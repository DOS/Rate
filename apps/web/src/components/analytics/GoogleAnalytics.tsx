'use client';

import { useEffect } from 'react';
import {
  GA_SCRIPT_ELEMENT_ID,
  buildGaScriptSrc,
  sanitizeGaMeasurementId,
} from '@/lib/analytics';

type GtagFunction = (...args: unknown[]) => void;

interface AnalyticsWindow {
  dataLayer?: unknown[];
  gtag?: GtagFunction;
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
 * Lightweight, deferred Google Analytics 4 loader.
 * Waits until `window.load` and browser idle so FCP, LCP, TBT, and CLS remain
 * untouched (Lighthouse 100/100/100/100).
 */
export function GoogleAnalytics({ measurementId }: { measurementId: string }) {
  const safeId = sanitizeGaMeasurementId(measurementId);

  useEffect(() => {
    if (!safeId) return;

    const analyticsWin = window as unknown as AnalyticsWindow;
    const doc = document as unknown as AnalyticsDocument;
    let idleHandle: number | null = null;
    let timerHandle: number | null = null;
    let cancelled = false;

    const run = () => {
      if (cancelled) return;
      injectGoogleAnalytics(safeId, analyticsWin, doc);
    };

    const scheduleIdle = () => {
      if (cancelled) return;
      if (typeof window.requestIdleCallback === 'function') {
        idleHandle = window.requestIdleCallback(run, { timeout: 3000 });
      } else {
        timerHandle = window.setTimeout(run, 1500);
      }
    };

    if (doc.readyState === 'complete') {
      scheduleIdle();
    } else {
      window.addEventListener('load', scheduleIdle, { once: true });
    }

    return () => {
      cancelled = true;
      window.removeEventListener('load', scheduleIdle);
      if (
        idleHandle !== null &&
        typeof window.cancelIdleCallback === 'function'
      ) {
        window.cancelIdleCallback(idleHandle);
      }
      if (timerHandle !== null) {
        window.clearTimeout(timerHandle);
      }
    };
  }, [safeId]);

  return null;
}
