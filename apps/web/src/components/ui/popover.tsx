'use client';

import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';

import { normalizeZero } from '@/lib/client-guards';
import { cn } from '@/lib/utils';
import styles from './popover-menu.module.css';

export type PopoverAlign = 'start' | 'end';

interface PopoverContextValue {
  contentId: string;
  open: boolean;
  setOpen: (next: boolean) => void;
  triggerRef: React.RefObject<HTMLElement | null>;
  contentRef: React.RefObject<HTMLDivElement | null>;
  closePopover: (restoreFocus?: boolean) => void;
}

const PopoverContext = React.createContext<PopoverContextValue | null>(null);

const FORBIDDEN_POPOVER_PROP_KEYS = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
]);

const CONTROLLED_POPOVER_PROP_KEYS = new Set<string>(['data-slot']);

const CONTROLLED_POPOVER_TRIGGER_PROP_KEYS = new Set<string>([
  'data-slot',
  'popovertarget',
  'popovertargetaction',
  'aria-expanded',
  'aria-haspopup',
]);

const CONTROLLED_POPOVER_CONTENT_PROP_KEYS = new Set<string>([
  'id',
  'popover',
  'data-slot',
  'data-align',
]);

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function omitControlledProps(
  props: Record<string, unknown> | null | undefined,
  controlledKeys: ReadonlySet<string>
): Record<string, unknown> {
  if (props === null || props === undefined || typeof props !== 'object') {
    return {};
  }

  let keys: string[];
  try {
    if (Array.isArray(props)) {
      return {};
    }
    keys = Object.keys(props);
  } catch {
    return {};
  }

  const next: Record<string, unknown> = {};
  for (const key of keys) {
    if (
      FORBIDDEN_POPOVER_PROP_KEYS.has(key) ||
      controlledKeys.has(key) ||
      controlledKeys.has(key.toLowerCase())
    ) {
      continue;
    }
    try {
      next[key] = props[key];
    } catch {
      // Skip hostile throwing property getters.
    }
  }
  return next;
}

export function omitControlledPopoverProps(
  props: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  return omitControlledProps(props, CONTROLLED_POPOVER_PROP_KEYS);
}

export function omitControlledPopoverTriggerProps(
  props: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  return omitControlledProps(props, CONTROLLED_POPOVER_TRIGGER_PROP_KEYS);
}

export function omitControlledPopoverContentProps(
  props: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  return omitControlledProps(props, CONTROLLED_POPOVER_CONTENT_PROP_KEYS);
}

function resolvePopoverTriggerButtonType(
  type: unknown
): NonNullable<React.ComponentProps<'button'>['type']> {
  if (typeof type !== 'string') return 'button';
  const normalized = type.trim();
  if (
    normalized === 'button' ||
    normalized === 'submit' ||
    normalized === 'reset'
  ) {
    return normalized;
  }
  return 'button';
}

function resolvePopoverAlign(align: unknown): PopoverAlign {
  if (typeof align !== 'string') return 'start';
  return align.trim() === 'end' ? 'end' : 'start';
}

export function reportPopoverConsumerError(error: unknown): void {
  try {
    const reportErrorFn = (globalThis as { reportError?: unknown }).reportError;
    if (typeof reportErrorFn === 'function') {
      (reportErrorFn as (err: unknown) => void).call(globalThis, error);
      return;
    }
  } catch {
    // Fall back to console.error if reportError is unavailable or throws.
  }

  try {
    const consoleObj = (globalThis as { console?: unknown }).console;
    if (
      (typeof consoleObj === 'object' || typeof consoleObj === 'function') &&
      consoleObj !== null
    ) {
      const consoleError = (consoleObj as { error?: unknown }).error;
      if (typeof consoleError === 'function') {
        (consoleError as (err: unknown) => void).call(consoleObj, error);
      }
    }
  } catch {
    // Never let error reporting disrupt popover state or focus/cleanup logic.
  }
}

export function invokePopoverToggleHandler<
  TEvent = React.ToggleEvent<HTMLDivElement>,
>(onToggle: unknown, event: TEvent): boolean {
  if (typeof onToggle !== 'function') {
    return false;
  }
  try {
    (onToggle as (ev: TEvent) => void)(event);
    return true;
  } catch (error) {
    reportPopoverConsumerError(error);
    return false;
  }
}

function readFiniteNumber(source: unknown, key: string): number | null {
  if (!isObjectLike(source)) return null;
  try {
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      return normalizeZero(value);
    }
  } catch {
    return null;
  }
  return null;
}

function readPositiveFiniteNumber(source: unknown, key: string): number | null {
  const value = readFiniteNumber(source, key);
  return value !== null && value > 0 ? value : null;
}

function readRectPositiveDimension(
  rect: Record<string, unknown>,
  key: 'width' | 'height',
  fallbackDiff: number
): number | null {
  let raw: unknown;
  try {
    raw = rect[key];
  } catch {
    return null;
  }
  if (raw !== undefined) {
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0
      ? normalizeZero(raw)
      : null;
  }
  return Number.isFinite(fallbackDiff) && fallbackDiff > 0
    ? normalizeZero(fallbackDiff)
    : null;
}

function readContentDimension(
  contentRect: Record<string, unknown>,
  content: HTMLElement,
  rectKey: 'width' | 'height',
  offsetKey: 'offsetWidth' | 'offsetHeight'
): number | null {
  let rawRect: unknown;
  try {
    rawRect = contentRect[rectKey];
  } catch {
    return null;
  }
  if (rawRect !== undefined) {
    if (
      typeof rawRect !== 'number' ||
      !Number.isFinite(rawRect) ||
      rawRect < 0
    ) {
      return null;
    }
    if (rawRect > 0) {
      return normalizeZero(rawRect);
    }
  }
  return readPositiveFiniteNumber(content, offsetKey);
}

function supportsAnchorPositionArea(): boolean {
  try {
    return (
      typeof CSS !== 'undefined' &&
      CSS !== null &&
      typeof CSS.supports === 'function' &&
      Boolean(CSS.supports('position-area: block-end'))
    );
  } catch {
    return false;
  }
}

function readRefCurrent<T>(
  ref: React.RefObject<T | null> | null | undefined
): T | null {
  if (!isObjectLike(ref)) return null;
  try {
    return (ref as React.RefObject<T | null>).current ?? null;
  } catch {
    return null;
  }
}

function probePopoverOpen(content: unknown): 'open' | 'closed' | 'unsupported' {
  if (!isObjectLike(content)) return 'unsupported';
  try {
    const matches = content.matches;
    if (typeof matches !== 'function') return 'unsupported';
    return (matches as (selector: string) => boolean).call(
      content,
      ':popover-open'
    )
      ? 'open'
      : 'closed';
  } catch {
    return 'unsupported';
  }
}

export function isPopoverOpenSafe(content: unknown): boolean {
  return probePopoverOpen(content) === 'open';
}

export function resolvePopoverToggleOpen(
  event: unknown,
  content: unknown
): boolean {
  let newState: unknown;
  let readSucceeded = false;
  if (isObjectLike(event)) {
    try {
      newState = event.newState;
      readSucceeded = true;
    } catch {
      readSucceeded = false;
    }
  }
  if (readSucceeded && newState === 'open') {
    return true;
  }
  if (readSucceeded && newState !== undefined) {
    return false;
  }
  return isPopoverOpenSafe(content);
}

export function focusElementSafely(element: unknown): boolean {
  if (!isObjectLike(element)) return false;
  try {
    const candidate = element as {
      isConnected?: unknown;
      disabled?: unknown;
      getAttribute?: (name: string) => string | null;
      focus?: () => void;
    };
    if ('isConnected' in candidate && candidate.isConnected === false) {
      return false;
    }
    if (candidate.disabled === true) {
      return false;
    }
    if (typeof candidate.getAttribute === 'function') {
      if (
        candidate.getAttribute('disabled') !== null ||
        candidate.getAttribute('aria-disabled') === 'true'
      ) {
        return false;
      }
    }
    if (typeof candidate.focus !== 'function') {
      return false;
    }
    candidate.focus();
    return true;
  } catch {
    return false;
  }
}

export function shouldRestorePopoverTriggerFocus(
  content: unknown,
  doc?: Pick<Document, 'activeElement' | 'body'> | null
): boolean {
  if (!isObjectLike(doc)) return false;

  let active: Element | null | undefined;
  try {
    active = doc.activeElement;
  } catch {
    return false;
  }

  if (!active) return true;

  try {
    if (active === doc.body) return true;
  } catch {
    // Fall through to content.contains check if document.body getter throws.
  }

  if (!isObjectLike(content)) return false;
  try {
    const contains = content.contains;
    return (
      typeof contains === 'function' &&
      Boolean(
        (contains as (node: Node | null) => boolean).call(content, active)
      )
    );
  } catch {
    return false;
  }
}

function usePopoverContext(componentName: string): PopoverContextValue {
  const ctx = React.useContext(PopoverContext);
  if (!ctx) {
    throw new Error(`${componentName} must be used inside <Popover>`);
  }
  return ctx;
}

type AssignRefResult =
  | { readonly kind: 'skipped' }
  | { readonly kind: 'assigned' }
  | { readonly kind: 'cleanup'; readonly cleanup: () => void };

function assignElementRef<T>(
  ref: React.Ref<T> | undefined,
  node: T | null
): AssignRefResult {
  if (ref === null || ref === undefined) return { kind: 'skipped' };
  try {
    if (typeof ref === 'function') {
      const cleanup = ref(node);
      if (node !== null && typeof cleanup === 'function') {
        return { kind: 'cleanup', cleanup };
      }
      return { kind: 'assigned' };
    }
    if (typeof ref !== 'object' || Array.isArray(ref) || Object.isFrozen(ref)) {
      return { kind: 'skipped' };
    }
    const descriptor = Object.getOwnPropertyDescriptor(ref, 'current');
    if (
      descriptor &&
      !descriptor.set &&
      (descriptor.writable === false || typeof descriptor.get === 'function')
    ) {
      return { kind: 'skipped' };
    }
    if (!descriptor && !Object.isExtensible(ref)) {
      return { kind: 'skipped' };
    }
    (ref as React.MutableRefObject<T | null>).current = node;
    return { kind: 'assigned' };
  } catch {
    // Ignore throwing or immutable refs so sibling refs still receive node.
    return { kind: 'skipped' };
  }
}

export function mergeElementRefs<T>(
  ...refs: Array<React.Ref<T> | undefined>
): React.RefCallback<T> {
  return (node) => {
    let hasCallbackCleanup = false;
    const cleanups: Array<() => void> = [];

    for (const ref of refs) {
      const result = assignElementRef(ref, node);
      if (node !== null) {
        if (result.kind === 'cleanup') {
          hasCallbackCleanup = true;
          cleanups.push(result.cleanup);
        } else if (result.kind === 'assigned') {
          cleanups.push(() => {
            assignElementRef(ref, null);
          });
        }
      }
    }

    if (node !== null && hasCallbackCleanup) {
      let cleanedUp = false;
      return () => {
        if (cleanedUp) return;
        cleanedUp = true;
        for (const cleanup of cleanups) {
          try {
            cleanup();
          } catch {
            // Ignore throwing ref cleanups so sibling cleanups still run.
          }
        }
      };
    }

    return undefined;
  };
}

export function positionPopoverFallback(
  trigger: HTMLElement | null,
  content: HTMLElement | null,
  align: PopoverAlign = 'start'
): void {
  if (!isObjectLike(trigger) || !isObjectLike(content)) return;
  if (typeof window === 'undefined' || !isObjectLike(window)) return;
  if (supportsAnchorPositionArea()) return;

  const viewportW = readPositiveFiniteNumber(window, 'innerWidth');
  const viewportH = readPositiveFiniteNumber(window, 'innerHeight');
  if (viewportW === null || viewportH === null) return;

  let triggerRect: unknown;
  let contentRect: unknown;
  try {
    if (typeof trigger.getBoundingClientRect !== 'function') return;
    triggerRect = trigger.getBoundingClientRect();
  } catch {
    return;
  }
  try {
    if (typeof content.getBoundingClientRect !== 'function') return;
    contentRect = content.getBoundingClientRect();
  } catch {
    return;
  }
  if (!isObjectLike(triggerRect) || !isObjectLike(contentRect)) return;

  const triggerTop = readFiniteNumber(triggerRect, 'top');
  const triggerBottom = readFiniteNumber(triggerRect, 'bottom');
  const triggerLeft = readFiniteNumber(triggerRect, 'left');
  const triggerRight = readFiniteNumber(triggerRect, 'right');
  if (
    triggerTop === null ||
    triggerBottom === null ||
    triggerLeft === null ||
    triggerRight === null
  ) {
    return;
  }

  const triggerWidth = readRectPositiveDimension(
    triggerRect,
    'width',
    triggerRight - triggerLeft
  );
  const triggerHeight = readRectPositiveDimension(
    triggerRect,
    'height',
    triggerBottom - triggerTop
  );
  if (triggerWidth === null || triggerHeight === null) return;

  const width = readContentDimension(
    contentRect,
    content,
    'width',
    'offsetWidth'
  );
  const height = readContentDimension(
    contentRect,
    content,
    'height',
    'offsetHeight'
  );
  if (width === null || height === null) return;

  const gap = 6;
  const margin = 8;

  const spaceBelow = viewportH - triggerBottom - margin;
  const spaceAbove = triggerTop - margin;
  if (!Number.isFinite(spaceBelow) || !Number.isFinite(spaceAbove)) return;

  const rawTop =
    spaceBelow >= height + gap || spaceBelow >= spaceAbove
      ? triggerBottom + gap
      : triggerTop - height - gap;
  const maxTop = viewportH - height - margin;
  if (!Number.isFinite(rawTop) || !Number.isFinite(maxTop)) return;
  const top = Math.max(margin, Math.min(rawTop, maxTop));

  const resolvedAlign = resolvePopoverAlign(align);
  const rawLeft = resolvedAlign === 'end' ? triggerRight - width : triggerLeft;
  const maxLeft = viewportW - width - margin;
  if (!Number.isFinite(rawLeft) || !Number.isFinite(maxLeft)) return;
  const left = Math.max(margin, Math.min(rawLeft, maxLeft));

  const roundedLeft = normalizeZero(Math.round(left));
  const roundedTop = normalizeZero(Math.round(top));
  if (!Number.isFinite(roundedLeft) || !Number.isFinite(roundedTop)) return;

  try {
    const style = content.style;
    const dataset = content.dataset;
    if (!isObjectLike(style) || !isObjectLike(dataset)) return;
    style.left = `${roundedLeft}px`;
    style.top = `${roundedTop}px`;
    dataset.positioned = 'true';
  } catch {
    clearPopoverFallbackPosition(content);
  }
}

export function clearPopoverFallbackPosition(
  content: HTMLElement | null
): void {
  if (!isObjectLike(content)) return;

  try {
    const dataset = content.dataset;
    if (isObjectLike(dataset) && 'positioned' in dataset) {
      delete dataset.positioned;
    }
  } catch {
    // Ignore dataset cleanup errors on detached or restricted nodes.
  }

  try {
    const style = content.style;
    if (isObjectLike(style)) {
      if (typeof style.removeProperty === 'function') {
        try {
          style.removeProperty('left');
        } catch {
          // Ignore individual style cleanup failures.
        }
        try {
          style.removeProperty('top');
        } catch {
          // Ignore individual style cleanup failures.
        }
      } else {
        try {
          style.left = '';
        } catch {
          // Ignore fallback style reset failures.
        }
        try {
          style.top = '';
        } catch {
          // Ignore fallback style reset failures.
        }
      }
    }
  } catch {
    // Ignore style cleanup errors on detached or restricted nodes.
  }
}

export function closePopoverElement(options: {
  readonly content: HTMLElement | null;
  readonly trigger: HTMLElement | null;
  readonly setOpen: (next: boolean) => void;
  readonly restoreFocus?: boolean;
}): void {
  const { content, trigger, setOpen, restoreFocus = false } = options;

  let hidNatively = false;
  if (isObjectLike(content)) {
    let hidePopover: unknown;
    try {
      hidePopover = content.hidePopover;
    } catch {
      hidePopover = undefined;
    }

    if (typeof hidePopover === 'function') {
      const state = probePopoverOpen(content);
      if (state === 'open') {
        try {
          (hidePopover as () => void).call(content);
          hidNatively = true;
        } catch {
          hidNatively = false;
        }
      } else if (state === 'unsupported') {
        try {
          (hidePopover as () => void).call(content);
        } catch {
          // Ignore if popover is already closed or unsupported.
        }
        hidNatively = false;
      }
    }
  }

  if (!hidNatively) {
    clearPopoverFallbackPosition(content);
    try {
      if (typeof setOpen === 'function') {
        setOpen(false);
      }
    } catch (error) {
      reportPopoverConsumerError(error);
    }
  }

  if (restoreFocus && trigger) {
    focusElementSafely(trigger);
  }
}

export function bindPopoverContentToggle(options: {
  readonly content: HTMLElement | null;
  readonly triggerRef: React.RefObject<HTMLElement | null>;
  readonly align: PopoverAlign;
  readonly setOpen: (next: boolean) => void;
  readonly doc?: Pick<Document, 'activeElement' | 'body'> | null;
}): () => void {
  const { content, triggerRef, align, setOpen, doc } = options;
  if (!isObjectLike(content)) return () => {};
  const resolvedAlign = resolvePopoverAlign(align);

  const handleToggle = (event: Event) => {
    const isOpen = resolvePopoverToggleOpen(event, content);
    try {
      if (typeof setOpen === 'function') {
        setOpen(isOpen);
      }
    } catch (error) {
      reportPopoverConsumerError(error);
    }

    if (isOpen) {
      positionPopoverFallback(
        readRefCurrent(triggerRef),
        content,
        resolvedAlign
      );
    } else {
      clearPopoverFallbackPosition(content);
      const trigger = readRefCurrent(triggerRef);
      const activeDoc =
        doc !== undefined
          ? doc
          : typeof document !== 'undefined'
            ? document
            : null;
      if (trigger && shouldRestorePopoverTriggerFocus(content, activeDoc)) {
        focusElementSafely(trigger);
      }
    }
  };

  let attached = false;
  try {
    if (typeof content.addEventListener === 'function') {
      content.addEventListener('toggle', handleToggle);
      attached = true;
    }
  } catch {
    attached = false;
  }

  // Re-apply fallback positioning if the effect re-runs (for example when
  // `align` changes or StrictMode re-binds) while the popover is already open.
  if (isPopoverOpenSafe(content)) {
    positionPopoverFallback(readRefCurrent(triggerRef), content, resolvedAlign);
  }

  return () => {
    if (attached) {
      attached = false;
      try {
        if (typeof content.removeEventListener === 'function') {
          content.removeEventListener('toggle', handleToggle);
        }
      } catch {
        // Ignore listener removal failures on detached or restricted nodes.
      }
    }
    clearPopoverFallbackPosition(content);
  };
}

export type PopoverProps = React.ComponentProps<'div'>;

function Popover({ className, children, ...props }: PopoverProps) {
  const reactId = React.useId();
  const contentId = `rate-popover-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const [open, setOpen] = React.useState(false);
  const triggerRef = React.useRef<HTMLElement | null>(null);
  const contentRef = React.useRef<HTMLDivElement | null>(null);

  const closePopover = React.useCallback((restoreFocus = false) => {
    closePopoverElement({
      content: contentRef.current,
      trigger: triggerRef.current,
      setOpen,
      restoreFocus,
    });
  }, []);

  const value = React.useMemo<PopoverContextValue>(
    () => ({
      contentId,
      open,
      setOpen,
      triggerRef,
      contentRef,
      closePopover,
    }),
    [contentId, open, closePopover]
  );

  const safeProps = omitControlledPopoverProps(
    props as Record<string, unknown>
  ) as React.ComponentProps<'div'>;

  return (
    <PopoverContext.Provider value={value}>
      <div
        {...safeProps}
        data-slot="popover"
        className={cn('relative inline-block', className)}
      >
        {children}
      </div>
    </PopoverContext.Provider>
  );
}

export type PopoverTriggerProps = Omit<
  React.ComponentProps<'button'>,
  'popoverTarget' | 'popoverTargetAction' | 'aria-expanded' | 'aria-haspopup'
> & {
  asChild?: boolean;
};

function PopoverTrigger({
  asChild = false,
  className,
  type,
  ref,
  children,
  ...props
}: PopoverTriggerProps) {
  const { contentId, open, triggerRef } = usePopoverContext('PopoverTrigger');
  const mergedRef = React.useMemo(
    () =>
      mergeElementRefs<HTMLElement>(
        triggerRef,
        ref as React.Ref<HTMLElement> | undefined
      ),
    [triggerRef, ref]
  );
  const safeProps = omitControlledPopoverTriggerProps(
    props as Record<string, unknown>
  ) as Omit<React.ComponentProps<'button'>, 'type'>;

  if (asChild) {
    return (
      <Slot
        {...safeProps}
        ref={mergedRef}
        data-slot="popover-trigger"
        popoverTarget={contentId}
        aria-expanded={open}
        className={className}
      >
        {children}
      </Slot>
    );
  }

  const resolvedType = resolvePopoverTriggerButtonType(type);

  return (
    <button
      {...safeProps}
      ref={mergedRef as React.RefCallback<HTMLButtonElement>}
      data-slot="popover-trigger"
      type={resolvedType}
      popoverTarget={contentId}
      aria-expanded={open}
      className={cn(
        'inline-flex min-h-[44px] cursor-pointer items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface px-[12px] text-[13px] font-medium text-fg-secondary hover:text-fg-primary focus-visible:outline-[2px] focus-visible:outline-solid focus-visible:outline-focus-ring sm:min-h-9',
        className
      )}
    >
      {children}
    </button>
  );
}

export type PopoverContentProps = Omit<
  React.ComponentProps<'div'>,
  'id' | 'popover'
> & {
  align?: PopoverAlign;
};

function PopoverContent({
  align = 'start',
  className,
  children,
  onToggle,
  ref,
  ...props
}: PopoverContentProps) {
  const { contentId, setOpen, triggerRef, contentRef } =
    usePopoverContext('PopoverContent');
  const resolvedAlign = resolvePopoverAlign(align);
  const mergedRef = React.useMemo(
    () => mergeElementRefs<HTMLDivElement>(contentRef, ref),
    [contentRef, ref]
  );

  React.useEffect(() => {
    return bindPopoverContentToggle({
      content: contentRef.current,
      triggerRef,
      align: resolvedAlign,
      setOpen,
    });
  }, [resolvedAlign, contentRef, setOpen, triggerRef]);

  const safeProps = omitControlledPopoverContentProps(
    props as Record<string, unknown>
  ) as React.ComponentProps<'div'>;

  return (
    <div
      {...safeProps}
      ref={mergedRef}
      id={contentId}
      popover="auto"
      data-slot="popover-content"
      data-align={resolvedAlign}
      className={cn(styles.panel, className)}
      onToggle={
        onToggle !== undefined
          ? (event) => {
              invokePopoverToggleHandler(onToggle, event);
            }
          : undefined
      }
    >
      {children}
    </div>
  );
}

export { Popover, PopoverTrigger, PopoverContent };
