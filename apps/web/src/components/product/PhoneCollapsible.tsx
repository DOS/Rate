'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ProductUiIcon } from '@/components/product/ProductUiIcon';
import { Button } from '@/components/ui/button';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_CHAR_RE = /\p{Cc}/gu;
const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;

export const PHONE_COLLAPSE_MEDIA_QUERY = '(max-width: 767.98px)';
export const PHONE_VISIBLE_COUNT = 3;
export const FADE_DEFAULT_CUTOFF_PX = 460;
export const FADE_COMPACT_CUTOFF_PX = 172;

export type CollapsibleMode = 'phone' | 'fade' | 'panel';

export interface CollapsibleMediaQueryListLike {
  readonly matches: boolean;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

export interface CollapsibleResizeObserverLike {
  observe: (target: Element) => void;
  disconnect: () => void;
}

export type CollapsibleResizeObserverConstructor = new (
  callback: () => void
) => CollapsibleResizeObserverLike;

export interface CollapsibleWindowLike {
  matchMedia?: (query: string) => CollapsibleMediaQueryListLike | null;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
  ResizeObserver?: CollapsibleResizeObserverConstructor;
}

export interface BindUntilFoundOptions {
  readonly mode: CollapsibleMode;
  readonly fadeSize?: 'default' | 'compact';
  readonly collapsible: boolean;
  readonly open: boolean;
  readonly onExpand: () => void;
  readonly targetWindow?: CollapsibleWindowLike | null;
}

export function sanitizeCollapsibleText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(LONE_SURROGATE_RE, '').replace(CONTROL_CHAR_RE, '');
}

export function sanitizeOpenOnHash(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.length < 2 || value.length > 128 || !value.startsWith('#')) {
    return undefined;
  }
  if (HAS_LONE_SURROGATE_RE.test(value) || HAS_CONTROL_CHAR_RE.test(value)) {
    return undefined;
  }
  return value;
}

function clearUntilFoundOnElement(el: Element | null | undefined): void {
  if (!el) return;
  try {
    if (
      typeof el.getAttribute === 'function' &&
      typeof el.removeAttribute === 'function' &&
      el.getAttribute('hidden') === 'until-found'
    ) {
      el.removeAttribute('hidden');
    }
  } catch {
    // Ignore DOM attribute cleanup errors in non-standard environments.
  }
}

const MAX_FADE_TRAVERSAL_DEPTH = 5;

function clearResidualTreeFallback(container: Element, depth: number): void {
  if (depth > MAX_FADE_TRAVERSAL_DEPTH + 1) return;
  try {
    const direct = container.children;
    if (!direct) return;
    for (let i = 0; i < direct.length; i += 1) {
      const child = direct[i];
      if (!child) continue;
      clearUntilFoundOnElement(child);
      clearResidualTreeFallback(child, depth + 1);
    }
  } catch {
    // Ignore child traversal errors.
  }
}

function clearResidualUntilFound(panelEl: HTMLElement): void {
  clearUntilFoundOnElement(panelEl);
  try {
    if (typeof panelEl.querySelectorAll === 'function') {
      const matches = panelEl.querySelectorAll('[hidden="until-found"]');
      for (let i = 0; i < matches.length; i += 1) {
        clearUntilFoundOnElement(matches[i]);
      }
      return;
    }
  } catch {
    // Fall back to bounded recursive child traversal below.
  }
  clearResidualTreeFallback(panelEl, 0);
}

/**
 * Synchronizes native `hidden="until-found"` attributes and a `beforematch`
 * listener on collapsed disclosure content so browser Find-in-Page (`Ctrl+F` /
 * `Cmd+F`) discovers hidden items and expands React `open` state in lockstep
 * with `aria-expanded="true"` (DOS/Rate#4147).
 */
export function bindUntilFoundCollapsible(
  panelEl: HTMLElement | null,
  options: BindUntilFoundOptions
): () => void {
  if (!panelEl) return () => {};

  if (!options.collapsible || options.open) {
    clearResidualUntilFound(panelEl);
    return () => {};
  }

  const stampedNodes = new Set<Element>();

  const clearStamped = () => {
    for (const node of stampedNodes) {
      clearUntilFoundOnElement(node);
    }
    stampedNodes.clear();
  };

  const stampNode = (el: Element | null | undefined) => {
    if (!el) return;
    try {
      if (typeof el.setAttribute === 'function') {
        el.setAttribute('hidden', 'until-found');
        stampedNodes.add(el);
      }
    } catch {
      // Ignore DOM mutation errors in restricted environments.
    }
  };

  const win: CollapsibleWindowLike | null =
    options.targetWindow !== undefined
      ? options.targetWindow
      : typeof window !== 'undefined'
        ? (window as unknown as CollapsibleWindowLike)
        : null;

  let mql: CollapsibleMediaQueryListLike | null = null;
  if (options.mode === 'phone' && win && typeof win.matchMedia === 'function') {
    try {
      mql = win.matchMedia(PHONE_COLLAPSE_MEDIA_QUERY);
    } catch {
      mql = null;
    }
  }

  let lastFadeWidth: number | null = null;

  const syncUntilFound = () => {
    clearStamped();
    clearResidualUntilFound(panelEl);

    if (options.mode === 'panel') {
      stampNode(panelEl);
      return;
    }

    if (options.mode === 'phone') {
      if (!mql || !mql.matches) return;
      try {
        const children = panelEl.children;
        if (!children) return;
        for (let i = PHONE_VISIBLE_COUNT; i < children.length; i += 1) {
          stampNode(children[i]);
        }
      } catch {
        // Ignore child iteration errors.
      }
      return;
    }

    // mode === 'fade': keep items visible inside the preview window untouched
    // and mark elements clipped completely below the fade cutoff (including
    // clipped rows inside partially visible specification groups) as until-found.
    try {
      const direct = panelEl.children;
      if (!direct || direct.length === 0) return;
      if (typeof panelEl.getBoundingClientRect !== 'function') return;
      const panelRect = panelEl.getBoundingClientRect();
      if (
        !panelRect ||
        !Number.isFinite(panelRect.height) ||
        panelRect.height <= 0 ||
        !Number.isFinite(panelRect.top)
      ) {
        return;
      }
      if (Number.isFinite(panelRect.width)) {
        lastFadeWidth = Math.round(panelRect.width);
      }
      const cutoffPx =
        options.fadeSize === 'compact'
          ? FADE_COMPACT_CUTOFF_PX
          : FADE_DEFAULT_CUTOFF_PX;
      const cutoffBottom = panelRect.top + cutoffPx - 0.5;
      const minStampTop = panelRect.top + 0.5;

      const stampFadeClippedChildren = (
        container: Element,
        depth: number
      ): void => {
        if (depth > MAX_FADE_TRAVERSAL_DEPTH) return;
        const children = container.children;
        if (!children || children.length === 0) return;
        for (let i = 0; i < children.length; i += 1) {
          const child = children[i];
          if (!child || typeof child.getBoundingClientRect !== 'function') {
            continue;
          }
          const childRect = child.getBoundingClientRect();
          if (!childRect || !Number.isFinite(childRect.top)) continue;
          if (childRect.top >= cutoffBottom && childRect.top > minStampTop) {
            stampNode(child);
            continue;
          }
          const childBottom = Number.isFinite(childRect.bottom)
            ? childRect.bottom
            : Number.isFinite(childRect.height)
              ? childRect.top + childRect.height
              : Number.POSITIVE_INFINITY;
          if (childBottom > cutoffBottom) {
            stampFadeClippedChildren(child, depth + 1);
          }
        }
      };

      stampFadeClippedChildren(panelEl, 0);
    } catch {
      // Ignore layout measurement errors in non-standard environments.
    }
  };

  syncUntilFound();

  const handleBeforeMatch = () => {
    clearStamped();
    clearResidualUntilFound(panelEl);
    options.onExpand();
  };

  let attachedBeforeMatch = false;
  try {
    if (typeof panelEl.addEventListener === 'function') {
      panelEl.addEventListener('beforematch', handleBeforeMatch);
      attachedBeforeMatch = true;
    }
  } catch {
    attachedBeforeMatch = false;
  }

  let attachedMediaChange = false;
  if (mql && typeof mql.addEventListener === 'function') {
    try {
      mql.addEventListener('change', syncUntilFound);
      attachedMediaChange = true;
    } catch {
      attachedMediaChange = false;
    }
  }

  // Refresh fade stamps when inline container width changes (e.g. 640px
  // 1-col <-> 2-col amenities reflow or assistant sidebar push).
  const handleFadeLayoutChange = () => {
    try {
      if (typeof panelEl.getBoundingClientRect === 'function') {
        const rect = panelEl.getBoundingClientRect();
        if (
          rect &&
          Number.isFinite(rect.width) &&
          lastFadeWidth !== null &&
          Math.round(rect.width) === lastFadeWidth
        ) {
          return;
        }
      }
    } catch {
      // Proceed with full re-sync on measurement error.
    }
    syncUntilFound();
  };

  let fadeResizeObserver: CollapsibleResizeObserverLike | null = null;
  let attachedWindowResize = false;
  if (options.mode === 'fade') {
    const ResizeObserverCtor =
      win?.ResizeObserver ??
      (typeof ResizeObserver !== 'undefined'
        ? (ResizeObserver as unknown as CollapsibleResizeObserverConstructor)
        : undefined);
    if (typeof ResizeObserverCtor === 'function') {
      try {
        const observer = new ResizeObserverCtor(handleFadeLayoutChange);
        observer.observe(panelEl);
        fadeResizeObserver = observer;
      } catch {
        fadeResizeObserver = null;
      }
    }
    if (win && typeof win.addEventListener === 'function') {
      try {
        win.addEventListener('resize', syncUntilFound);
        attachedWindowResize = true;
      } catch {
        attachedWindowResize = false;
      }
    }
  }

  return () => {
    if (
      attachedBeforeMatch &&
      typeof panelEl.removeEventListener === 'function'
    ) {
      try {
        panelEl.removeEventListener('beforematch', handleBeforeMatch);
      } catch {
        // Ignore listener cleanup errors.
      }
    }
    if (
      attachedMediaChange &&
      mql &&
      typeof mql.removeEventListener === 'function'
    ) {
      try {
        mql.removeEventListener('change', syncUntilFound);
      } catch {
        // Ignore media listener cleanup errors.
      }
    }
    if (fadeResizeObserver) {
      try {
        fadeResizeObserver.disconnect();
      } catch {
        // Ignore ResizeObserver disconnect errors.
      }
    }
    if (
      attachedWindowResize &&
      win &&
      typeof win.removeEventListener === 'function'
    ) {
      try {
        win.removeEventListener('resize', syncUntilFound);
      } catch {
        // Ignore window resize cleanup errors.
      }
    }
    clearStamped();
  };
}

// A long list that stays whole from tablets up in `mode="phone"` (default);
// on phones only its first three children show until expanded (DOS/Rate#621).
// In `mode="fade"` (DOS/Rate#3431), it collapses on BOTH desktop and mobile with
// a smooth bottom fade mask and an always-visible centered toggle button.
// In `mode="panel"` (DOS/Rate#4147), the entire panel collapses behind a toggle.
// Across all modes, every child stays in SSR HTML for search engines, and
// collapsed content uses `hidden="until-found"` + `beforematch` after hydration
// so browser Find-in-Page (`Ctrl+F` / `Cmd+F`) reveals matches and syncs state.
export default function PhoneCollapsible({
  className = '',
  showMoreLabel,
  showLessLabel,
  openOnHash,
  collapsible = true,
  mode = 'phone',
  fadeSize = 'default',
  children,
}: {
  className?: string;
  showMoreLabel: string;
  showLessLabel: string;
  /** Expand when the page is opened or navigated to this hash, e.g. "#specs". */
  openOnHash?: string;
  /**
   * False when there is nothing past the collapse threshold: the list then
   * shows whole, with no toggle (DOS/Rate#1186).
   */
  collapsible?: boolean;
  /**
   * `'phone'` (default): collapses on viewports < 768px only.
   * `'fade'`: collapses on both desktop and mobile with a bottom fade mask.
   * `'panel'`: collapses the entire panel on all viewports using `hidden="until-found"`.
   */
  mode?: CollapsibleMode;
  /** Collapsed height preset in `mode="fade"` (`'default'` = 460px, `'compact'` = 172px). */
  fadeSize?: 'default' | 'compact';
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const rafRef = useRef<number | null>(null);

  const safeClassName = sanitizeCollapsibleText(className);
  const safeShowMoreLabel = sanitizeCollapsibleText(showMoreLabel);
  const safeShowLessLabel = sanitizeCollapsibleText(showLessLabel);
  const safeOpenOnHash = sanitizeOpenOnHash(openOnHash);

  const cancelPendingScroll = () => {
    if (rafRef.current === null) return;
    try {
      cancelAnimationFrame(rafRef.current);
    } catch {
      // Ignore cancellation errors in non-standard environments.
    }
    rafRef.current = null;
  };

  useEffect(() => cancelPendingScroll, []);

  useEffect(() => {
    return bindUntilFoundCollapsible(panelRef.current, {
      mode,
      fadeSize,
      collapsible,
      open,
      onExpand: () => setOpen(true),
    });
  }, [mode, fadeSize, collapsible, open, children]);

  useEffect(() => {
    if (!safeOpenOnHash) return;
    const sync = () => {
      try {
        if (window.location.hash === safeOpenOnHash) setOpen(true);
      } catch {
        // Ignore inaccessible location hash.
      }
    };
    sync();
    try {
      window.addEventListener('hashchange', sync);
    } catch {
      return;
    }
    return () => {
      try {
        window.removeEventListener('hashchange', sync);
      } catch {
        // Ignore listener cleanup errors.
      }
    };
  }, [safeOpenOnHash]);

  const toggle = () => {
    cancelPendingScroll();
    const next = !open;
    setOpen(next);
    // Collapsing removes a long stretch above the button; keep it in view.
    if (!next) {
      try {
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null;
          try {
            buttonRef.current?.scrollIntoView({ block: 'nearest' });
          } catch {
            // Ignore scrollIntoView errors.
          }
        });
      } catch {
        rafRef.current = null;
      }
    }
  };

  if (mode === 'panel') {
    const panelClass = safeClassName
      ? `rate-disclosure-panel ${safeClassName}`
      : 'rate-disclosure-panel';

    if (!collapsible) {
      return (
        <div className={panelClass} data-collapsible-mode="panel">
          {children}
        </div>
      );
    }

    return (
      <>
        <div
          id={id}
          ref={panelRef}
          data-collapsible-mode="panel"
          className={`${panelClass}${open ? '' : ' is-collapsed'}`}
        >
          {children}
        </div>
        <Button
          ref={buttonRef}
          type="button"
          variant="outline"
          size="sm"
          className="mt-3 min-h-[36px] print:hidden"
          aria-expanded={open}
          aria-controls={id}
          onClick={toggle}
        >
          {open ? safeShowLessLabel : safeShowMoreLabel}
          <ProductUiIcon
            name="chevronDown"
            aria-hidden="true"
            style={{ transform: open ? 'rotate(180deg)' : undefined }}
          />
        </Button>
      </>
    );
  }

  if (mode === 'fade') {
    const wrapClass = safeClassName ? `rate-fc ${safeClassName}` : 'rate-fc';
    const compactClass = fadeSize === 'compact' ? ' is-compact' : '';

    if (!collapsible) {
      return (
        <div className={wrapClass} data-collapsible-mode="fade">
          {children}
        </div>
      );
    }

    return (
      <>
        <div
          id={id}
          ref={panelRef}
          data-collapsible-mode="fade"
          className={`${wrapClass}${open ? '' : ` is-collapsed${compactClass}`}`}
        >
          {children}
        </div>
        <div className="rate-fcb">
          <Button
            ref={buttonRef}
            type="button"
            variant="outline"
            size="sm"
            className="min-h-[36px] print:hidden"
            aria-expanded={open}
            aria-controls={id}
            onClick={toggle}
          >
            {open ? safeShowLessLabel : safeShowMoreLabel}
            <ProductUiIcon
              name="chevronDown"
              aria-hidden="true"
              style={{ transform: open ? 'rotate(180deg)' : undefined }}
            />
          </Button>
        </div>
      </>
    );
  }

  const baseClass = safeClassName
    ? `${safeClassName} rate-phone-collapsible`
    : 'rate-phone-collapsible';

  if (!collapsible) {
    return <div className={baseClass}>{children}</div>;
  }

  return (
    <>
      <div
        id={id}
        ref={panelRef}
        className={`${baseClass}${open ? '' : ' is-collapsed'}`}
      >
        {children}
      </div>
      <Button
        ref={buttonRef}
        type="button"
        variant="outline"
        size="default"
        className="mt-4 w-full md:hidden print:hidden"
        aria-expanded={open}
        aria-controls={id}
        onClick={toggle}
      >
        {open ? safeShowLessLabel : safeShowMoreLabel}
        <ProductUiIcon
          name="chevronDown"
          aria-hidden="true"
          style={{ transform: open ? 'rotate(180deg)' : undefined }}
        />
      </Button>
    </>
  );
}
