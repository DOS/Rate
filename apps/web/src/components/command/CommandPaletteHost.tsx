'use client';

import { Suspense, lazy, useEffect, useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  isPlainRecord,
  readSafeOwnProp,
  sanitizeInlineText,
} from '@/lib/client-guards';

export const COMMAND_PALETTE_DIALOG_ID = 'rate-global-command-palette';
export const COMMAND_PALETTE_OPEN_EVENT = 'rate:command-palette-open';

const MAX_INITIAL_QUERY_LEN = 500;

const LazyGlobalCommandPalette = lazy(() => import('./GlobalCommandPalette'));

let paletteOpen = false;
let paletteInitialQuery = '';
let pendingReturnFocusElement: HTMLElement | null = null;
const openListeners = new Set<() => void>();

function notifyOpenListeners(): void {
  for (const listener of Array.from(openListeners)) {
    try {
      listener();
    } catch {
      // Isolate subscriber errors so remaining listeners still receive updates.
    }
  }
}

function captureCurrentActiveElement(): void {
  if (typeof document === 'undefined' || document === null) return;
  try {
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement
    ) {
      pendingReturnFocusElement = active;
    }
  } catch {
    // Ignore restricted DOM focus read failures.
  }
}

export function sanitizeCommandPaletteInitialQuery(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  if (HAS_LONE_SURROGATE_RE.test(raw) || HAS_CONTROL_CHAR_RE.test(raw)) {
    return sanitizeInlineText(raw, MAX_INITIAL_QUERY_LEN, true);
  }
  return sanitizeInlineText(raw, MAX_INITIAL_QUERY_LEN, true);
}

export function getCommandPaletteOpenSnapshot(): boolean {
  return paletteOpen;
}

export function getCommandPaletteServerSnapshot(): boolean {
  return false;
}

export function getCommandPaletteInitialQuery(): string {
  return paletteInitialQuery;
}

export function consumeCommandPaletteReturnFocus(): HTMLElement | null {
  const target = pendingReturnFocusElement;
  pendingReturnFocusElement = null;
  return target;
}

export function subscribeCommandPaletteOpen(listener: () => void): () => void {
  openListeners.add(listener);
  return () => {
    openListeners.delete(listener);
  };
}

export function openCommandPalette(initialQuery?: unknown): void {
  const cleanQuery = sanitizeCommandPaletteInitialQuery(initialQuery);
  if (!paletteOpen) {
    captureCurrentActiveElement();
  }
  const nextChanged = !paletteOpen || paletteInitialQuery !== cleanQuery;
  paletteOpen = true;
  paletteInitialQuery = cleanQuery;
  if (nextChanged) {
    notifyOpenListeners();
  }
}

export function closeCommandPalette(): void {
  if (!paletteOpen && paletteInitialQuery === '') return;
  paletteOpen = false;
  paletteInitialQuery = '';
  notifyOpenListeners();
}

export function toggleCommandPalette(): void {
  if (paletteOpen) {
    closeCommandPalette();
  } else {
    openCommandPalette();
  }
}

export function resetCommandPaletteStoreForTests(): void {
  paletteOpen = false;
  paletteInitialQuery = '';
  pendingReturnFocusElement = null;
  openListeners.clear();
}

export function isCommandPaletteShortcutEvent(event: unknown): boolean {
  if (event === null || typeof event !== 'object') return false;
  try {
    const candidate = event as {
      readonly key?: unknown;
      readonly metaKey?: unknown;
      readonly ctrlKey?: unknown;
      readonly altKey?: unknown;
      readonly shiftKey?: unknown;
      readonly repeat?: unknown;
      readonly isComposing?: unknown;
      readonly defaultPrevented?: unknown;
    };
    if (
      candidate.defaultPrevented === true ||
      candidate.repeat === true ||
      candidate.altKey === true ||
      candidate.shiftKey === true ||
      candidate.isComposing === true
    ) {
      return false;
    }
    const hasMeta = candidate.metaKey === true;
    const hasCtrl = candidate.ctrlKey === true;
    if (!hasMeta && !hasCtrl) return false;
    return (
      typeof candidate.key === 'string' && candidate.key.toLowerCase() === 'k'
    );
  } catch {
    return false;
  }
}

export interface CommandPaletteTriggerProps {
  readonly compact?: boolean;
  readonly className?: string;
  readonly onActivated?: () => void;
}

/**
 * Lightweight header trigger for the Top-Layer Cmd+K Command Palette (DOS/Rate#4213).
 * Intentionally omits `aria-expanded` and `aria-haspopup` so header disclosure and
 * popup selectors (`button[aria-expanded]`, `!navHtml.includes('aria-haspopup=')`)
 * stay conflict-free, while keeping visible text as an exact prefix of `aria-label` (WCAG 2.5.3).
 */
export function CommandPaletteTrigger({
  compact = false,
  className,
  onActivated,
}: CommandPaletteTriggerProps) {
  const t = useTranslations('rate.nav');

  const handleClick = () => {
    onActivated?.();
    openCommandPalette();
  };

  const searchGlyph = (
    <svg
      viewBox="0 0 16 16"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      <circle cx="7" cy="7" r="4.75" />
      <path d="M10.5 10.5L14 14" />
    </svg>
  );

  if (compact) {
    return (
      <button
        type="button"
        data-testid="cmd-palette-trigger-compact"
        aria-label={t('cmdTriggerAria')}
        onClick={handleClick}
        className={
          className ??
          'inline-flex h-[36px] min-h-[36px] w-[36px] min-w-[36px] cursor-pointer items-center justify-center rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface p-[0px] text-fg-primary transition-colors hover:border-[var(--rate-border-strong)] hover:bg-[var(--rate-bg-elevated)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring'
        }
      >
        {searchGlyph}
      </button>
    );
  }

  return (
    <button
      type="button"
      data-testid="cmd-palette-trigger"
      aria-label={t('cmdTriggerAria')}
      onClick={handleClick}
      className={
        className ??
        'inline-flex h-[36px] min-h-[36px] cursor-pointer items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-strong bg-surface px-[10px] py-[4px] text-[13px] font-semibold whitespace-nowrap text-fg-secondary transition-colors hover:border-[var(--rate-crimson-text)] hover:bg-[var(--rate-bg-elevated)] hover:text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring'
      }
    >
      {searchGlyph}
      <span className="min-[992px]:hidden min-[1280px]:inline">
        {t('cmdTriggerBtn')}
      </span>
      <kbd
        aria-hidden="true"
        className="hidden rounded-[4px] border-[1px] border-solid border-border-subtle bg-[var(--rate-bg-elevated)] px-[5px] py-[1px] font-mono text-[11px] leading-[1.2] font-semibold text-fg-muted min-[992px]:inline-block"
      >
        ⌘K
      </kbd>
    </button>
  );
}

/**
 * Lazy host mounted once in PageShell. Always closed on SSR and initial paint
 * (0 modal DOM bytes, 0.000 CLS); listens for Cmd+K / Ctrl+K and custom window
 * events, loading `GlobalCommandPalette` strictly on first invocation.
 */
export default function CommandPaletteHost() {
  const open = useSyncExternalStore(
    subscribeCommandPaletteOpen,
    getCommandPaletteOpenSnapshot,
    getCommandPaletteServerSnapshot
  );
  const initialQuery = useSyncExternalStore(
    subscribeCommandPaletteOpen,
    getCommandPaletteInitialQuery,
    () => ''
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isCommandPaletteShortcutEvent(event)) return;
      event.preventDefault();
      toggleCommandPalette();
    };
    const onCustomOpen = (event: Event) => {
      let queryArg: unknown;
      try {
        const rawDetail = (event as CustomEvent<unknown>).detail;
        if (isPlainRecord(rawDetail)) {
          queryArg = readSafeOwnProp(rawDetail, 'query');
        } else if (typeof rawDetail === 'string') {
          queryArg = rawDetail;
        }
      } catch {
        queryArg = undefined;
      }
      openCommandPalette(queryArg);
    };

    try {
      document.addEventListener('keydown', onKeyDown);
      window.addEventListener(COMMAND_PALETTE_OPEN_EVENT, onCustomOpen);
    } catch {
      return;
    }

    return () => {
      try {
        document.removeEventListener('keydown', onKeyDown);
        window.removeEventListener(COMMAND_PALETTE_OPEN_EVENT, onCustomOpen);
      } catch {
        // Ignore cleanup failures in restricted DOM environments.
      }
    };
  }, []);

  if (!open) {
    return null;
  }

  return (
    <Suspense fallback={null}>
      <LazyGlobalCommandPalette
        initialQuery={initialQuery}
        onClose={closeCommandPalette}
      />
    </Suspense>
  );
}
