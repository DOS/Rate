'use client';

import { usePathname, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import styles from './NavigationProgress.module.css';

// Hide the bar even if a navigation never commits (cancelled, or a link whose
// own handler prevented it).
const MAX_VISIBLE_MS = 8_000;
const START_EVENT = 'rate:navigation-start';
export const NAV_PROGRESS_READY_ATTR = 'data-nav-progress-ready';

/** True when `href` leaves the current page (not a hash or the same URL). */
export function leavesCurrentPage(href: string, currentHref?: string): boolean {
  if (typeof href !== 'string' || !href.trim()) return false;
  const baseHref =
    typeof currentHref === 'string' && currentHref.trim()
      ? currentHref
      : typeof window !== 'undefined' && window.location?.href
        ? window.location.href
        : '';
  if (!baseHref) return false;
  try {
    const base = new URL(baseHref);
    const url = new URL(href, base);
    return (
      url.origin === base.origin &&
      (url.pathname !== base.pathname || url.search !== base.search)
    );
  } catch {
    return false;
  }
}

/**
 * Starts the bar for a programmatic navigation; call it right before
 * `router.push(href)`. Link clicks are picked up automatically.
 */
export function startNavigationProgress(href: string): void {
  if (typeof window === 'undefined') return;
  if (leavesCurrentPage(href)) window.dispatchEvent(new Event(START_EVENT));
}

/**
 * Registers global navigation-progress listeners and marks the root element as
 * ready once listeners are active. Returned cleanup unregisters listeners and
 * clears the readiness attribute.
 */
export function attachNavigationProgressListeners(
  setActive: (active: boolean) => void
): () => void {
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  function start() {
    setActive(true);
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => setActive(false), MAX_VISIBLE_MS);
  }
  // Capture phase: Next's <Link> calls preventDefault() in its own handler.
  function onClick(event: MouseEvent) {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    const anchor = (event.target as Element | null)?.closest?.('a[href]');
    if (!(anchor instanceof HTMLAnchorElement)) return;
    if (
      (anchor.target && anchor.target !== '_self') ||
      anchor.hasAttribute('download')
    )
      return;
    if (leavesCurrentPage(anchor.href)) start();
  }
  // A page restored from the back/forward cache must not keep a stale bar.
  function onPageShow(event: PageTransitionEvent) {
    if (event.persisted) setActive(false);
  }
  document.addEventListener('click', onClick, true);
  window.addEventListener(START_EVENT, start);
  window.addEventListener('pageshow', onPageShow);
  document.documentElement.dataset.navProgressReady = '1';
  return () => {
    document.removeEventListener('click', onClick, true);
    window.removeEventListener(START_EVENT, start);
    window.removeEventListener('pageshow', onPageShow);
    delete document.documentElement.dataset.navProgressReady;
    clearTimeout(hideTimer);
  };
}

/**
 * Thin top bar from an internal link click (or startNavigationProgress) until
 * the next route renders. Replaces the old route-level loading.tsx spinner,
 * which had to go because a Suspense boundary above detail pages turned their
 * 404s into 200s (DOS/Rate#316, #318).
 */
export function NavigationProgress() {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const current = `${pathname}?${search}`;
  const [active, setActive] = useState(false);
  // Any route change (link, back/forward, router.push) ends the bar. Adjusting
  // state during render is React's pattern for reacting to a changed value.
  const [shownFor, setShownFor] = useState(current);
  if (shownFor !== current) {
    setShownFor(current);
    setActive(false);
  }

  useEffect(() => attachNavigationProgressListeners(setActive), []);

  if (!active) return null;
  return (
    <div className={styles.bar} data-testid="navigation-progress" aria-hidden />
  );
}
