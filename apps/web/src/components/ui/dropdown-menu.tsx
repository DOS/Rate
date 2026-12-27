'use client';

import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';

import { cn } from '@/lib/utils';
import {
  clearPopoverFallbackPosition,
  closePopoverElement,
  focusElementSafely,
  isPopoverOpenSafe,
  mergeElementRefs,
  positionPopoverFallback,
  resolvePopoverToggleOpen,
  type PopoverAlign,
} from './popover';
import styles from './popover-menu.module.css';

type FocusTargetPosition = 'first' | 'last' | null;

const MAX_ANCESTOR_DEPTH = 32;
const MAX_CHILDREN_SCAN_DEPTH = 8;

interface DropdownMenuContextValue {
  triggerId: string;
  defaultTriggerId: string;
  contentId: string;
  open: boolean;
  setOpen: (next: boolean) => void;
  setCustomTriggerId: (next: string | null) => void;
  triggerRef: React.RefObject<HTMLElement | null>;
  contentRef: React.RefObject<HTMLDivElement | null>;
  menuRef: React.RefObject<HTMLDivElement | null>;
  focusOnOpenRef: React.MutableRefObject<FocusTargetPosition>;
  pointerOpenRef: React.MutableRefObject<boolean>;
  closeMenu: (restoreFocus?: boolean) => void;
}

const DropdownMenuContext =
  React.createContext<DropdownMenuContextValue | null>(null);

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function normalizeNonEmptyId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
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

function writeRefCurrent<T>(
  ref: React.MutableRefObject<T> | null | undefined,
  value: T
): void {
  if (!isObjectLike(ref)) return;
  try {
    (ref as React.MutableRefObject<T>).current = value;
  } catch {
    // Ignore read-only or frozen ref objects.
  }
}

function readAttributeSafely(element: unknown, name: string): string | null {
  if (!isObjectLike(element)) return null;
  try {
    const getAttribute = element.getAttribute;
    if (typeof getAttribute !== 'function') return null;
    const raw = (getAttribute as (attr: string) => unknown).call(element, name);
    return typeof raw === 'string' ? raw : null;
  } catch {
    return null;
  }
}

function hasAttributeSafely(element: unknown, name: string): boolean {
  if (!isObjectLike(element)) return false;
  try {
    const hasAttribute = element.hasAttribute;
    if (typeof hasAttribute === 'function') {
      return Boolean(
        (hasAttribute as (attr: string) => unknown).call(element, name)
      );
    }
  } catch {
    // Fall through to getAttribute check below.
  }
  return readAttributeSafely(element, name) !== null;
}

function resolveOwnerDocument(node: unknown): Document | null {
  if (isObjectLike(node)) {
    try {
      const ownerDoc = node.ownerDocument;
      if (isObjectLike(ownerDoc)) {
        return ownerDoc as unknown as Document;
      }
    } catch {
      // Fall back to global document below.
    }
  }
  if (typeof document !== 'undefined' && isObjectLike(document)) {
    return document;
  }
  return null;
}

function readActiveElementSafely(doc: unknown): Element | null {
  if (!isObjectLike(doc)) return null;
  try {
    const active = doc.activeElement;
    return isObjectLike(active) ? (active as unknown as Element) : null;
  } catch {
    return null;
  }
}

function containsNodeSafely(container: unknown, target: unknown): boolean {
  if (!isObjectLike(container) || !isObjectLike(target)) return false;
  try {
    const contains = container.contains;
    return (
      typeof contains === 'function' &&
      Boolean(
        (contains as (node: Node | null) => boolean).call(
          container,
          target as unknown as Node
        )
      )
    );
  } catch {
    return false;
  }
}

function isNodeHiddenOrInert(node: unknown): boolean {
  if (!isObjectLike(node)) return true;
  try {
    if (Boolean(node.hidden) || hasAttributeSafely(node, 'hidden')) {
      return true;
    }
    if (readAttributeSafely(node, 'aria-hidden') === 'true') {
      return true;
    }
    if (node.inert === true || hasAttributeSafely(node, 'inert')) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

function isItemDisabledOrUnavailable(item: unknown): boolean {
  if (!isObjectLike(item)) return true;
  try {
    if ('isConnected' in item && item.isConnected === false) {
      return true;
    }
    if (item.disabled === true || hasAttributeSafely(item, 'disabled')) {
      return true;
    }
    if (readAttributeSafely(item, 'aria-disabled') === 'true') {
      return true;
    }
    if (isNodeHiddenOrInert(item)) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

function hasHiddenOrInertAncestorWithinMenu(
  item: unknown,
  menu: unknown
): boolean {
  if (!isObjectLike(item)) return true;
  let current: unknown = item;
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
    let parent: unknown;
    try {
      parent = (current as { parentElement?: unknown }).parentElement;
    } catch {
      return true;
    }
    if (!isObjectLike(parent) || parent === menu || parent === current) {
      return false;
    }
    if (isNodeHiddenOrInert(parent)) {
      return true;
    }
    current = parent;
  }
  return false;
}

function belongsToMenuFocusGroup(item: unknown, menu: unknown): boolean {
  if (!isObjectLike(item) || !isObjectLike(menu)) return false;
  try {
    const closest = item.closest;
    if (typeof closest !== 'function') return false;
    return (
      (closest as (selector: string) => unknown).call(item, '[focusgroup]') ===
      menu
    );
  } catch {
    return false;
  }
}

export function supportsNativeFocusGroup(proto?: unknown): boolean {
  try {
    if (proto !== undefined) {
      return isObjectLike(proto) && 'focusGroup' in proto;
    }
    return (
      typeof HTMLElement !== 'undefined' &&
      HTMLElement !== null &&
      isObjectLike(HTMLElement.prototype) &&
      'focusGroup' in HTMLElement.prototype
    );
  } catch {
    return false;
  }
}

export function hasMenuNavigationModifier(event: unknown): boolean {
  if (!isObjectLike(event)) return false;
  try {
    return Boolean(event.ctrlKey || event.metaKey || event.altKey);
  } catch {
    return true;
  }
}

export function focusMenuItemSafely(item: unknown): boolean {
  if (isItemDisabledOrUnavailable(item)) return false;
  if (!isObjectLike(item)) return false;
  try {
    const focus = item.focus;
    if (typeof focus !== 'function') return false;
    try {
      (focus as (options?: FocusOptions) => void).call(item, {
        preventScroll: true,
      });
      return true;
    } catch (error) {
      if (error instanceof TypeError) {
        return focusElementSafely(item);
      }
      return false;
    }
  } catch {
    return false;
  }
}

export function syncDropdownMenuFallbackRoles(
  menu: HTMLElement | null,
  hasNativeFocusGroup: boolean
): void {
  if (hasNativeFocusGroup || !isObjectLike(menu)) return;

  try {
    if (typeof menu.setAttribute === 'function') {
      menu.setAttribute('role', 'menu');
    }
  } catch {
    // Ignore attribute failures on restricted or detached nodes.
  }

  let items: unknown[] = [];
  try {
    if (typeof menu.querySelectorAll !== 'function') return;
    const raw = menu.querySelectorAll(
      '[data-slot="dropdown-menu-item"]:not([role]), [data-slot="dropdown-menu-link"]:not([role])'
    );
    items = Array.from(raw ?? []);
  } catch {
    return;
  }

  for (const item of items) {
    if (!isObjectLike(item)) continue;
    if (!belongsToMenuFocusGroup(item, menu)) continue;
    if (readAttributeSafely(item, 'role') !== null) continue;
    try {
      if (typeof item.setAttribute === 'function') {
        (item.setAttribute as (name: string, value: string) => void).call(
          item,
          'role',
          'menuitem'
        );
      }
    } catch {
      // Ignore individual item attribute failures.
    }
  }
}

function useDropdownMenuContext(
  componentName: string
): DropdownMenuContextValue {
  const ctx = React.useContext(DropdownMenuContext);
  if (!ctx) {
    throw new Error(`${componentName} must be used inside <DropdownMenu>`);
  }
  return ctx;
}

export function getEnabledMenuItems(menu: HTMLElement | null): HTMLElement[] {
  if (!isObjectLike(menu)) return [];

  let candidates: unknown[];
  try {
    if (typeof menu.querySelectorAll !== 'function') return [];
    const raw = menu.querySelectorAll(
      '[data-slot="dropdown-menu-item"], [data-slot="dropdown-menu-link"]'
    );
    candidates = Array.from(raw ?? []);
  } catch {
    return [];
  }

  const enabled: HTMLElement[] = [];
  for (const item of candidates) {
    if (!isObjectLike(item)) continue;
    if (!belongsToMenuFocusGroup(item, menu)) continue;
    if (isItemDisabledOrUnavailable(item)) continue;
    if (hasHiddenOrInertAncestorWithinMenu(item, menu)) continue;
    enabled.push(item as unknown as HTMLElement);
  }
  return enabled;
}

function isEventDefaultPrevented(event: unknown): boolean {
  if (!isObjectLike(event)) return false;
  try {
    return event.defaultPrevented === true;
  } catch {
    return false;
  }
}

export function reportConsumerHandlerError(error: unknown): void {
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
    // Never let error reporting disrupt menu state transitions or focus/close logic.
  }
}

function invokeConsumerHandler<TEvent>(
  handler: ((event: TEvent) => void) | null | undefined,
  event: TEvent
): void {
  if (typeof handler !== 'function') return;
  try {
    handler(event);
  } catch (error) {
    // Report throwing consumer callbacks without breaking internal menu logic.
    reportConsumerHandlerError(error);
  }
}

function isBlockedPopoverTriggerPropKey(key: string): boolean {
  const lower = key.toLowerCase();
  return lower === 'popovertarget' || lower === 'popovertargetaction';
}

export function omitLowercasePopoverTarget<T extends Record<string, unknown>>(
  props: T
): T {
  if (!isObjectLike(props)) return props;

  let keys: string[];
  try {
    keys = Object.keys(props);
  } catch {
    return {} as T;
  }

  let hasBlockedKey = false;
  for (const key of keys) {
    if (isBlockedPopoverTriggerPropKey(key)) {
      hasBlockedKey = true;
      break;
    }
  }
  if (!hasBlockedKey) {
    return props;
  }

  const next: Record<string, unknown> = {};
  for (const key of keys) {
    if (isBlockedPopoverTriggerPropKey(key)) continue;
    try {
      const value = props[key];
      if (key === '__proto__') {
        Object.defineProperty(next, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        next[key] = value;
      }
    } catch {
      // Skip hostile throwing property getters.
    }
  }
  return next as T;
}

export function openPopoverWithSource(
  content: HTMLElement | null,
  trigger: HTMLElement | null
): boolean {
  if (isObjectLike(content)) {
    let showPopover: unknown;
    try {
      showPopover = content.showPopover;
    } catch {
      showPopover = undefined;
    }
    if (typeof showPopover === 'function') {
      if (isObjectLike(trigger)) {
        try {
          (showPopover as (options?: { source?: HTMLElement }) => void).call(
            content,
            { source: trigger }
          );
          return true;
        } catch {
          // Fall back to zero-arg showPopover() if { source } is unsupported.
        }
      }
      try {
        (showPopover as () => void).call(content);
        return true;
      } catch {
        // Fall through to trigger.click() fallback below.
      }
    }
  }

  if (isObjectLike(trigger)) {
    try {
      const click = trigger.click;
      if (typeof click === 'function') {
        (click as () => void).call(trigger);
        return true;
      }
    } catch {
      // Ignore click fallback failures on detached or restricted triggers.
    }
  }

  return false;
}

export function invokeDropdownMenuTriggerPointerDown<TEvent>(options: {
  readonly event: TEvent;
  readonly onPointerDown?: ((event: TEvent) => void) | null;
  readonly focusOnOpenRef: React.MutableRefObject<FocusTargetPosition>;
  readonly pointerOpenRef: React.MutableRefObject<boolean>;
}): void {
  writeRefCurrent(options.pointerOpenRef, true);
  writeRefCurrent(options.focusOnOpenRef, null);
  invokeConsumerHandler(options.onPointerDown, options.event);
}

export function invokeDropdownMenuTriggerKeyDown<
  TEvent extends {
    readonly key?: unknown;
    readonly defaultPrevented?: unknown;
    readonly ctrlKey?: unknown;
    readonly metaKey?: unknown;
    readonly altKey?: unknown;
    preventDefault?: () => void;
  },
>(options: {
  readonly event: TEvent;
  readonly onKeyDown?: ((event: TEvent) => void) | null;
  readonly content: HTMLElement | null;
  readonly menu: HTMLElement | null;
  readonly trigger: HTMLElement | null;
  readonly focusOnOpenRef: React.MutableRefObject<FocusTargetPosition>;
  readonly pointerOpenRef: React.MutableRefObject<boolean>;
}): void {
  invokeConsumerHandler(options.onKeyDown, options.event);
  handleDropdownMenuTriggerKeyDown({
    event: options.event,
    content: options.content,
    menu: options.menu,
    trigger: options.trigger,
    focusOnOpenRef: options.focusOnOpenRef,
    pointerOpenRef: options.pointerOpenRef,
  });
}

export function invokeDropdownMenuItemClick<
  TEvent extends { readonly defaultPrevented?: unknown },
>(options: {
  readonly event: TEvent | null | undefined;
  readonly onSelect?: ((event: TEvent) => void) | null;
  readonly onClick?: ((event: TEvent) => void) | null;
  readonly closeOnSelect?: boolean;
  readonly closeMenu?: ((restoreFocus?: boolean) => void) | null;
}): boolean {
  const { event, onSelect, onClick, closeOnSelect = true, closeMenu } = options;
  invokeConsumerHandler(onSelect, event as TEvent);
  invokeConsumerHandler(onClick, event as TEvent);
  if (isEventDefaultPrevented(event) || !closeOnSelect) {
    return false;
  }
  if (typeof closeMenu === 'function') {
    try {
      closeMenu(true);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function invokeDropdownMenuLinkClick<
  TEvent extends { readonly defaultPrevented?: unknown },
>(options: {
  readonly event: TEvent | null | undefined;
  readonly onClick?: ((event: TEvent) => void) | null;
  readonly closeOnSelect?: boolean;
  readonly closeMenu?: ((restoreFocus?: boolean) => void) | null;
}): boolean {
  const { event, onClick, closeOnSelect = true, closeMenu } = options;
  invokeConsumerHandler(onClick, event as TEvent);
  if (isEventDefaultPrevented(event) || !closeOnSelect) {
    return false;
  }
  if (typeof closeMenu === 'function') {
    try {
      closeMenu(false);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function handleDropdownMenuTriggerKeyDown(options: {
  readonly event: {
    readonly key?: unknown;
    readonly defaultPrevented?: unknown;
    readonly ctrlKey?: unknown;
    readonly metaKey?: unknown;
    readonly altKey?: unknown;
    preventDefault?: () => void;
  };
  readonly content: HTMLElement | null;
  readonly menu: HTMLElement | null;
  readonly trigger: HTMLElement | null;
  readonly focusOnOpenRef: React.MutableRefObject<FocusTargetPosition>;
  readonly pointerOpenRef: React.MutableRefObject<boolean>;
}): void {
  const { event, content, menu, trigger, focusOnOpenRef, pointerOpenRef } =
    options;
  if (!isObjectLike(event)) return;

  try {
    if (event.defaultPrevented === true) return;
  } catch {
    return;
  }

  if (hasMenuNavigationModifier(event)) return;

  let key: unknown;
  try {
    key = event.key;
  } catch {
    return;
  }

  if (key === 'ArrowDown' || key === 'ArrowUp') {
    try {
      if (typeof event.preventDefault === 'function') {
        event.preventDefault();
      }
    } catch {
      // Ignore preventDefault failures on synthetic or restricted events.
    }
    writeRefCurrent(pointerOpenRef, false);
    const targetPos: FocusTargetPosition = key === 'ArrowUp' ? 'last' : 'first';

    if (isPopoverOpenSafe(content)) {
      const items = getEnabledMenuItems(menu);
      const item = targetPos === 'last' ? items[items.length - 1] : items[0];
      focusMenuItemSafely(item);
      return;
    }

    writeRefCurrent(focusOnOpenRef, targetPos);
    openPopoverWithSource(content, trigger);
    return;
  }

  if (key === 'Enter' || key === ' ') {
    writeRefCurrent(pointerOpenRef, false);
    writeRefCurrent(focusOnOpenRef, 'first');
  }
}

export function bindDropdownMenuContent(options: {
  readonly content: HTMLElement | null;
  readonly menu: HTMLElement | null;
  readonly triggerRef: React.RefObject<HTMLElement | null>;
  readonly align: PopoverAlign;
  readonly setOpen: (next: boolean) => void;
  readonly focusOnOpenRef: React.MutableRefObject<FocusTargetPosition>;
  readonly pointerOpenRef: React.MutableRefObject<boolean>;
  readonly closeMenu: (restoreFocus?: boolean) => void;
  readonly hasNativeFocusGroup?: boolean;
}): () => void {
  const {
    content,
    menu,
    triggerRef,
    align,
    setOpen,
    focusOnOpenRef,
    pointerOpenRef,
    closeMenu,
  } = options;
  if (!isObjectLike(content) || !isObjectLike(menu)) return () => {};

  const hasNativeFocusGroup =
    options.hasNativeFocusGroup !== undefined
      ? Boolean(options.hasNativeFocusGroup)
      : supportsNativeFocusGroup();

  syncDropdownMenuFallbackRoles(menu, hasNativeFocusGroup);

  const handleMenuKeyDown = (event: KeyboardEvent) => {
    if (!isObjectLike(event)) return;

    try {
      if (event.defaultPrevented === true) return;
    } catch {
      return;
    }

    let key: unknown;
    try {
      key = event.key;
    } catch {
      return;
    }

    if (key === 'Escape') {
      if (hasMenuNavigationModifier(event)) return;
      try {
        if (typeof event.preventDefault === 'function') {
          event.preventDefault();
        }
      } catch {
        // Ignore preventDefault failures.
      }
      try {
        if (typeof event.stopPropagation === 'function') {
          event.stopPropagation();
        }
      } catch {
        // Ignore stopPropagation failures.
      }
      try {
        if (typeof closeMenu === 'function') {
          closeMenu(true);
        }
      } catch {
        // Ignore close callback failures.
      }
      return;
    }

    if (key === 'Tab') {
      if (hasMenuNavigationModifier(event)) return;
      try {
        if (typeof closeMenu === 'function') {
          closeMenu(false);
        }
      } catch {
        // Ignore close callback failures.
      }
      return;
    }

    if (
      !hasNativeFocusGroup &&
      (key === 'ArrowDown' ||
        key === 'ArrowUp' ||
        key === 'Home' ||
        key === 'End')
    ) {
      if (hasMenuNavigationModifier(event)) return;
      const items = getEnabledMenuItems(menu);
      if (items.length === 0) return;

      const activeElement = readActiveElementSafely(resolveOwnerDocument(menu));
      const current = activeElement
        ? items.indexOf(activeElement as HTMLElement)
        : -1;
      let nextIndex = 0;
      if (key === 'Home') {
        nextIndex = 0;
      } else if (key === 'End') {
        nextIndex = items.length - 1;
      } else if (current < 0) {
        nextIndex = key === 'ArrowUp' ? items.length - 1 : 0;
      } else {
        nextIndex =
          (current + (key === 'ArrowUp' ? -1 : 1) + items.length) %
          items.length;
      }

      try {
        if (typeof event.preventDefault === 'function') {
          event.preventDefault();
        }
      } catch {
        // Ignore preventDefault failures.
      }
      try {
        if (typeof event.stopImmediatePropagation === 'function') {
          event.stopImmediatePropagation();
        }
      } catch {
        // Ignore stopImmediatePropagation failures.
      }
      focusMenuItemSafely(items[nextIndex]);
    }
  };

  const handleToggle = (event: Event) => {
    const isOpen = resolvePopoverToggleOpen(event, content);
    try {
      if (typeof setOpen === 'function') {
        setOpen(isOpen);
      }
    } catch {
      // Ignore state update failures.
    }

    if (isOpen) {
      syncDropdownMenuFallbackRoles(menu, hasNativeFocusGroup);
      positionPopoverFallback(readRefCurrent(triggerRef), content, align);
      const pendingFocus = readRefCurrent(focusOnOpenRef);
      const openedByPointer = readRefCurrent(pointerOpenRef) === true;
      if (pendingFocus && !openedByPointer) {
        const items = getEnabledMenuItems(menu);
        const item =
          pendingFocus === 'last' ? items[items.length - 1] : items[0];
        focusMenuItemSafely(item);
      }
      writeRefCurrent(focusOnOpenRef, null);
      writeRefCurrent(pointerOpenRef, false);
    } else {
      clearPopoverFallbackPosition(content);
      writeRefCurrent(focusOnOpenRef, null);
      writeRefCurrent(pointerOpenRef, false);
    }
  };

  let menuAttached = false;
  try {
    if (typeof menu.addEventListener === 'function') {
      menu.addEventListener('keydown', handleMenuKeyDown, true);
      menuAttached = true;
    }
  } catch {
    menuAttached = false;
  }

  let contentAttached = false;
  try {
    if (typeof content.addEventListener === 'function') {
      content.addEventListener('toggle', handleToggle);
      contentAttached = true;
    }
  } catch {
    contentAttached = false;
  }

  // Re-apply fallback positioning if the effect re-runs (for example when
  // `align` changes or StrictMode re-binds) while the menu is already open.
  if (isPopoverOpenSafe(content)) {
    positionPopoverFallback(readRefCurrent(triggerRef), content, align);
  }

  return () => {
    if (menuAttached) {
      menuAttached = false;
      try {
        if (typeof menu.removeEventListener === 'function') {
          menu.removeEventListener('keydown', handleMenuKeyDown, true);
        }
      } catch {
        // Ignore listener removal failures on detached or restricted nodes.
      }
    }
    if (contentAttached) {
      contentAttached = false;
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

export function bindDropdownMenuOutsideFocus(options: {
  readonly open: boolean;
  readonly content: HTMLElement | null;
  readonly triggerRef: React.RefObject<HTMLElement | null>;
  readonly closeMenu: (restoreFocus?: boolean) => void;
  readonly doc?: Pick<
    Document,
    'addEventListener' | 'removeEventListener'
  > | null;
}): () => void {
  const { open, content, triggerRef, closeMenu, doc } = options;
  if (!open || !isObjectLike(content)) return () => {};

  const targetDoc = doc !== undefined ? doc : resolveOwnerDocument(content);
  if (!isObjectLike(targetDoc)) return () => {};

  const handleDocumentFocusIn = (event: Event) => {
    if (!isObjectLike(event)) return;
    let target: unknown;
    try {
      target = event.target;
    } catch {
      return;
    }
    if (!target) return;
    if (!isPopoverOpenSafe(content)) return;
    if (
      containsNodeSafely(content, target) ||
      containsNodeSafely(readRefCurrent(triggerRef), target)
    ) {
      return;
    }
    try {
      if (typeof closeMenu === 'function') {
        closeMenu(false);
      }
    } catch {
      // Ignore close callback failures.
    }
  };

  let attached = false;
  try {
    if (typeof targetDoc.addEventListener === 'function') {
      targetDoc.addEventListener('focusin', handleDocumentFocusIn);
      attached = true;
    }
  } catch {
    attached = false;
  }

  return () => {
    if (attached) {
      attached = false;
      try {
        if (typeof targetDoc.removeEventListener === 'function') {
          targetDoc.removeEventListener('focusin', handleDocumentFocusIn);
        }
      } catch {
        // Ignore listener removal failures.
      }
    }
  };
}

function resolveTriggerChildId(
  asChild: boolean,
  children: React.ReactNode
): string | null {
  if (!asChild || !React.isValidElement(children)) return null;
  const childProps = children.props as { id?: unknown } | null | undefined;
  return normalizeNonEmptyId(childProps?.id);
}

function findCustomTriggerIdInChildren(
  children: React.ReactNode,
  depth = 0
): string | null {
  if (
    depth > MAX_CHILDREN_SCAN_DEPTH ||
    children === null ||
    children === undefined ||
    typeof children === 'boolean'
  ) {
    return null;
  }
  if (Array.isArray(children)) {
    for (const child of children) {
      const found = findCustomTriggerIdInChildren(child, depth + 1);
      if (found !== null) return found;
    }
    return null;
  }
  if (!React.isValidElement(children)) {
    return null;
  }
  if (children.type === DropdownMenuTrigger) {
    const triggerProps = children.props as
      DropdownMenuTriggerProps | null | undefined;
    if (!triggerProps) return null;
    const childId = resolveTriggerChildId(
      triggerProps.asChild === true,
      triggerProps.children
    );
    return childId ?? normalizeNonEmptyId(triggerProps.id);
  }
  if (children.type === React.Fragment) {
    const fragmentProps = children.props as
      { children?: React.ReactNode } | null | undefined;
    return findCustomTriggerIdInChildren(fragmentProps?.children, depth + 1);
  }
  return null;
}

export type DropdownMenuProps = React.ComponentProps<'div'> & {
  triggerId?: string;
};

function DropdownMenu({
  className,
  children,
  triggerId: triggerIdProp,
  ...props
}: DropdownMenuProps) {
  const reactId = React.useId();
  const safeId = reactId.replace(/[^a-zA-Z0-9_-]/g, '');
  const defaultTriggerId =
    normalizeNonEmptyId(triggerIdProp) ?? `rate-menu-trigger-${safeId}`;
  const contentId = `rate-menu-content-${safeId}`;

  const staticCustomTriggerId = findCustomTriggerIdInChildren(children);
  const [open, setOpen] = React.useState(false);
  const [customTriggerId, setCustomTriggerId] = React.useState<string | null>(
    staticCustomTriggerId
  );
  const triggerRef = React.useRef<HTMLElement | null>(null);
  const contentRef = React.useRef<HTMLDivElement | null>(null);
  const menuRef = React.useRef<HTMLDivElement | null>(null);
  const focusOnOpenRef = React.useRef<FocusTargetPosition>(null);
  const pointerOpenRef = React.useRef(false);

  const triggerId =
    staticCustomTriggerId ?? customTriggerId ?? defaultTriggerId;

  const closeMenu = React.useCallback((restoreFocus = false) => {
    closePopoverElement({
      content: contentRef.current,
      trigger: triggerRef.current,
      setOpen,
      restoreFocus,
    });
  }, []);

  const value = React.useMemo<DropdownMenuContextValue>(
    () => ({
      triggerId,
      defaultTriggerId,
      contentId,
      open,
      setOpen,
      setCustomTriggerId,
      triggerRef,
      contentRef,
      menuRef,
      focusOnOpenRef,
      pointerOpenRef,
      closeMenu,
    }),
    [triggerId, defaultTriggerId, contentId, open, closeMenu]
  );

  return (
    <DropdownMenuContext.Provider value={value}>
      <div
        {...props}
        data-slot="dropdown-menu"
        className={cn('relative inline-block', className)}
      >
        {children}
      </div>
    </DropdownMenuContext.Provider>
  );
}

export type DropdownMenuTriggerProps = React.ComponentProps<'button'> & {
  asChild?: boolean;
};

function DropdownMenuTrigger({
  asChild = false,
  className,
  id,
  type,
  onPointerDown,
  onKeyDown,
  ref,
  children,
  ...props
}: DropdownMenuTriggerProps) {
  const {
    defaultTriggerId,
    contentId,
    open,
    setCustomTriggerId,
    triggerRef,
    contentRef,
    menuRef,
    focusOnOpenRef,
    pointerOpenRef,
  } = useDropdownMenuContext('DropdownMenuTrigger');

  const mergedRef = mergeElementRefs<HTMLElement>(
    triggerRef,
    ref as React.Ref<HTMLElement> | undefined
  );

  const normalizedId = normalizeNonEmptyId(id);
  const childId = resolveTriggerChildId(asChild, children);
  const explicitTriggerId = childId ?? normalizedId;
  const resolvedId = normalizedId ?? defaultTriggerId;

  React.useEffect(() => {
    setCustomTriggerId(explicitTriggerId);
    return () => {
      setCustomTriggerId(null);
    };
  }, [explicitTriggerId, setCustomTriggerId]);

  const handlePointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    invokeDropdownMenuTriggerPointerDown({
      event,
      onPointerDown,
      focusOnOpenRef,
      pointerOpenRef,
    });
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    invokeDropdownMenuTriggerKeyDown({
      event,
      onKeyDown,
      content: contentRef.current,
      menu: menuRef.current,
      trigger: triggerRef.current,
      focusOnOpenRef,
      pointerOpenRef,
    });
  };

  const safeProps = omitLowercasePopoverTarget(
    props as Record<string, unknown>
  ) as typeof props;

  if (asChild) {
    return (
      <Slot
        {...safeProps}
        ref={mergedRef}
        id={resolvedId}
        data-slot="dropdown-menu-trigger"
        popoverTarget={contentId}
        aria-haspopup="menu"
        aria-expanded={open}
        className={className}
        onPointerDown={handlePointerDown}
        onKeyDown={handleKeyDown}
      >
        {children}
      </Slot>
    );
  }

  return (
    <button
      {...safeProps}
      ref={mergedRef as React.RefCallback<HTMLButtonElement>}
      id={resolvedId}
      data-slot="dropdown-menu-trigger"
      type={type ?? 'button'}
      popoverTarget={contentId}
      aria-haspopup="menu"
      aria-expanded={open}
      className={cn(
        'inline-flex min-h-[44px] cursor-pointer items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface px-[12px] text-[13px] font-medium text-fg-secondary hover:text-fg-primary focus-visible:outline-[2px] focus-visible:outline-solid focus-visible:outline-focus-ring sm:min-h-9',
        className
      )}
      onPointerDown={handlePointerDown}
      onKeyDown={handleKeyDown}
    >
      {children}
    </button>
  );
}

export type DropdownMenuContentProps = React.ComponentProps<'div'> & {
  align?: PopoverAlign;
};

function DropdownMenuContent({
  align = 'start',
  className,
  children,
  onToggle,
  ref,
  ...props
}: DropdownMenuContentProps) {
  const {
    triggerId,
    contentId,
    open,
    setOpen,
    triggerRef,
    contentRef,
    menuRef,
    focusOnOpenRef,
    pointerOpenRef,
    closeMenu,
  } = useDropdownMenuContext('DropdownMenuContent');

  const mergedRef = mergeElementRefs<HTMLDivElement>(contentRef, ref);

  React.useEffect(() => {
    return bindDropdownMenuContent({
      content: contentRef.current,
      menu: menuRef.current,
      triggerRef,
      align,
      setOpen,
      focusOnOpenRef,
      pointerOpenRef,
      closeMenu,
    });
  }, [
    align,
    closeMenu,
    contentRef,
    focusOnOpenRef,
    menuRef,
    pointerOpenRef,
    setOpen,
    triggerRef,
  ]);

  React.useEffect(() => {
    if (!open) return;
    syncDropdownMenuFallbackRoles(menuRef.current, supportsNativeFocusGroup());
    return bindDropdownMenuOutsideFocus({
      open,
      content: contentRef.current,
      triggerRef,
      closeMenu,
    });
  }, [open, closeMenu, contentRef, menuRef, triggerRef]);

  return (
    <div
      {...props}
      ref={mergedRef}
      id={contentId}
      popover="auto"
      data-slot="dropdown-menu-content"
      data-align={align}
      className={cn(styles.panel, 'min-w-[210px]', className)}
      onToggle={onToggle}
    >
      <div
        ref={menuRef}
        {...({ focusgroup: 'menu nomemory' } as Record<string, string>)}
        aria-labelledby={triggerId}
        className="flex flex-col gap-[6px]"
      >
        {children}
      </div>
    </div>
  );
}

export type DropdownMenuItemProps = React.ComponentProps<'button'> & {
  asChild?: boolean;
  variant?: 'default' | 'primary';
  onSelect?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  closeOnSelect?: boolean;
};

function DropdownMenuItem({
  asChild = false,
  variant = 'default',
  className,
  type,
  onSelect,
  onClick,
  closeOnSelect = true,
  ...props
}: DropdownMenuItemProps) {
  const { closeMenu } = useDropdownMenuContext('DropdownMenuItem');

  const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    invokeDropdownMenuItemClick({
      event,
      onSelect,
      onClick,
      closeOnSelect,
      closeMenu,
    });
  };

  const toneClass =
    variant === 'primary'
      ? 'border-ink-primary bg-surface text-ink-primary hover:bg-brand-bg hover:text-ink-primary dark:border-crimson/70 dark:bg-[transparent]'
      : 'border-border-strong bg-surface text-fg-primary hover:bg-elevated hover:text-fg-primary';

  const baseClass = cn(
    styles.menuItem,
    'inline-flex min-h-[44px] w-full cursor-pointer items-center justify-start gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid px-[12px] py-[6px] text-left text-[13px] leading-tight font-semibold whitespace-normal transition-colors focus-visible:outline-[2px] focus-visible:outline-solid focus-visible:outline-focus-ring sm:min-h-9',
    toneClass,
    className
  );

  if (asChild) {
    return (
      <Slot
        {...props}
        data-slot="dropdown-menu-item"
        className={baseClass}
        onClick={handleClick}
      />
    );
  }

  return (
    <button
      {...props}
      data-slot="dropdown-menu-item"
      type={type ?? 'button'}
      className={baseClass}
      onClick={handleClick}
    />
  );
}

export type DropdownMenuLinkProps = React.ComponentProps<'a'> & {
  asChild?: boolean;
  closeOnSelect?: boolean;
};

function DropdownMenuLink({
  asChild = false,
  className,
  href,
  children,
  onClick,
  closeOnSelect = true,
  ...props
}: DropdownMenuLinkProps) {
  const { closeMenu } = useDropdownMenuContext('DropdownMenuLink');

  const handleClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
    invokeDropdownMenuLinkClick({
      event,
      onClick,
      closeOnSelect,
      closeMenu,
    });
  };

  const baseClass = cn(
    'inline-flex min-h-[44px] w-full cursor-pointer items-center justify-start gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-strong bg-surface px-[12px] py-[6px] text-left text-[13px] leading-tight font-semibold whitespace-normal text-fg-primary no-underline transition-colors hover:bg-elevated hover:text-fg-primary focus-visible:outline-[2px] focus-visible:outline-solid focus-visible:outline-focus-ring sm:min-h-9',
    className
  );

  if (asChild) {
    return (
      <Slot
        {...props}
        data-slot="dropdown-menu-link"
        className={baseClass}
        onClick={handleClick}
      >
        {children}
      </Slot>
    );
  }

  return (
    <a
      {...props}
      data-slot="dropdown-menu-link"
      href={href}
      className={baseClass}
      onClick={handleClick}
    >
      {children}
    </a>
  );
}

export type DropdownMenuSeparatorProps = React.ComponentProps<'hr'>;

function DropdownMenuSeparator({
  className,
  ...props
}: DropdownMenuSeparatorProps) {
  return (
    <hr
      {...props}
      aria-hidden="true"
      data-slot="dropdown-menu-separator"
      className={cn(styles.separator, className)}
    />
  );
}

export {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLink,
  DropdownMenuSeparator,
};
