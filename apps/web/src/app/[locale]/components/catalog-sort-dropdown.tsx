'use client';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { BsChevronDown } from 'react-icons/bs';

import { Button } from '@/components/ui/button';
import {
  forEachOwnArrayEntry,
  isPlainRecord,
  readSafeOwnProp,
  sanitizeInlineText,
} from '@/lib/client-guards';
import { Link } from '@/lib/navigation';
import { cn } from '@/lib/utils';

export interface CatalogSortItem {
  href: string;
  label: string;
  active: boolean;
}

// Keep the menu this far from the viewport edges.
const EDGE_PX = 8;
const MAX_SORT_ITEMS = 32;
const MAX_SORT_ITEMS_SCAN = 64;

export function sanitizeCatalogSortHref(raw: unknown): string | null {
  const cleaned = sanitizeInlineText(raw, 1_024);
  if (!cleaned) return null;
  if (cleaned.startsWith('?')) {
    return /\s/.test(cleaned) ? null : cleaned;
  }
  if (
    !cleaned.startsWith('/') ||
    cleaned.startsWith('//') ||
    cleaned.startsWith('/\\') ||
    /\s/.test(cleaned)
  ) {
    return null;
  }
  return cleaned;
}

export function sanitizeCatalogSortItems(rawItems: unknown): CatalogSortItem[] {
  const out: CatalogSortItem[] = [];
  const seenHrefs = new Set<string>();
  forEachOwnArrayEntry(rawItems, MAX_SORT_ITEMS_SCAN, (entry) => {
    if (out.length >= MAX_SORT_ITEMS) return false;
    if (!isPlainRecord(entry)) return;
    const href = sanitizeCatalogSortHref(readSafeOwnProp(entry, 'href'));
    const label = sanitizeInlineText(
      readSafeOwnProp(entry, 'label'),
      120,
      true
    );
    if (!href || !label || seenHrefs.has(href)) return;
    seenHrefs.add(href);
    const active = readSafeOwnProp(entry, 'active') === true;
    out.push({ href, label, active });
  });
  return out;
}

export function resolveActiveCatalogSortItem(
  rawItems: unknown,
  activeHref?: unknown
): CatalogSortItem | null {
  const items = sanitizeCatalogSortItems(rawItems);
  if (items.length === 0) return null;

  if (activeHref !== undefined) {
    const normalizedHref = sanitizeCatalogSortHref(activeHref);
    if (!normalizedHref) return null;
    const byHref = Object.create(null) as Record<string, CatalogSortItem>;
    for (const item of items) {
      byHref[item.href] = item;
    }
    return Object.hasOwn(byHref, normalizedHref)
      ? (byHref[normalizedHref] ?? null)
      : null;
  }

  for (const item of items) {
    if (item.active) return item;
  }
  return null;
}

export function resolveCatalogSortKeyTarget(
  key: unknown,
  currentIndex: number,
  itemCount: number
): number | null {
  if (
    typeof key !== 'string' ||
    !Number.isSafeInteger(currentIndex) ||
    !Number.isSafeInteger(itemCount) ||
    itemCount <= 0 ||
    currentIndex < 0 ||
    currentIndex >= itemCount
  ) {
    return null;
  }
  const moves = Object.create(null) as Record<string, number>;
  moves.ArrowDown = currentIndex + 1;
  moves.ArrowUp = currentIndex - 1;
  moves.Home = 0;
  moves.End = itemCount - 1;
  if (!Object.hasOwn(moves, key)) return null;
  return moves[key]!;
}

const itemLinks = (menu: HTMLElement | null): HTMLAnchorElement[] => {
  if (!menu) return [];
  try {
    return Array.from(
      menu.querySelectorAll<HTMLAnchorElement>('.dropdown-item')
    );
  } catch {
    return [];
  }
};

/** Focuses item `index` of the menu, wrapping around both ends. */
const focusItem = (menu: HTMLElement | null, index: number) => {
  if (!Number.isSafeInteger(index)) return;
  const links = itemLinks(menu);
  if (links.length === 0) return;
  const wrapped = ((index % links.length) + links.length) % links.length;
  try {
    links[wrapped]?.focus();
  } catch {
    // Ignore focus errors if element is detached or inert.
  }
};

/**
 * The catalogue's sort menu, driven by React state instead of Bootstrap's JS
 * bundle (DOS/Rate#1331) and styled with Tailwind CSS v4 (DOS/Rate#2181).
 * Opens with a click or ArrowDown, moves between items with the arrow keys,
 * Home and End, and closes on a pick, a click outside, Escape (focus returns
 * to the button) or focus leaving it. It is aligned to the button's right edge
 * unless that would cross the viewport's left edge, and never wider than the
 * viewport.
 */
export default function CatalogSortDropdown({
  label,
  items,
}: {
  label: string;
  items: CatalogSortItem[];
}) {
  const safeLabel = sanitizeInlineText(label, 120, true);
  const safeItems = sanitizeCatalogSortItems(items);
  const [open, setOpen] = useState(false);
  const [alignStart, setAlignStart] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const focusFrameRef = useRef<number | null>(null);
  const menuId = useId();

  useEffect(() => {
    return () => {
      if (focusFrameRef.current !== null) {
        try {
          cancelAnimationFrame(focusFrameRef.current);
        } catch {
          // Ignore cleanup errors on teardown.
        }
        focusFrameRef.current = null;
      }
    };
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    const button = buttonRef.current;
    const menu = menuRef.current;
    if (!button || !menu) return;
    try {
      const { right } = button.getBoundingClientRect();
      const width = menu.offsetWidth;
      if (Number.isFinite(right) && Number.isFinite(width)) {
        setAlignStart(right - width < EDGE_PX);
      }
    } catch {
      // Fall back to default alignment if DOM measurement fails.
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      try {
        if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
      } catch {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      try {
        if (e.key === 'Escape') {
          setOpen(false);
          buttonRef.current?.focus();
          return;
        }
        const links = itemLinks(menuRef.current);
        const at = links.indexOf(document.activeElement as HTMLAnchorElement);
        if (at < 0) return;
        const nextIndex = resolveCatalogSortKeyTarget(e.key, at, links.length);
        if (nextIndex !== null) {
          e.preventDefault();
          focusItem(menuRef.current, nextIndex);
        }
      } catch {
        // Guard keyboard navigation against detached DOM or synthetic events.
      }
    };
    try {
      document.addEventListener('pointerdown', onPointerDown);
      document.addEventListener('keydown', onKeyDown);
    } catch {
      // Ignore if document is unavailable.
    }
    return () => {
      try {
        document.removeEventListener('pointerdown', onPointerDown);
        document.removeEventListener('keydown', onKeyDown);
      } catch {
        // Ignore cleanup errors on unmount.
      }
    };
  }, [open]);

  const onButtonKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    try {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setOpen(true);
        const toLast = e.key === 'ArrowUp';
        if (focusFrameRef.current !== null) {
          cancelAnimationFrame(focusFrameRef.current);
        }
        focusFrameRef.current = requestAnimationFrame(() => {
          focusFrameRef.current = null;
          focusItem(menuRef.current, toLast ? -1 : 0);
        });
      }
    } catch {
      // Ignore keyboard handler errors.
    }
  };

  return (
    <div
      ref={rootRef}
      className="relative inline-flex max-w-full p-[0px]!"
      onBlur={(e) => {
        // Only focus moving to another element outside closes it (Tab out).
        // A mouse press moves focus nowhere in Safari (relatedTarget null);
        // closing then would drop the click on an item, and the pointerdown
        // listener already handles clicks outside.
        try {
          const next = e.relatedTarget as Node | null;
          if (next && !rootRef.current?.contains(next)) setOpen(false);
        } catch {
          setOpen(false);
        }
      }}
    >
      <Button
        ref={buttonRef}
        type="button"
        variant="outline"
        size="sm"
        wrap
        id="shortfilter"
        className="justify-between text-left"
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={onButtonKeyDown}
      >
        <span>{safeLabel}</span>
        <BsChevronDown
          aria-hidden="true"
          className={cn(
            'shrink-0 text-[10px] opacity-80 transition-transform duration-150',
            open && 'rotate-180'
          )}
        />
      </Button>
      <div
        ref={menuRef}
        id={menuId}
        className={cn(
          'dropdown-menu absolute top-full z-[1000] mt-[4px] min-w-[12rem] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface p-[4px] text-left text-fg-primary shadow-[0_10px_25px_rgba(15,23,42,0.18)]',
          open ? 'show block!' : 'hidden!'
        )}
        style={
          open
            ? {
                ...(alignStart ? { left: 0 } : { right: 0 }),
                maxWidth: `calc(100vw - ${2 * EDGE_PX}px)`,
              }
            : undefined
        }
      >
        <ul className="m-[0px]! flex! list-none flex-col! gap-[2px] p-[0px]!">
          {safeItems.map((item) => (
            <li key={item.href} className="block! w-full">
              <Link
                href={item.href}
                data-slot="link"
                className={cn(
                  'dropdown-item flex min-h-[44px] w-full items-center rounded-[6px] px-3 py-2 text-left text-[14px] leading-snug whitespace-normal no-underline transition-colors sm:min-h-[38px]',
                  item.active
                    ? 'bg-brand font-semibold text-brand-fg! hover:bg-brand-hover hover:text-brand-fg! focus-visible:bg-brand-hover focus-visible:text-brand-fg!'
                    : 'font-normal text-fg-primary! hover:bg-elevated hover:text-fg-primary! focus-visible:bg-elevated focus-visible:text-fg-primary!'
                )}
                aria-current={item.active ? 'true' : undefined}
                onClick={() => setOpen(false)}
              >
                {item.label}
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
