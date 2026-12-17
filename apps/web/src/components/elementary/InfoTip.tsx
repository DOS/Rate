'use client';

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { CatalogUiIcon } from '@/components/elementary/CatalogUiIcon';
import { cn } from '@/lib/utils';

/**
 * Lightweight accessible info (i) button powered by the native HTML Top-Layer
 * Popover API (`popover="auto"`, DOS/Rate#1946, #4225).
 *
 * - Tap/click uses native `popoverTarget` + `popoverTargetAction="toggle"` with
 *   built-in light-dismiss and Escape handling, escaping `overflow: hidden`
 *   ancestors cleanly in the Top Layer.
 * - Mouse hover and keyboard `:focus-visible` open the tooltip per WCAG 1.4.13
 *   (hoverable, persistent, Escape-dismissible until pointer/focus leaves).
 * - Positions via progressive CSS Anchor Positioning (`anchor-name` +
 *   `position-area: block-end span-all` + `position-try-fallbacks: flip-block`)
 *   with a viewport-clamped `position: fixed` fallback for runtimes without
 *   CSS Anchor Positioning.
 */
const UNSAFE_TEXT_RE = /[\p{Cc}\p{Cs}]+/gu;
const ANCHOR_STRIP_RE = /[^a-zA-Z0-9_-]+/g;
const HOVER_CLOSE_DELAY_MS = 90;
const FALLBACK_GAP_PX = 6;
const FALLBACK_VIEWPORT_MARGIN_PX = 12;

export const sanitizeInfoTipText = (value: unknown): string =>
  typeof value === 'string' ? value.replace(UNSAFE_TEXT_RE, '').trim() : '';

export function buildInfoTipAnchorName(rawId: unknown): string {
  const cleaned =
    typeof rawId === 'string'
      ? rawId.replace(ANCHOR_STRIP_RE, '').slice(0, 48)
      : '';
  return `--rate-tip-${cleaned || 'anchor'}`;
}

export interface InfoTipRectLike {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly width: number;
  readonly height: number;
}

export interface InfoTipFallbackPosition {
  readonly top: number;
  readonly left: number;
  readonly placement: 'bottom' | 'top';
}

/**
 * Pure viewport-clamped positioner used when CSS Anchor Positioning is
 * unavailable (e.g., Firefox / older Safari). Guarantees the tooltip stays
 * within `[marginPx, viewport.width - bubble.width - marginPx]` horizontally
 * and flips above the trigger when insufficient vertical space remains below.
 */
export function computeInfoTipFallbackPosition(
  triggerRect: InfoTipRectLike,
  bubbleSize: { readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number },
  options?: { readonly gapPx?: number; readonly marginPx?: number }
): InfoTipFallbackPosition {
  const gap = Math.max(0, options?.gapPx ?? FALLBACK_GAP_PX);
  const margin = Math.max(0, options?.marginPx ?? FALLBACK_VIEWPORT_MARGIN_PX);
  const safeVw =
    Number.isFinite(viewport.width) && viewport.width > 0
      ? viewport.width
      : 390;
  const safeVh =
    Number.isFinite(viewport.height) && viewport.height > 0
      ? viewport.height
      : 844;
  const safeW =
    Number.isFinite(bubbleSize.width) && bubbleSize.width > 0
      ? Math.min(bubbleSize.width, Math.max(0, safeVw - margin * 2))
      : 0;
  const safeH =
    Number.isFinite(bubbleSize.height) && bubbleSize.height > 0
      ? bubbleSize.height
      : 0;

  const triggerCenterX = triggerRect.left + triggerRect.width / 2;
  const maxLeft = Math.max(margin, safeVw - safeW - margin);
  const idealLeft = triggerCenterX - safeW / 2;
  const clampedLeft = Math.round(
    Math.min(maxLeft, Math.max(margin, idealLeft))
  );

  const spaceBelow = safeVh - triggerRect.bottom - gap - margin;
  const spaceAbove = triggerRect.top - gap - margin;
  const placeTop = safeH > 0 && spaceBelow < safeH && spaceAbove >= spaceBelow;

  const rawTop = placeTop
    ? triggerRect.top - gap - safeH
    : triggerRect.bottom + gap;
  const maxTop = Math.max(margin, safeVh - safeH - margin);
  const clampedTop = Math.round(Math.min(maxTop, Math.max(margin, rawTop)));

  return {
    top: clampedTop,
    left: clampedLeft,
    placement: placeTop ? 'top' : 'bottom',
  };
}

/**
 * Returns true if an unrelated native popover (not this tooltip and not another
 * InfoTip) is currently open in the top layer, so passive pointer hover does
 * not light-dismiss an active menu or dropdown.
 */
export function hasUnrelatedOpenPopover(
  selfEl: Element | null,
  root:
    Pick<Document, 'querySelectorAll'> | null | undefined = typeof document !==
  'undefined'
    ? document
    : null
): boolean {
  if (!root || typeof root.querySelectorAll !== 'function') return false;
  try {
    const openPopovers = root.querySelectorAll('[popover]:popover-open');
    for (let i = 0; i < openPopovers.length; i += 1) {
      const el = openPopovers[i];
      if (!el || el === selfEl) continue;
      if (!el.hasAttribute('data-infotip-popover')) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function supportsNativePopover(el: HTMLElement | null): boolean {
  return Boolean(
    el &&
    typeof el.showPopover === 'function' &&
    typeof el.hidePopover === 'function'
  );
}

function supportsCssAnchorPositioning(): boolean {
  if (typeof CSS === 'undefined' || typeof CSS.supports !== 'function') {
    return false;
  }
  try {
    return (
      CSS.supports('anchor-name', '--a') &&
      CSS.supports('position-area', 'block-end')
    );
  } catch {
    return false;
  }
}

type AnchorStyle = CSSProperties & {
  anchorName?: string;
  positionAnchor?: string;
};

export interface InfoTipProps {
  readonly label: string;
  readonly text: string;
  readonly testId?: string;
  readonly className?: string;
}

export default function InfoTip({
  label,
  text,
  testId,
  className,
}: InfoTipProps) {
  const [open, setOpen] = useState(false);
  const [fallbackPopover, setFallbackPopover] = useState(false);
  const [fallbackCoords, setFallbackCoords] =
    useState<InfoTipFallbackPosition | null>(null);

  const rootRef = useRef<HTMLSpanElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const bubbleRef = useRef<HTMLSpanElement>(null);
  const pinnedRef = useRef(false);
  const hoverInsideTriggerRef = useRef(false);
  const hoverInsideBubbleRef = useRef(false);
  const hoverOpenedRef = useRef(false);
  const dismissedRef = useRef(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const tipId = useId();
  const anchorIdent = buildInfoTipAnchorName(tipId);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const syncFallbackPosition = useCallback(() => {
    if (supportsCssAnchorPositioning()) {
      setFallbackCoords(null);
      return;
    }
    const btn = btnRef.current;
    const bubble = bubbleRef.current;
    if (!btn || !bubble || typeof window === 'undefined') return;
    try {
      const triggerRect = btn.getBoundingClientRect();
      const bubbleRect = bubble.getBoundingClientRect();
      const next = computeInfoTipFallbackPosition(
        triggerRect,
        {
          width: bubbleRect.width || bubble.offsetWidth || 260,
          height: bubbleRect.height || bubble.offsetHeight || 64,
        },
        { width: window.innerWidth, height: window.innerHeight }
      );
      bubble.style.top = `${next.top}px`;
      bubble.style.left = `${next.left}px`;
      setFallbackCoords(next);
    } catch {
      // Ignore layout measurement failures in restricted DOM environments.
    }
  }, []);

  const showTip = useCallback(() => {
    const bubble = bubbleRef.current;
    if (!bubble) return;
    // Compute fallback coords synchronously before entering top layer so
    // browsers without CSS Anchor Positioning never flash at (0, 0).
    syncFallbackPosition();
    if (supportsNativePopover(bubble)) {
      try {
        if (!bubble.matches(':popover-open')) {
          bubble.showPopover();
        }
      } catch {
        setFallbackPopover(true);
        setOpen(true);
      }
    } else {
      setFallbackPopover(true);
      setOpen(true);
    }
  }, [syncFallbackPosition]);

  const hideTip = useCallback(() => {
    clearCloseTimer();
    const bubble = bubbleRef.current;
    pinnedRef.current = false;
    hoverOpenedRef.current = false;
    if (!bubble) {
      setOpen(false);
      return;
    }
    if (supportsNativePopover(bubble)) {
      try {
        if (bubble.matches(':popover-open')) {
          bubble.hidePopover();
        }
      } catch {
        setOpen(false);
      }
    } else {
      setOpen(false);
    }
  }, [clearCloseTimer]);

  const scheduleHoverClose = useCallback(() => {
    clearCloseTimer();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      if (
        !pinnedRef.current &&
        !hoverInsideTriggerRef.current &&
        !hoverInsideBubbleRef.current
      ) {
        hideTip();
      }
    }, HOVER_CLOSE_DELAY_MS);
  }, [clearCloseTimer, hideTip]);

  useEffect(() => {
    return () => {
      clearCloseTimer();
    };
  }, [clearCloseTimer]);

  // Listen to native popover `toggle` events to stay synchronized with
  // light-dismiss, Escape, and `popoverTarget` click/tap toggles.
  useEffect(() => {
    const bubble = bubbleRef.current;
    if (!bubble) return;
    if (!supportsNativePopover(bubble)) {
      setFallbackPopover(true);
      return;
    }
    const onBeforeToggle = (event: Event) => {
      if ((event as Event & { newState?: string }).newState === 'open') {
        syncFallbackPosition();
      }
    };
    const onToggle = (event: Event) => {
      const nextOpen =
        (event as Event & { newState?: string }).newState === 'open' ||
        bubble.matches(':popover-open');
      setOpen(nextOpen);
      if (nextOpen) {
        syncFallbackPosition();
      } else {
        pinnedRef.current = false;
        hoverOpenedRef.current = false;
      }
    };
    bubble.addEventListener('beforetoggle', onBeforeToggle);
    bubble.addEventListener('toggle', onToggle);
    return () => {
      bubble.removeEventListener('beforetoggle', onBeforeToggle);
      bubble.removeEventListener('toggle', onToggle);
    };
  }, [syncFallbackPosition]);

  // Keep fallback-positioned popovers aligned on resize/scroll and handle
  // Escape dismissal cleanly (WCAG 1.4.13) across hover/focus/pinned states.
  useEffect(() => {
    if (!open) return;
    syncFallbackPosition();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      dismissedRef.current = true;
      pinnedRef.current = false;
      hoverOpenedRef.current = false;
      if (fallbackPopover) {
        e.preventDefault();
        setOpen(false);
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      if (!fallbackPopover) return;
      const target = e.target as Node | null;
      if (
        target &&
        !rootRef.current?.contains(target) &&
        !bubbleRef.current?.contains(target)
      ) {
        hideTip();
      }
    };
    const onViewportChange = () => {
      syncFallbackPosition();
    };
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('resize', onViewportChange, { passive: true });
    window.addEventListener('scroll', onViewportChange, {
      capture: true,
      passive: true,
    });
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [open, fallbackPopover, hideTip, syncFallbackPosition]);

  const handleTriggerPointerEnter = (
    e: ReactPointerEvent<HTMLButtonElement>
  ) => {
    if (e.pointerType === 'touch') return;
    hoverInsideTriggerRef.current = true;
    clearCloseTimer();
    if (dismissedRef.current || open) return;
    if (hasUnrelatedOpenPopover(bubbleRef.current)) return;
    hoverOpenedRef.current = true;
    showTip();
  };

  const handleTriggerPointerLeave = (
    e: ReactPointerEvent<HTMLButtonElement>
  ) => {
    if (e.pointerType === 'touch') return;
    hoverInsideTriggerRef.current = false;
    dismissedRef.current = false;
    if (!pinnedRef.current) {
      scheduleHoverClose();
    }
  };

  const handleBubblePointerEnter = (e: ReactPointerEvent<HTMLSpanElement>) => {
    if (e.pointerType === 'touch') return;
    hoverInsideBubbleRef.current = true;
    clearCloseTimer();
  };

  const handleBubblePointerLeave = (e: ReactPointerEvent<HTMLSpanElement>) => {
    if (e.pointerType === 'touch') return;
    hoverInsideBubbleRef.current = false;
    if (!hoverInsideTriggerRef.current) {
      dismissedRef.current = false;
    }
    if (!pinnedRef.current) {
      scheduleHoverClose();
    }
  };

  const safeLabel = sanitizeInfoTipText(label);
  const safeText = sanitizeInfoTipText(text);
  const safeTestId = testId
    ? sanitizeInfoTipText(testId) || undefined
    : undefined;

  const triggerStyle: AnchorStyle = {
    anchorName: anchorIdent,
    marginBlock: '-4px',
    cursor: 'help',
    border: 0,
  };
  const popoverStyle: AnchorStyle = {
    positionAnchor: anchorIdent,
    inset: 'auto',
    width: 'max-content',
    maxWidth: 'min(296px, calc(100% - 24px))',
    boxShadow: '0 14px 32px -12px rgb(15 23 42 / 0.38)',
    textWrap: 'pretty',
    letterSpacing: 'normal',
    textTransform: 'none',
    ...(fallbackPopover
      ? {
          display: open ? 'block' : 'none',
          zIndex: 1060,
          ...(open ? { opacity: 1, transform: 'none' } : {}),
        }
      : {}),
    ...(fallbackCoords
      ? { top: `${fallbackCoords.top}px`, left: `${fallbackCoords.left}px` }
      : {}),
  };

  return (
    <span
      ref={rootRef}
      className={cn(
        'rate-infotip relative inline-flex items-center',
        className
      )}
      data-testid={safeTestId}
    >
      <button
        ref={btnRef}
        type="button"
        className={cn(
          'rate-infotip-btn inline-flex h-[24px] w-[24px] items-center justify-center rounded-full bg-transparent p-[0px] text-[15px] leading-none text-fg-secondary transition-colors hover:text-fg-primary focus-visible:text-fg-primary motion-reduce:transition-none',
          open && 'text-fg-primary'
        )}
        style={triggerStyle}
        aria-label={safeLabel}
        aria-describedby={tipId}
        popoverTarget={tipId}
        popoverTargetAction="toggle"
        data-open={open ? 'true' : undefined}
        onPointerEnter={handleTriggerPointerEnter}
        onPointerLeave={handleTriggerPointerLeave}
        onFocus={() => {
          let isKeyboardFocus = false;
          try {
            isKeyboardFocus = Boolean(
              btnRef.current?.matches(':focus-visible')
            );
          } catch {
            isKeyboardFocus = false;
          }
          if (!isKeyboardFocus || dismissedRef.current || open) return;
          if (hasUnrelatedOpenPopover(bubbleRef.current)) return;
          hoverOpenedRef.current = true;
          showTip();
        }}
        onBlur={() => {
          if (!hoverInsideTriggerRef.current && !hoverInsideBubbleRef.current) {
            dismissedRef.current = false;
          }
          if (
            !pinnedRef.current &&
            !hoverInsideTriggerRef.current &&
            !hoverInsideBubbleRef.current
          ) {
            hideTip();
          }
        }}
        onClick={(e) => {
          dismissedRef.current = false;
          const bubble = bubbleRef.current;
          if (!supportsNativePopover(bubble)) {
            if (open) {
              hideTip();
            } else {
              pinnedRef.current = true;
              showTip();
            }
            return;
          }
          // If mouse hover opened the popover and the user clicks to pin it,
          // keep it open instead of letting native toggle immediately hide it.
          if (hoverOpenedRef.current && !pinnedRef.current && open) {
            e.preventDefault();
            pinnedRef.current = true;
            hoverOpenedRef.current = false;
            return;
          }
          // Native `popoverTarget` toggles open <-> closed; mirror pin state.
          pinnedRef.current = !open;
          hoverOpenedRef.current = false;
        }}
      >
        <CatalogUiIcon name="infoCircle" aria-hidden="true" />
      </button>
      <span
        ref={bubbleRef}
        id={tipId}
        role="tooltip"
        popover="auto"
        data-infotip-popover="true"
        className="rate-infotip-bubble rt-tip fixed m-[0px] rounded-[10px] border border-border-strong bg-surface px-[12px] py-[9px] text-left text-[13px] leading-[1.45] font-medium break-words whitespace-normal text-fg-primary"
        style={popoverStyle}
        data-popover-fallback={fallbackPopover ? 'true' : undefined}
        data-open={open ? 'true' : undefined}
        onPointerEnter={handleBubblePointerEnter}
        onPointerLeave={handleBubblePointerLeave}
      >
        {safeText}
      </span>
    </span>
  );
}
