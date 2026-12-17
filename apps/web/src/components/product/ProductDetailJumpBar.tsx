'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { cn } from '@/lib/utils';
import {
  UNSAFE_OBJECT_KEYS,
  forEachOwnArrayEntry,
  readSafeOwnProp,
  sanitizeInlineText,
} from '@/lib/client-guards';
import scrollStyles from '@/components/elementary/scroll-affordance.module.css';
import styles from './ProductDetailJumpBar.module.css';

const SAFE_DOM_ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,95}$/;
const MAX_JUMP_ITEMS = 12;
const DEFAULT_DESKTOP_NAV_CLEARANCE_PX = 74;
const DEFAULT_MOBILE_NAV_CLEARANCE_PX = 64;
const EXTRA_SCROLL_BREATHING_PX = 16;

export interface ProductDetailJumpItem {
  readonly id: string;
  readonly label: string;
}

export interface ProductDetailJumpBarProps {
  readonly items: readonly ProductDetailJumpItem[];
  readonly ariaLabel: string;
  readonly testId?: string;
  readonly className?: string;
}

export function sanitizeJumpBarItems(raw: unknown): ProductDetailJumpItem[] {
  const seen = new Set<string>();
  const out: ProductDetailJumpItem[] = [];
  forEachOwnArrayEntry(raw, MAX_JUMP_ITEMS, (entry) => {
    const rawId = readSafeOwnProp(entry, 'id');
    const rawLabel = readSafeOwnProp(entry, 'label');
    const id = sanitizeInlineText(rawId, 96, false).replace(/^#+/, '');
    const label = sanitizeInlineText(rawLabel, 80, true);
    if (
      !id ||
      !label ||
      UNSAFE_OBJECT_KEYS.has(id.toLowerCase()) ||
      !SAFE_DOM_ID_RE.test(id) ||
      seen.has(id)
    ) {
      return;
    }
    seen.add(id);
    out.push({ id, label });
  });
  return out;
}

export interface JumpSectionIntersectionState {
  readonly id: string;
  readonly isIntersecting: boolean;
  readonly top: number;
}

/**
 * Pure active-section resolver for `ProductDetailJumpBar`.
 * Prefers the highest intersecting section closest to the reading line; if
 * nothing currently intersects (for example inside a long section or past the
 * last trigger band), falls back to the last section whose top passed above
 * the sticky threshold, preserving `currentActiveId` when still valid.
 */
export function resolveActiveJumpSection(
  states: readonly JumpSectionIntersectionState[],
  orderedIds: readonly string[],
  currentActiveId: string | null,
  stickyThresholdPx = 140
): string | null {
  if (orderedIds.length === 0) return null;
  const allowed = new Set(orderedIds);
  const byId = new Map<string, JumpSectionIntersectionState>();
  for (const state of states) {
    if (allowed.has(state.id)) {
      byId.set(state.id, state);
    }
  }

  // 1. Among intersecting sections, pick the one closest to the top sticky line
  //    (with a slight preference for sections at or just below the threshold).
  let bestIntersecting: JumpSectionIntersectionState | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const id of orderedIds) {
    const entry = byId.get(id);
    if (!entry || !entry.isIntersecting) continue;
    const distance = Math.abs(entry.top - stickyThresholdPx);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIntersecting = entry;
    }
  }
  if (bestIntersecting) {
    return bestIntersecting.id;
  }

  // 2. No section currently intersects the observer band: pick the last section
  //    in document order whose top edge has scrolled past the sticky threshold.
  let passedId: string | null = null;
  for (const id of orderedIds) {
    const entry = byId.get(id);
    if (entry && Number.isFinite(entry.top) && entry.top <= stickyThresholdPx) {
      passedId = id;
    }
  }
  if (passedId) {
    return passedId;
  }

  if (currentActiveId && allowed.has(currentActiveId)) {
    return currentActiveId;
  }
  return orderedIds[0] ?? null;
}

export function computeJumpScrollTop(
  targetRectTop: number,
  currentScrollY: number,
  clearancePx: number
): number {
  const safeRectTop = Number.isFinite(targetRectTop) ? targetRectTop : 0;
  const safeScrollY = Number.isFinite(currentScrollY) ? currentScrollY : 0;
  const safeClearance =
    Number.isFinite(clearancePx) && clearancePx >= 0 ? clearancePx : 0;
  return Math.max(0, Math.round(safeRectTop + safeScrollY - safeClearance));
}

export function resolveJumpScrollBehavior(
  prefersReducedMotion: boolean
): ScrollBehavior {
  return prefersReducedMotion ? 'auto' : 'smooth';
}

export function computeJumpTabHorizontalScroll(
  tabOffsetLeft: number,
  tabWidth: number,
  navScrollLeft: number,
  navClientWidth: number,
  padPx = 16
): number | null {
  if (
    !Number.isFinite(tabOffsetLeft) ||
    !Number.isFinite(tabWidth) ||
    !Number.isFinite(navScrollLeft) ||
    !Number.isFinite(navClientWidth) ||
    navClientWidth <= 0
  ) {
    return null;
  }
  const visibleStart = navScrollLeft + padPx;
  const visibleEnd = navScrollLeft + navClientWidth - padPx;
  const tabEnd = tabOffsetLeft + tabWidth;
  if (tabOffsetLeft >= visibleStart && tabEnd <= visibleEnd) {
    return null;
  }
  return Math.max(
    0,
    Math.round(tabOffsetLeft - (navClientWidth - tabWidth) / 2)
  );
}

function readReducedMotionPreference(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return Boolean(
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    );
  } catch {
    return false;
  }
}

function readStickyNavbarHeight(): number {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return DEFAULT_DESKTOP_NAV_CLEARANCE_PX;
  }
  try {
    const header = document.querySelector<HTMLElement>('.header');
    if (header) {
      const h = Math.round(header.getBoundingClientRect().height);
      if (Number.isFinite(h) && h >= 44 && h <= 120) {
        return h;
      }
    }
    return window.innerWidth >= 992
      ? DEFAULT_DESKTOP_NAV_CLEARANCE_PX
      : DEFAULT_MOBILE_NAV_CLEARANCE_PX;
  } catch {
    return DEFAULT_DESKTOP_NAV_CLEARANCE_PX;
  }
}

export default function ProductDetailJumpBar({
  items,
  ariaLabel,
  testId = 'pdv-jump-nav',
  className,
}: ProductDetailJumpBarProps) {
  const safeItems = useMemo(() => sanitizeJumpBarItems(items), [items]);
  const orderedIds = useMemo(() => safeItems.map((it) => it.id), [safeItems]);
  const safeAriaLabel =
    sanitizeInlineText(ariaLabel, 120, true) || 'Jump to section';
  const safeTestId = sanitizeInlineText(testId, 64, false) || 'pdv-jump-nav';

  const [activeId, setActiveId] = useState<string | null>(
    () => orderedIds[0] ?? null
  );
  const [stuck, setStuck] = useState(false);

  const shellRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const linkRefs = useRef<Map<string, HTMLAnchorElement>>(new Map());
  const sectionStatesRef = useRef<Map<string, JumpSectionIntersectionState>>(
    new Map()
  );

  // Sync sticky top offset with actual rendered navbar height (no CLS: sticky
  // `top` only shifts stuck alignment once scrolled past the hero card).
  useEffect(() => {
    const shell = shellRef.current;
    if (!shell || typeof window === 'undefined') return;
    const syncTop = () => {
      const navH = readStickyNavbarHeight();
      try {
        shell.style.setProperty('--rate-pdv-jump-top', `${navH}px`);
      } catch {
        // Ignore style errors in restricted DOM environments.
      }
    };
    syncTop();
    window.addEventListener('resize', syncTop, { passive: true });
    return () => {
      window.removeEventListener('resize', syncTop);
    };
  }, []);

  // Stuck-state fallback for browsers without CSS scroll-state container queries.
  useEffect(() => {
    const shell = shellRef.current;
    if (!shell || typeof IntersectionObserver === 'undefined') return;
    const supportsScrollState =
      typeof CSS !== 'undefined' &&
      typeof CSS.supports === 'function' &&
      CSS.supports('container-type', 'scroll-state');
    if (supportsScrollState) return;

    const topOffset = readStickyNavbarHeight();
    let observer: IntersectionObserver | null = null;
    try {
      observer = new IntersectionObserver(
        (entries) => {
          const entry = entries[0];
          if (!entry) return;
          setStuck(
            entry.intersectionRatio < 1 &&
              entry.boundingClientRect.top <= topOffset + 2
          );
        },
        {
          rootMargin: `-${topOffset + 1}px 0px 0px 0px`,
          threshold: [1],
        }
      );
      observer.observe(shell);
    } catch {
      return;
    }
    return () => {
      observer?.disconnect();
    };
  }, []);

  // Track active section with IntersectionObserver across real rendered DOM IDs.
  useEffect(() => {
    if (orderedIds.length === 0 || typeof document === 'undefined') return;

    const existingTargets: HTMLElement[] = [];
    for (const id of orderedIds) {
      const el = document.getElementById(id);
      if (el) existingTargets.push(el);
    }
    if (existingTargets.length === 0) return;

    // Seed initial active state from URL hash if it matches a rendered section.
    try {
      const hashId = window.location.hash.replace(/^#/, '');
      if (hashId && orderedIds.includes(hashId)) {
        setActiveId(hashId);
      }
    } catch {
      // Ignore location read errors.
    }

    if (typeof IntersectionObserver === 'undefined') return;

    const states = sectionStatesRef.current;
    states.clear();
    const topThreshold = readStickyNavbarHeight() + 64;

    let observer: IntersectionObserver | null = null;
    try {
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const id = entry.target.id;
            if (!id) continue;
            states.set(id, {
              id,
              isIntersecting: entry.isIntersecting,
              top: entry.boundingClientRect.top,
            });
          }
          setActiveId((prev) =>
            resolveActiveJumpSection(
              Array.from(states.values()),
              orderedIds,
              prev,
              topThreshold
            )
          );
        },
        {
          rootMargin: `-${topThreshold}px 0px -55% 0px`,
          threshold: [0, 0.1],
        }
      );
      for (const target of existingTargets) {
        observer.observe(target);
      }
    } catch {
      return;
    }

    return () => {
      observer?.disconnect();
      states.clear();
    };
  }, [orderedIds]);

  // Keep the active tab scrolled horizontally into view inside the jump bar
  // without ever altering vertical page scroll.
  useEffect(() => {
    if (!activeId) return;
    const nav = navRef.current;
    const link = linkRefs.current.get(activeId);
    if (!nav || !link) return;
    const nextLeft = computeJumpTabHorizontalScroll(
      link.offsetLeft,
      link.offsetWidth,
      nav.scrollLeft,
      nav.clientWidth
    );
    if (nextLeft === null) return;
    try {
      nav.scrollTo({
        left: nextLeft,
        behavior: resolveJumpScrollBehavior(readReducedMotionPreference()),
      });
    } catch {
      // Ignore horizontal scroll errors in restricted environments.
    }
  }, [activeId]);

  const handleJumpClick = useCallback(
    (event: ReactMouseEvent<HTMLAnchorElement>, id: string) => {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        event.button !== 0
      ) {
        return;
      }
      if (typeof document === 'undefined' || typeof window === 'undefined') {
        return;
      }
      const target = document.getElementById(id);
      if (!target) return;

      event.preventDefault();
      setActiveId(id);

      const navHeight = navRef.current
        ? Math.round(navRef.current.getBoundingClientRect().height)
        : 44;
      const clearance =
        readStickyNavbarHeight() + navHeight + EXTRA_SCROLL_BREATHING_PX;
      const top = computeJumpScrollTop(
        target.getBoundingClientRect().top,
        window.scrollY,
        clearance
      );
      const behavior = resolveJumpScrollBehavior(readReducedMotionPreference());

      try {
        window.scrollTo({ top, behavior });
      } catch {
        window.location.hash = id;
      }

      try {
        if (window.location.hash !== `#${id}`) {
          window.history.replaceState(null, '', `#${id}`);
        }
        // Notify listeners such as PhoneCollapsible(openOnHash="#specs-section").
        const hashEvent =
          typeof HashChangeEvent === 'function'
            ? new HashChangeEvent('hashchange')
            : new Event('hashchange');
        window.dispatchEvent(hashEvent);
      } catch {
        // Ignore history/event restrictions.
      }
    },
    []
  );

  if (safeItems.length === 0) {
    return null;
  }

  return (
    <div
      ref={shellRef}
      className={cn(styles.stickyShell, className)}
      data-stuck={stuck ? 'true' : undefined}
      data-slot="pdv-jump-shell"
    >
      <nav
        ref={navRef}
        data-slot="nav-tabs"
        data-testid={safeTestId}
        aria-label={safeAriaLabel}
        className={cn(
          'rate-pdv-jumpnav mb-[0px]',
          scrollStyles.scrollFadeX,
          styles.nav
        )}
      >
        {safeItems.map((item) => {
          const isActive = activeId === item.id;
          return (
            <a
              key={item.id}
              ref={(node) => {
                if (node) {
                  linkRefs.current.set(item.id, node);
                } else {
                  linkRefs.current.delete(item.id);
                }
              }}
              href={`#${item.id}`}
              data-slot="nav-tab"
              aria-current={isActive ? 'location' : undefined}
              data-active={isActive ? 'true' : undefined}
              onClick={(event) => handleJumpClick(event, item.id)}
              className={cn(styles.link, isActive && styles.linkActive)}
            >
              {item.label}
            </a>
          );
        })}
      </nav>
    </div>
  );
}
