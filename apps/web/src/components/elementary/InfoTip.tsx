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
const UNSAFE_TEXT_RE = /[\p{Cc}\p{Cf}\p{Cs}]+/gu;
const ANCHOR_STRIP_RE = /[^a-zA-Z0-9_-]+/g;
export const MAX_INFOTIP_TEXT_LENGTH = 1000;
export const HOVER_CLOSE_DELAY_MS = 90;
const FALLBACK_GAP_PX = 6;
const FALLBACK_VIEWPORT_MARGIN_PX = 12;
const MAX_OPEN_POPOVER_SCAN = 1024;

function sliceSurrogateSafe(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  if (maxLength <= 0) return '';
  let end = maxLength;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function readFiniteNumberProp(
  source: unknown,
  key: string,
  fallback: number
): number {
  if (source === null || typeof source !== 'object') return fallback;
  try {
    const value = (source as Record<string, unknown>)[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      return normalizeZero(value);
    }
  } catch {
    return fallback;
  }
  return fallback;
}

export const sanitizeInfoTipText = (value: unknown): string => {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(UNSAFE_TEXT_RE, '').trim();
  if (!cleaned) return '';
  return sliceSurrogateSafe(cleaned, MAX_INFOTIP_TEXT_LENGTH).trim();
};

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
  const rawGap = readFiniteNumberProp(options, 'gapPx', FALLBACK_GAP_PX);
  const gap = rawGap >= 0 ? rawGap : 0;
  const rawMargin = readFiniteNumberProp(
    options,
    'marginPx',
    FALLBACK_VIEWPORT_MARGIN_PX
  );
  const margin = rawMargin >= 0 ? rawMargin : 0;

  const rawVw = readFiniteNumberProp(viewport, 'width', 390);
  const safeVw = rawVw > 0 ? rawVw : 390;
  const rawVh = readFiniteNumberProp(viewport, 'height', 844);
  const safeVh = rawVh > 0 ? rawVh : 844;

  const maxBubbleWidth = Math.max(0, safeVw - margin * 2);
  const rawBubbleW = readFiniteNumberProp(bubbleSize, 'width', 0);
  const safeW = rawBubbleW > 0 ? Math.min(rawBubbleW, maxBubbleWidth) : 0;
  const rawBubbleH = readFiniteNumberProp(bubbleSize, 'height', 0);
  const safeH = rawBubbleH > 0 ? rawBubbleH : 0;

  const safeTriggerLeft = readFiniteNumberProp(triggerRect, 'left', 0);
  const rawTriggerW = readFiniteNumberProp(triggerRect, 'width', 0);
  const safeTriggerW = rawTriggerW >= 0 ? rawTriggerW : 0;
  const safeTriggerTop = readFiniteNumberProp(triggerRect, 'top', 0);
  const rawTriggerH = readFiniteNumberProp(triggerRect, 'height', 0);
  const safeTriggerH = rawTriggerH >= 0 ? rawTriggerH : 0;
  const defaultBottom = Number.isFinite(safeTriggerTop + safeTriggerH)
    ? safeTriggerTop + safeTriggerH
    : safeTriggerTop;
  const safeTriggerBottom = readFiniteNumberProp(
    triggerRect,
    'bottom',
    defaultBottom
  );

  const triggerCenterX = safeTriggerLeft + safeTriggerW / 2;
  const maxLeftCandidate = safeVw - safeW - margin;
  const maxLeft = Number.isFinite(maxLeftCandidate)
    ? Math.max(margin, maxLeftCandidate)
    : margin;
  const idealLeft = Number.isFinite(triggerCenterX)
    ? triggerCenterX - safeW / 2
    : margin;
  const boundedLeft = Number.isFinite(idealLeft)
    ? Math.min(maxLeft, Math.max(margin, idealLeft))
    : margin;
  const clampedLeft = normalizeZero(
    Number.isFinite(boundedLeft) ? Math.round(boundedLeft) : Math.round(margin)
  );

  const spaceBelow = safeVh - safeTriggerBottom - gap - margin;
  const spaceAbove = safeTriggerTop - gap - margin;
  const placeTop =
    safeH > 0 &&
    Number.isFinite(spaceBelow) &&
    Number.isFinite(spaceAbove) &&
    spaceBelow < safeH &&
    spaceAbove >= spaceBelow;

  const rawTop = placeTop
    ? safeTriggerTop - gap - safeH
    : safeTriggerBottom + gap;
  const maxTopCandidate = safeVh - safeH - margin;
  const maxTop = Number.isFinite(maxTopCandidate)
    ? Math.max(margin, maxTopCandidate)
    : margin;
  const boundedTop = Number.isFinite(rawTop)
    ? Math.min(maxTop, Math.max(margin, rawTop))
    : margin;
  const clampedTop = normalizeZero(
    Number.isFinite(boundedTop) ? Math.round(boundedTop) : Math.round(margin)
  );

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
  if (!root || typeof root !== 'object') return false;
  try {
    if (typeof root.querySelectorAll !== 'function') return false;
    const openPopovers = root.querySelectorAll('[popover]:popover-open');
    if (!openPopovers || typeof openPopovers.length !== 'number') return false;
    const count = Number.isFinite(openPopovers.length)
      ? Math.min(
          Math.max(0, Math.floor(openPopovers.length)),
          MAX_OPEN_POPOVER_SCAN
        )
      : 0;
    for (let i = 0; i < count; i += 1) {
      const el = openPopovers[i];
      if (!el || el === selfEl) continue;
      if (
        typeof el.hasAttribute !== 'function' ||
        !el.hasAttribute('data-infotip-popover')
      ) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

export function supportsNativePopover(el: unknown): boolean {
  if (!el || typeof el !== 'object') return false;
  try {
    const candidate = el as Partial<HTMLElement>;
    return (
      typeof candidate.showPopover === 'function' &&
      typeof candidate.hidePopover === 'function'
    );
  } catch {
    return false;
  }
}

export function isPopoverOpenSafe(el: unknown): boolean {
  if (!el || typeof el !== 'object') return false;
  try {
    const candidate = el as Partial<HTMLElement>;
    return (
      typeof candidate.matches === 'function' &&
      Boolean(candidate.matches(':popover-open'))
    );
  } catch {
    return false;
  }
}

export function readToggleEventNewState(
  event: unknown
): 'open' | 'closed' | null {
  if (!event || typeof event !== 'object') return null;
  try {
    const newState = (event as { newState?: unknown }).newState;
    if (newState === 'open' || newState === 'closed') {
      return newState;
    }
    return null;
  } catch {
    return null;
  }
}

export function resolveInfoTipToggleOpen(
  event: unknown,
  bubble: unknown
): boolean {
  const newState = readToggleEventNewState(event);
  if (newState === 'open') return true;
  if (newState === 'closed') return false;
  return isPopoverOpenSafe(bubble);
}

export function shouldDismissInfoTipOnKeyDown(event: unknown): boolean {
  if (!event || typeof event !== 'object') return false;
  try {
    const keyEvent = event as Partial<KeyboardEvent>;
    if (keyEvent.key !== 'Escape') return false;
    if (
      keyEvent.defaultPrevented ||
      keyEvent.altKey ||
      keyEvent.ctrlKey ||
      keyEvent.metaKey ||
      keyEvent.isComposing
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function containsNodeSafe(
  container:
    { readonly contains?: (node: Node | null) => boolean } | null | undefined,
  target: unknown
): boolean {
  if (!container || typeof container !== 'object' || !target) return false;
  try {
    if (typeof container.contains !== 'function') return false;
    return Boolean(container.contains(target as Node));
  } catch {
    return false;
  }
}

export function isOutsideInfoTipPointerTarget(
  event: unknown,
  rootEl:
    { readonly contains?: (node: Node | null) => boolean } | null | undefined,
  bubbleEl:
    { readonly contains?: (node: Node | null) => boolean } | null | undefined
): boolean {
  if (!event || typeof event !== 'object') return false;
  let target: unknown;
  try {
    target = (event as { target?: unknown }).target;
  } catch {
    return false;
  }
  if (!target) return false;
  if (target === rootEl || target === bubbleEl) return false;
  if (containsNodeSafe(rootEl, target)) return false;
  if (containsNodeSafe(bubbleEl, target)) return false;
  return true;
}

export interface InfoTipEventTargetLike {
  readonly addEventListener?: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions
  ) => void;
  readonly removeEventListener?: (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions
  ) => void;
}

export function attachInfoTipPopoverListeners(
  bubble: InfoTipEventTargetLike | null | undefined,
  onBeforeToggle: EventListener,
  onToggle: EventListener
): { readonly toggleAttached: boolean; readonly cleanup: () => void } {
  let beforeToggleAttached = false;
  let toggleAttached = false;

  try {
    if (bubble && typeof bubble.addEventListener === 'function') {
      bubble.addEventListener('beforetoggle', onBeforeToggle);
      beforeToggleAttached = true;
    }
  } catch {
    beforeToggleAttached = false;
  }

  try {
    if (bubble && typeof bubble.addEventListener === 'function') {
      bubble.addEventListener('toggle', onToggle);
      toggleAttached = true;
    }
  } catch {
    toggleAttached = false;
  }

  return {
    toggleAttached,
    cleanup: () => {
      if (beforeToggleAttached) {
        beforeToggleAttached = false;
        try {
          if (bubble && typeof bubble.removeEventListener === 'function') {
            bubble.removeEventListener('beforetoggle', onBeforeToggle);
          }
        } catch {
          // Ignore teardown failures in restricted DOM environments.
        }
      }
      if (toggleAttached) {
        toggleAttached = false;
        try {
          if (bubble && typeof bubble.removeEventListener === 'function') {
            bubble.removeEventListener('toggle', onToggle);
          }
        } catch {
          // Ignore teardown failures in restricted DOM environments.
        }
      }
    },
  };
}

export function attachInfoTipOpenListeners(
  doc: InfoTipEventTargetLike | null | undefined,
  win: InfoTipEventTargetLike | null | undefined,
  handlers: {
    readonly onKeyDown: EventListener;
    readonly onPointerDown: EventListener;
    readonly onViewportChange: EventListener;
  }
): () => void {
  const { onKeyDown, onPointerDown, onViewportChange } = handlers;
  let keydownAttached = false;
  let pointerdownAttached = false;
  let resizeAttached = false;
  let scrollAttached = false;

  try {
    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('keydown', onKeyDown, true);
      keydownAttached = true;
    }
  } catch {
    keydownAttached = false;
  }

  try {
    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('pointerdown', onPointerDown);
      pointerdownAttached = true;
    }
  } catch {
    pointerdownAttached = false;
  }

  try {
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('resize', onViewportChange, { passive: true });
      resizeAttached = true;
    }
  } catch {
    resizeAttached = false;
  }

  try {
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('scroll', onViewportChange, {
        capture: true,
        passive: true,
      });
      scrollAttached = true;
    }
  } catch {
    scrollAttached = false;
  }

  return () => {
    if (keydownAttached) {
      keydownAttached = false;
      try {
        if (doc && typeof doc.removeEventListener === 'function') {
          doc.removeEventListener('keydown', onKeyDown, true);
        }
      } catch {
        // Ignore teardown failures in restricted DOM environments.
      }
    }
    if (pointerdownAttached) {
      pointerdownAttached = false;
      try {
        if (doc && typeof doc.removeEventListener === 'function') {
          doc.removeEventListener('pointerdown', onPointerDown);
        }
      } catch {
        // Ignore teardown failures in restricted DOM environments.
      }
    }
    if (resizeAttached) {
      resizeAttached = false;
      try {
        if (win && typeof win.removeEventListener === 'function') {
          win.removeEventListener('resize', onViewportChange);
        }
      } catch {
        // Ignore teardown failures in restricted DOM environments.
      }
    }
    if (scrollAttached) {
      scrollAttached = false;
      try {
        if (win && typeof win.removeEventListener === 'function') {
          win.removeEventListener('scroll', onViewportChange, true);
        }
      } catch {
        // Ignore teardown failures in restricted DOM environments.
      }
    }
  };
}

export function clearInfoTipCloseTimer(
  closeTimerRef: { current: ReturnType<typeof setTimeout> | null },
  clearTimeoutFn: (timer: ReturnType<typeof setTimeout>) => void = (timer) =>
    clearTimeout(timer)
): void {
  const activeTimer = closeTimerRef.current;
  if (activeTimer === null) return;
  closeTimerRef.current = null;
  try {
    clearTimeoutFn(activeTimer);
  } catch {
    // Ignore timer cancellation failures in restricted runtimes.
  }
}

export function scheduleInfoTipHoverClose(options: {
  readonly closeTimerRef: { current: ReturnType<typeof setTimeout> | null };
  readonly mountedRef: { readonly current: boolean };
  readonly pinnedRef: { readonly current: boolean };
  readonly hoverInsideTriggerRef: { readonly current: boolean };
  readonly hoverInsideBubbleRef: { readonly current: boolean };
  readonly onClose: () => void;
  readonly delayMs?: number;
  readonly setTimeoutFn?: (
    fn: () => void,
    ms: number
  ) => ReturnType<typeof setTimeout>;
  readonly clearTimeoutFn?: (timer: ReturnType<typeof setTimeout>) => void;
}): void {
  const {
    closeTimerRef,
    mountedRef,
    pinnedRef,
    hoverInsideTriggerRef,
    hoverInsideBubbleRef,
    onClose,
    delayMs = HOVER_CLOSE_DELAY_MS,
    setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
    clearTimeoutFn = (timer) => clearTimeout(timer),
  } = options;
  clearInfoTipCloseTimer(closeTimerRef, clearTimeoutFn);
  if (!mountedRef.current) return;
  const safeDelay =
    typeof delayMs === 'number' && Number.isFinite(delayMs) && delayMs >= 0
      ? delayMs
      : HOVER_CLOSE_DELAY_MS;
  try {
    closeTimerRef.current = setTimeoutFn(() => {
      closeTimerRef.current = null;
      if (!mountedRef.current) return;
      if (
        !pinnedRef.current &&
        !hoverInsideTriggerRef.current &&
        !hoverInsideBubbleRef.current
      ) {
        onClose();
      }
    }, safeDelay);
  } catch {
    closeTimerRef.current = null;
  }
}

export function showInfoTipPopover(options: {
  readonly bubble: HTMLElement | null;
  readonly fallbackPopover: boolean;
  readonly fallbackPopoverRef?: { current: boolean };
  readonly syncFallbackPosition: () => void;
  readonly setFallbackPopover: (next: boolean) => void;
  readonly setOpen: (next: boolean) => void;
}): void {
  const {
    bubble,
    fallbackPopover,
    fallbackPopoverRef,
    syncFallbackPosition,
    setFallbackPopover,
    setOpen,
  } = options;
  if (!bubble) return;
  // Compute fallback coords synchronously before entering top layer so
  // browsers without CSS Anchor Positioning never flash at (0, 0).
  syncFallbackPosition();
  if (supportsNativePopover(bubble)) {
    if (fallbackPopover || fallbackPopoverRef?.current) {
      setOpen(true);
      return;
    }
    try {
      if (!isPopoverOpenSafe(bubble)) {
        bubble.showPopover();
      } else {
        setOpen(true);
      }
    } catch {
      if (fallbackPopoverRef) {
        fallbackPopoverRef.current = true;
      }
      setFallbackPopover(true);
      setOpen(true);
    }
  } else {
    if (fallbackPopoverRef) {
      fallbackPopoverRef.current = true;
    }
    setFallbackPopover(true);
    setOpen(true);
  }
}

export function hideInfoTipPopover(options: {
  readonly bubble: HTMLElement | null;
  readonly fallbackPopover: boolean;
  readonly fallbackPopoverRef?: { current: boolean };
  readonly pinnedRef: { current: boolean };
  readonly hoverOpenedRef: { current: boolean };
  readonly clearCloseTimer: () => void;
  readonly setOpen: (next: boolean) => void;
}): void {
  const {
    bubble,
    fallbackPopover,
    fallbackPopoverRef,
    pinnedRef,
    hoverOpenedRef,
    clearCloseTimer,
    setOpen,
  } = options;
  clearCloseTimer();
  pinnedRef.current = false;
  hoverOpenedRef.current = false;
  if (!bubble) {
    setOpen(false);
    return;
  }
  if (
    !fallbackPopover &&
    !fallbackPopoverRef?.current &&
    supportsNativePopover(bubble)
  ) {
    try {
      if (isPopoverOpenSafe(bubble)) {
        bubble.hidePopover();
      }
      if (!isPopoverOpenSafe(bubble)) {
        setOpen(false);
      }
    } catch {
      setOpen(false);
    }
  } else {
    setOpen(false);
  }
}

export function handleInfoTipTriggerClick(
  event: { readonly preventDefault?: () => void } | null | undefined,
  options: {
    readonly bubble: HTMLElement | null;
    readonly open: boolean;
    readonly fallbackPopover: boolean;
    readonly fallbackPopoverRef?: { current: boolean };
    readonly dismissedRef: { current: boolean };
    readonly pinnedRef: { current: boolean };
    readonly hoverOpenedRef: { current: boolean };
    readonly showTip: () => void;
    readonly hideTip: () => void;
  }
): void {
  const {
    bubble,
    open,
    fallbackPopover,
    fallbackPopoverRef,
    dismissedRef,
    pinnedRef,
    hoverOpenedRef,
    showTip,
    hideTip,
  } = options;
  dismissedRef.current = false;
  const useNativePopover =
    !fallbackPopover &&
    !fallbackPopoverRef?.current &&
    supportsNativePopover(bubble);
  if (!useNativePopover) {
    if (supportsNativePopover(bubble)) {
      try {
        if (event && typeof event.preventDefault === 'function') {
          event.preventDefault();
        }
      } catch {
        // Ignore preventDefault errors on synthetic events.
      }
    }
    if (hoverOpenedRef.current && !pinnedRef.current && open) {
      pinnedRef.current = true;
      hoverOpenedRef.current = false;
      return;
    }
    if (open) {
      hideTip();
    } else {
      pinnedRef.current = true;
      hoverOpenedRef.current = false;
      showTip();
    }
    return;
  }
  // If mouse hover opened the popover and the user clicks to pin it,
  // keep it open instead of letting native toggle immediately hide it.
  if (hoverOpenedRef.current && !pinnedRef.current && open) {
    try {
      if (event && typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
    } catch {
      // Ignore preventDefault errors on synthetic events.
    }
    pinnedRef.current = true;
    hoverOpenedRef.current = false;
    return;
  }
  // Native `popoverTarget` toggles open <-> closed; mirror pin state.
  pinnedRef.current = !open;
  hoverOpenedRef.current = false;
}

function supportsCssAnchorPositioning(): boolean {
  if (typeof CSS === 'undefined') {
    return false;
  }
  try {
    return (
      typeof CSS.supports === 'function' &&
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
  const mountedRef = useRef(true);
  const fallbackPopoverRef = useRef(false);
  const pinnedRef = useRef(false);
  const hoverInsideTriggerRef = useRef(false);
  const hoverInsideBubbleRef = useRef(false);
  const hoverOpenedRef = useRef(false);
  const dismissedRef = useRef(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const tipId = useId();
  const anchorIdent = buildInfoTipAnchorName(tipId);

  const clearCloseTimer = useCallback(() => {
    clearInfoTipCloseTimer(closeTimerRef);
  }, []);

  const syncFallbackPosition = useCallback(() => {
    if (!mountedRef.current) return;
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
      const rawBubbleW =
        Number.isFinite(bubbleRect?.width) && bubbleRect.width > 0
          ? bubbleRect.width
          : Number.isFinite(bubble.offsetWidth) && bubble.offsetWidth > 0
            ? bubble.offsetWidth
            : 260;
      const rawBubbleH =
        Number.isFinite(bubbleRect?.height) && bubbleRect.height > 0
          ? bubbleRect.height
          : Number.isFinite(bubble.offsetHeight) && bubble.offsetHeight > 0
            ? bubble.offsetHeight
            : 64;
      const next = computeInfoTipFallbackPosition(
        triggerRect,
        {
          width: rawBubbleW,
          height: rawBubbleH,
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
    showInfoTipPopover({
      bubble: bubbleRef.current,
      fallbackPopover,
      fallbackPopoverRef,
      syncFallbackPosition,
      setFallbackPopover,
      setOpen,
    });
  }, [fallbackPopover, syncFallbackPosition]);

  const hideTip = useCallback(() => {
    hideInfoTipPopover({
      bubble: bubbleRef.current,
      fallbackPopover,
      fallbackPopoverRef,
      pinnedRef,
      hoverOpenedRef,
      clearCloseTimer,
      setOpen,
    });
  }, [clearCloseTimer, fallbackPopover]);

  const scheduleHoverClose = useCallback(() => {
    scheduleInfoTipHoverClose({
      closeTimerRef,
      mountedRef,
      pinnedRef,
      hoverInsideTriggerRef,
      hoverInsideBubbleRef,
      onClose: hideTip,
    });
  }, [hideTip]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearCloseTimer();
    };
  }, [clearCloseTimer]);

  // Listen to native popover `toggle` events to stay synchronized with
  // light-dismiss, Escape, and `popoverTarget` click/tap toggles.
  useEffect(() => {
    const bubble = bubbleRef.current;
    if (!bubble) return;
    if (!supportsNativePopover(bubble)) {
      fallbackPopoverRef.current = true;
      setFallbackPopover(true);
      return;
    }
    const onBeforeToggle = (event: Event) => {
      if (!mountedRef.current || fallbackPopoverRef.current) return;
      if (readToggleEventNewState(event) === 'open') {
        syncFallbackPosition();
      }
    };
    const onToggle = (event: Event) => {
      if (!mountedRef.current || fallbackPopoverRef.current) return;
      const nextOpen = resolveInfoTipToggleOpen(event, bubble);
      setOpen(nextOpen);
      if (nextOpen) {
        syncFallbackPosition();
      } else {
        pinnedRef.current = false;
        hoverOpenedRef.current = false;
      }
    };
    const { toggleAttached, cleanup } = attachInfoTipPopoverListeners(
      bubble,
      onBeforeToggle,
      onToggle
    );
    if (!toggleAttached) {
      cleanup();
      fallbackPopoverRef.current = true;
      setFallbackPopover(true);
      return;
    }
    return cleanup;
  }, [syncFallbackPosition]);

  // Keep fallback-positioned popovers aligned on resize/scroll and handle
  // Escape dismissal cleanly (WCAG 1.4.13) across hover/focus/pinned states.
  useEffect(() => {
    if (!open) return;
    syncFallbackPosition();
    const onKeyDown = (e: Event) => {
      if (!mountedRef.current || !shouldDismissInfoTipOnKeyDown(e)) return;
      dismissedRef.current = true;
      pinnedRef.current = false;
      hoverOpenedRef.current = false;
      if (fallbackPopover || fallbackPopoverRef.current) {
        try {
          if (typeof e.preventDefault === 'function') {
            e.preventDefault();
          }
        } catch {
          // Ignore preventDefault failures on synthetic events.
        }
        setOpen(false);
      }
    };
    const onPointerDown = (e: Event) => {
      if (!mountedRef.current) return;
      if (!fallbackPopover && !fallbackPopoverRef.current) return;
      if (
        isOutsideInfoTipPointerTarget(e, rootRef.current, bubbleRef.current)
      ) {
        hideTip();
      }
    };
    const onViewportChange = () => {
      if (!mountedRef.current) return;
      syncFallbackPosition();
    };
    return attachInfoTipOpenListeners(
      typeof document !== 'undefined' ? document : null,
      typeof window !== 'undefined' ? window : null,
      { onKeyDown, onPointerDown, onViewportChange }
    );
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
          handleInfoTipTriggerClick(e, {
            bubble: bubbleRef.current,
            open,
            fallbackPopover,
            fallbackPopoverRef,
            dismissedRef,
            pinnedRef,
            hoverOpenedRef,
            showTip,
            hideTip,
          });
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
