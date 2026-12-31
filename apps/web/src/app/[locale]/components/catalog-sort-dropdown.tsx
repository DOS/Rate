'use client';

import { SpriteIcon } from '@/components/elementary/IconSprite';
import { IntentLink } from '@/components/elementary/IntentLink';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLink,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  forEachOwnArrayEntry,
  isPlainRecord,
  readSafeOwnProp,
  sanitizeInlineText,
} from '@/lib/client-guards';
import { cn } from '@/lib/utils';

export interface CatalogSortItem {
  href: string;
  label: string;
  active: boolean;
}

export interface CatalogSortDropdownProps {
  label: string;
  items: CatalogSortItem[];
}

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

/**
 * The catalogue's sort menu, built on the native popover DropdownMenu primitive
 * (DOS/Rate#3593) and styled with Tailwind CSS v4 (DOS/Rate#2181).
 * Opens with a click or ArrowDown/ArrowUp, moves between items with the arrow
 * keys, Home and End, and closes on a pick, light-dismiss outside click, Escape
 * (focus returns to the trigger) or Tab leaving the menu.
 */
export default function CatalogSortDropdown({
  label,
  items,
}: CatalogSortDropdownProps) {
  const safeLabel = sanitizeInlineText(label, 120, true);
  const safeItems = sanitizeCatalogSortItems(items);

  return (
    <DropdownMenu
      triggerId="shortfilter"
      className="inline-flex max-w-full p-[0px]!"
    >
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          wrap
          id="shortfilter"
          className="group inline-flex min-h-[44px] cursor-pointer items-center justify-between gap-1.5 border font-semibold text-left transition-colors select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none sm:min-h-9"
        >
          <span>{safeLabel}</span>
          <SpriteIcon
            name="chevronDown"
            aria-hidden="true"
            className="shrink-0 text-[12px] opacity-80 transition-transform duration-150 group-aria-expanded:rotate-180 motion-reduce:transition-none"
          />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[12rem] p-[4px]">
        {safeItems.map((item) => (
          <DropdownMenuLink
            key={item.href}
            asChild
            className={cn(
              'min-h-[44px] rounded-[6px] border-0 px-3 py-2 text-[14px] leading-snug sm:min-h-[38px]',
              item.active
                ? 'bg-brand font-semibold text-brand-fg! hover:bg-brand-hover hover:text-brand-fg! focus-visible:bg-brand-hover focus-visible:text-brand-fg!'
                : 'bg-[transparent] font-normal text-fg-primary! hover:bg-elevated hover:text-fg-primary! focus-visible:bg-elevated focus-visible:text-fg-primary!'
            )}
          >
            <IntentLink
              href={item.href}
              rel="nofollow"
              aria-current={item.active ? 'true' : undefined}
            >
              {item.label}
            </IntentLink>
          </DropdownMenuLink>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
