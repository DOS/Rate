import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLink,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  bindDropdownMenuContent,
  bindDropdownMenuOutsideFocus,
  focusMenuItemSafely,
  getEnabledMenuItems,
  handleDropdownMenuTriggerKeyDown,
  hasMenuNavigationModifier,
  supportsNativeFocusGroup,
  syncDropdownMenuFallbackRoles,
} from '../dropdown-menu';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPONENT_PATH = join(HERE, '..', 'dropdown-menu.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

interface MockStyle {
  left: string;
  top: string;
  removed: string[];
  removeProperty: (prop: string) => string;
}

function createMockStyle(): MockStyle {
  return {
    left: '',
    top: '',
    removed: [],
    removeProperty(prop: string) {
      this.removed.push(prop);
      if (prop === 'left') this.left = '';
      if (prop === 'top') this.top = '';
      return '';
    },
  };
}

function withMockGlobals(
  overrides: {
    readonly window?: unknown;
    readonly CSS?: unknown;
    readonly HTMLButtonElement?: unknown;
  },
  fn: () => void
): void {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, { had: boolean; value: unknown }>();

  for (const key of ['window', 'CSS', 'HTMLButtonElement'] as const) {
    if (key in overrides) {
      saved.set(key, { had: Object.hasOwn(g, key), value: g[key] });
      if (overrides[key] === undefined) {
        delete g[key];
      } else {
        g[key] = overrides[key];
      }
    }
  }

  try {
    fn();
  } finally {
    for (const [key, entry] of saved.entries()) {
      if (entry.had) {
        g[key] = entry.value;
      } else {
        delete g[key];
      }
    }
  }
}

interface MockDocument {
  activeElement: Element | null;
  addEventListener: (type: string, listener: EventListener) => void;
  removeEventListener: (type: string, listener: EventListener) => void;
  dispatch: (type: string, event: Record<string, unknown>) => void;
  listenerCount: (type: string) => number;
}

function createMockDocument(
  initialActive: Element | null = null
): MockDocument {
  const listeners = new Map<string, Set<EventListener>>();
  const doc: MockDocument = {
    activeElement: initialActive,
    addEventListener(type: string, listener: EventListener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      listeners.get(type)?.delete(listener);
    },
    dispatch(type: string, event: Record<string, unknown>) {
      const set = listeners.get(type);
      if (!set) return;
      for (const listener of [...set]) {
        listener(event as unknown as Event);
      }
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
  return doc;
}

interface MockMenuItem {
  readonly label: string;
  readonly attributes: Map<string, string>;
  readonly focusCalls: Array<FocusOptions | undefined>;
  isConnected: boolean;
  disabled: boolean;
  hidden: boolean | string;
  inert: boolean;
  parentElement: unknown;
  closest: (selector: string) => unknown;
  getAttribute: (name: string) => string | null;
  hasAttribute: (name: string) => boolean;
  setAttribute: (name: string, value: string) => void;
  focus: (options?: FocusOptions) => void;
}

function createMockMenuItem(options: {
  readonly label: string;
  readonly menu: unknown;
  readonly closestResult?: unknown;
  readonly isConnected?: boolean;
  readonly disabled?: boolean;
  readonly hidden?: boolean | string;
  readonly inert?: boolean;
  readonly attrs?: Record<string, string>;
  readonly parentElement?: unknown;
  readonly onFocus?: (options?: FocusOptions) => void;
}): MockMenuItem {
  const attributes = new Map<string, string>(
    Object.entries(options.attrs ?? {})
  );
  const focusCalls: Array<FocusOptions | undefined> = [];
  const item: MockMenuItem = {
    label: options.label,
    attributes,
    focusCalls,
    isConnected: options.isConnected ?? true,
    disabled: options.disabled ?? false,
    hidden: options.hidden ?? false,
    inert: options.inert ?? false,
    parentElement: options.parentElement ?? options.menu,
    closest(selector: string) {
      if (selector !== '[focusgroup]') return null;
      return 'closestResult' in options ? options.closestResult : options.menu;
    },
    getAttribute(name: string) {
      return attributes.has(name) ? (attributes.get(name) ?? null) : null;
    },
    hasAttribute(name: string) {
      return attributes.has(name);
    },
    setAttribute(name: string, value: string) {
      attributes.set(name, value);
    },
    focus(focusOptions?: FocusOptions) {
      if (options.onFocus) {
        options.onFocus(focusOptions);
      }
      focusCalls.push(focusOptions);
    },
  };
  return item;
}

function createMockMenuElement(options?: {
  readonly ownerDocument?: unknown;
  readonly items?: () => unknown[];
}) {
  const attributes = new Map<string, string>();
  const listeners = new Map<string, Set<EventListener>>();

  const menu = {
    attributes,
    ownerDocument: options?.ownerDocument ?? null,
    setAttribute(name: string, value: string) {
      attributes.set(name, value);
    },
    getAttribute(name: string) {
      return attributes.has(name) ? (attributes.get(name) ?? null) : null;
    },
    querySelectorAll() {
      return options?.items ? options.items() : [];
    },
    addEventListener(type: string, listener: EventListener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      listeners.get(type)?.delete(listener);
    },
    dispatchKeyDown(event: Record<string, unknown>) {
      const set = listeners.get('keydown');
      if (!set) return;
      for (const listener of [...set]) {
        listener(event as unknown as Event);
      }
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
  return menu;
}

function createMockContentElement(options?: {
  readonly rect?: Record<string, unknown>;
  readonly offsetWidth?: number;
  readonly offsetHeight?: number;
  readonly matches?: (selector: string) => boolean;
  readonly showPopover?: () => void;
  readonly hidePopover?: () => void;
  readonly contains?: (node: Node | null) => boolean;
  readonly ownerDocument?: unknown;
}) {
  const style = createMockStyle();
  const dataset: Record<string, string | undefined> = {};
  const listeners = new Map<string, Set<EventListener>>();

  const content = {
    style,
    dataset,
    ownerDocument: options?.ownerDocument ?? null,
    offsetWidth: options?.offsetWidth ?? 210,
    offsetHeight: options?.offsetHeight ?? 140,
    getBoundingClientRect() {
      return (
        options?.rect ?? {
          top: 0,
          bottom: 140,
          left: 0,
          right: 210,
          width: 210,
          height: 140,
        }
      );
    },
    matches: options?.matches,
    showPopover: options?.showPopover,
    hidePopover: options?.hidePopover,
    contains: options?.contains ?? (() => false),
    addEventListener(type: string, listener: EventListener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      listeners.get(type)?.delete(listener);
    },
    dispatchToggle(event: Record<string, unknown>) {
      const set = listeners.get('toggle');
      if (!set) return;
      for (const listener of [...set]) {
        listener(event as unknown as Event);
      }
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
  return content;
}

describe('DropdownMenu Wave 173 hardening (DOS/Rate#5703)', () => {
  describe('supportsNativeFocusGroup', () => {
    it('detects focusGroup safely without throwing on missing or hostile prototypes', () => {
      assert.equal(supportsNativeFocusGroup({}), false);
      assert.equal(supportsNativeFocusGroup({ focusGroup: 'menu' }), true);
      assert.equal(supportsNativeFocusGroup(null), false);
      assert.equal(supportsNativeFocusGroup('primitive'), false);
      assert.equal(supportsNativeFocusGroup(makeRevokedProxy({})), false);
      assert.equal(supportsNativeFocusGroup(), false);
    });
  });

  describe('getEnabledMenuItems', () => {
    it('excludes disabled, aria-disabled, hidden, aria-hidden, inert, detached, and nested items without HTMLButtonElement', () => {
      withMockGlobals({ HTMLButtonElement: undefined }, () => {
        const menu = createMockMenuElement({
          items: () => allItems,
        });
        const nestedMenu = {};
        const hiddenWrapper = {
          hidden: true,
          parentElement: menu,
        };
        const inertWrapper = {
          inert: true,
          parentElement: menu,
        };
        const ariaHiddenWrapper = {
          getAttribute: (name: string) =>
            name === 'aria-hidden' ? 'true' : null,
          parentElement: menu,
        };

        const validA = createMockMenuItem({ label: 'A', menu });
        const validB = createMockMenuItem({ label: 'B', menu });
        const disabledProp = createMockMenuItem({
          label: 'disabled-prop',
          menu,
          disabled: true,
        });
        const disabledAttr = createMockMenuItem({
          label: 'disabled-attr',
          menu,
          attrs: { disabled: '' },
        });
        const ariaDisabled = createMockMenuItem({
          label: 'aria-disabled',
          menu,
          attrs: { 'aria-disabled': 'true' },
        });
        const hiddenProp = createMockMenuItem({
          label: 'hidden-prop',
          menu,
          hidden: true,
        });
        const hiddenUntilFound = createMockMenuItem({
          label: 'hidden-until-found',
          menu,
          hidden: 'until-found',
        });
        const hiddenAttr = createMockMenuItem({
          label: 'hidden-attr',
          menu,
          attrs: { hidden: '' },
        });
        const ariaHidden = createMockMenuItem({
          label: 'aria-hidden',
          menu,
          attrs: { 'aria-hidden': 'true' },
        });
        const inertProp = createMockMenuItem({
          label: 'inert-prop',
          menu,
          inert: true,
        });
        const inertAttr = createMockMenuItem({
          label: 'inert-attr',
          menu,
          attrs: { inert: '' },
        });
        const detached = createMockMenuItem({
          label: 'detached',
          menu,
          isConnected: false,
        });
        const nestedSubmenuItem = createMockMenuItem({
          label: 'nested',
          menu,
          closestResult: nestedMenu,
        });
        const insideHiddenWrapper = createMockMenuItem({
          label: 'wrapped-hidden',
          menu,
          parentElement: hiddenWrapper,
        });
        const insideInertWrapper = createMockMenuItem({
          label: 'wrapped-inert',
          menu,
          parentElement: inertWrapper,
        });
        const insideAriaHiddenWrapper = createMockMenuItem({
          label: 'wrapped-aria-hidden',
          menu,
          parentElement: ariaHiddenWrapper,
        });

        const allItems: unknown[] = [
          validA,
          disabledProp,
          disabledAttr,
          ariaDisabled,
          hiddenProp,
          hiddenUntilFound,
          hiddenAttr,
          ariaHidden,
          inertProp,
          inertAttr,
          detached,
          nestedSubmenuItem,
          insideHiddenWrapper,
          insideInertWrapper,
          insideAriaHiddenWrapper,
          validB,
        ];

        const enabled = getEnabledMenuItems(menu as unknown as HTMLElement);
        assert.deepEqual(enabled, [
          validA as unknown as HTMLElement,
          validB as unknown as HTMLElement,
        ]);
      });
    });

    it('guards throwing querySelectorAll, throwing closest, hostile items, cyclic parents, and revoked proxies', () => {
      assert.deepEqual(getEnabledMenuItems(null), []);
      assert.deepEqual(
        getEnabledMenuItems(makeRevokedProxy({}) as unknown as HTMLElement),
        []
      );

      const throwingQueryMenu = {
        querySelectorAll() {
          throw new Error('selector failed');
        },
      };
      assert.deepEqual(
        getEnabledMenuItems(throwingQueryMenu as unknown as HTMLElement),
        []
      );

      const menu = createMockMenuElement({
        items: () => items,
      });
      const validItem = createMockMenuItem({ label: 'ok', menu });
      const throwingClosestItem = {
        closest() {
          throw new Error('closest failed');
        },
      };
      const throwingDisabledItem = {
        closest: () => menu,
        get disabled() {
          throw new Error('disabled denied');
        },
      };
      const cyclicNode: Record<string, unknown> = {};
      cyclicNode.parentElement = cyclicNode;
      const cyclicParentItem = createMockMenuItem({
        label: 'cyclic-ok',
        menu,
        parentElement: cyclicNode,
      });

      const items: unknown[] = [
        null,
        makeRevokedProxy({}),
        throwingClosestItem,
        throwingDisabledItem,
        validItem,
        cyclicParentItem,
      ];

      const enabled = getEnabledMenuItems(menu as unknown as HTMLElement);
      assert.deepEqual(enabled, [
        validItem as unknown as HTMLElement,
        cyclicParentItem as unknown as HTMLElement,
      ]);
    });
  });

  describe('focusMenuItemSafely', () => {
    it('focuses valid items with preventScroll, falls back to focusElementSafely on TypeError, and blocks unavailable items', () => {
      const menu = createMockMenuElement();
      const valid = createMockMenuItem({ label: 'valid', menu });
      assert.equal(focusMenuItemSafely(valid), true);
      assert.deepEqual(valid.focusCalls, [{ preventScroll: true }]);

      // Fallback to 0-arg focus when options object throws TypeError.
      const argLog: unknown[] = [];
      const legacyFocusItem = {
        isConnected: true,
        focus(options?: FocusOptions) {
          argLog.push(options);
          if (options !== undefined) {
            throw new TypeError('FocusOptions unsupported');
          }
        },
      };
      assert.equal(focusMenuItemSafely(legacyFocusItem), true);
      assert.deepEqual(argLog, [{ preventScroll: true }, undefined]);

      // Generic error from focus() returns false without throwing or retrying.
      let genericCalls = 0;
      const throwingFocusItem = {
        isConnected: true,
        focus() {
          genericCalls += 1;
          throw new Error('focus blocked');
        },
      };
      assert.equal(focusMenuItemSafely(throwingFocusItem), false);
      assert.equal(genericCalls, 1);

      // Unavailable items are never focused.
      const detached = createMockMenuItem({
        label: 'detached',
        menu,
        isConnected: false,
      });
      const hidden = createMockMenuItem({
        label: 'hidden',
        menu,
        hidden: true,
      });
      const inert = createMockMenuItem({
        label: 'inert',
        menu,
        inert: true,
      });
      const disabled = createMockMenuItem({
        label: 'disabled',
        menu,
        disabled: true,
      });
      assert.equal(focusMenuItemSafely(detached), false);
      assert.equal(focusMenuItemSafely(hidden), false);
      assert.equal(focusMenuItemSafely(inert), false);
      assert.equal(focusMenuItemSafely(disabled), false);
      assert.equal(focusMenuItemSafely(makeRevokedProxy({})), false);
      assert.equal(detached.focusCalls.length, 0);
      assert.equal(hidden.focusCalls.length, 0);
      assert.equal(inert.focusCalls.length, 0);
      assert.equal(disabled.focusCalls.length, 0);
    });
  });

  describe('syncDropdownMenuFallbackRoles', () => {
    it('skips role mutations when native focusgroup is supported, and syncs dynamically added items in fallback mode', () => {
      const dynamicItems: MockMenuItem[] = [];
      const menu = createMockMenuElement({
        items: () => dynamicItems,
      });
      const firstItem = createMockMenuItem({ label: 'first', menu });
      const checkItem = createMockMenuItem({
        label: 'check',
        menu,
        attrs: { role: 'menuitemcheckbox' },
      });
      const nestedItem = createMockMenuItem({
        label: 'nested',
        menu,
        closestResult: {},
      });
      dynamicItems.push(firstItem, checkItem, nestedItem);

      // Native focusgroup: do not mutate roles.
      syncDropdownMenuFallbackRoles(menu as unknown as HTMLElement, true);
      assert.equal(menu.getAttribute('role'), null);
      assert.equal(firstItem.getAttribute('role'), null);

      // Fallback mode: sets role="menu" and role="menuitem" on unroled direct items.
      syncDropdownMenuFallbackRoles(menu as unknown as HTMLElement, false);
      assert.equal(menu.getAttribute('role'), 'menu');
      assert.equal(firstItem.getAttribute('role'), 'menuitem');
      assert.equal(checkItem.getAttribute('role'), 'menuitemcheckbox');
      assert.equal(nestedItem.getAttribute('role'), null);

      // Dynamically rendered item added later receives role="menuitem" on re-sync.
      const addedLater = createMockMenuItem({ label: 'later', menu });
      dynamicItems.push(addedLater);
      syncDropdownMenuFallbackRoles(menu as unknown as HTMLElement, false);
      assert.equal(addedLater.getAttribute('role'), 'menuitem');
    });

    it('survives throwing setAttribute, querySelectorAll, and revoked proxies', () => {
      assert.doesNotThrow(() =>
        syncDropdownMenuFallbackRoles(
          makeRevokedProxy({}) as unknown as HTMLElement,
          false
        )
      );
      const hostileMenu = {
        setAttribute() {
          throw new Error('setAttribute denied');
        },
        querySelectorAll() {
          throw new Error('querySelectorAll denied');
        },
      };
      assert.doesNotThrow(() =>
        syncDropdownMenuFallbackRoles(
          hostileMenu as unknown as HTMLElement,
          false
        )
      );
    });
  });

  describe('handleDropdownMenuTriggerKeyDown and modifier guards', () => {
    it('ignores modified ArrowDown/ArrowUp/Enter/Space keys on the trigger', () => {
      const focusOnOpenRef = { current: null as 'first' | 'last' | null };
      const pointerOpenRef = { current: true };
      let showCalls = 0;
      let clickCalls = 0;
      const content = createMockContentElement({
        matches: () => false,
        showPopover: () => {
          showCalls += 1;
        },
      });
      const trigger = {
        click() {
          clickCalls += 1;
        },
      } as unknown as HTMLElement;

      const modifiedCases = [
        { key: 'ArrowDown', altKey: true },
        { key: 'ArrowUp', metaKey: true },
        { key: 'ArrowDown', ctrlKey: true },
        { key: 'Enter', metaKey: true },
        { key: ' ', ctrlKey: true },
      ];

      for (const tc of modifiedCases) {
        let prevented = false;
        assert.equal(hasMenuNavigationModifier(tc), true);
        handleDropdownMenuTriggerKeyDown({
          event: {
            ...tc,
            preventDefault() {
              prevented = true;
            },
          },
          content: content as unknown as HTMLElement,
          menu: null,
          trigger,
          focusOnOpenRef,
          pointerOpenRef,
        });
        assert.equal(prevented, false, `Must not preventDefault for ${tc.key}`);
      }

      assert.equal(showCalls, 0);
      assert.equal(clickCalls, 0);
      assert.equal(focusOnOpenRef.current, null);
      assert.equal(pointerOpenRef.current, true);
    });

    it('survives :popover-open SyntaxError on trigger ArrowDown/ArrowUp and falls back from showPopover to trigger.click()', () => {
      const focusOnOpenRef = { current: null as 'first' | 'last' | null };
      const pointerOpenRef = { current: true };
      let clickCalls = 0;
      const content = createMockContentElement({
        matches() {
          throw new DOMException(
            "':popover-open' is not a valid selector",
            'SyntaxError'
          );
        },
        showPopover() {
          throw new Error('showPopover unsupported');
        },
      });
      const trigger = {
        click() {
          clickCalls += 1;
        },
      } as unknown as HTMLElement;

      let prevented = false;
      assert.doesNotThrow(() =>
        handleDropdownMenuTriggerKeyDown({
          event: {
            key: 'ArrowUp',
            preventDefault() {
              prevented = true;
            },
          },
          content: content as unknown as HTMLElement,
          menu: null,
          trigger,
          focusOnOpenRef,
          pointerOpenRef,
        })
      );

      assert.equal(prevented, true);
      assert.equal(focusOnOpenRef.current, 'last');
      assert.equal(pointerOpenRef.current, false);
      assert.equal(clickCalls, 1);
    });

    it('focuses first or last enabled item when trigger receives ArrowDown/ArrowUp while already open', () => {
      const focusOnOpenRef = { current: null as 'first' | 'last' | null };
      const pointerOpenRef = { current: false };
      let items: MockMenuItem[] = [];
      const menu = createMockMenuElement({ items: () => items });
      const firstDisabled = createMockMenuItem({
        label: 'disabled-first',
        menu,
        disabled: true,
      });
      const firstEnabled = createMockMenuItem({ label: 'first', menu });
      const lastEnabled = createMockMenuItem({ label: 'last', menu });
      const lastHidden = createMockMenuItem({
        label: 'hidden-last',
        menu,
        hidden: true,
      });
      items = [firstDisabled, firstEnabled, lastEnabled, lastHidden];

      const content = createMockContentElement({ matches: () => true });

      handleDropdownMenuTriggerKeyDown({
        event: { key: 'ArrowDown', preventDefault() {} },
        content: content as unknown as HTMLElement,
        menu: menu as unknown as HTMLElement,
        trigger: null,
        focusOnOpenRef,
        pointerOpenRef,
      });
      assert.equal(firstEnabled.focusCalls.length, 1);

      handleDropdownMenuTriggerKeyDown({
        event: { key: 'ArrowUp', preventDefault() {} },
        content: content as unknown as HTMLElement,
        menu: menu as unknown as HTMLElement,
        trigger: null,
        focusOnOpenRef,
        pointerOpenRef,
      });
      assert.equal(lastEnabled.focusCalls.length, 1);
    });
  });

  describe('bindDropdownMenuContent', () => {
    it('navigates enabled items using menu.ownerDocument and never hijacks modified Arrow/Home/End keys', () => {
      const ownerDoc = createMockDocument();
      let items: MockMenuItem[] = [];
      const menu = createMockMenuElement({
        ownerDocument: ownerDoc,
        items: () => items,
      });
      const itemA = createMockMenuItem({
        label: 'A',
        menu,
        onFocus() {
          ownerDoc.activeElement = itemA as unknown as Element;
        },
      });
      const itemDisabled = createMockMenuItem({
        label: 'disabled',
        menu,
        disabled: true,
      });
      const itemB = createMockMenuItem({
        label: 'B',
        menu,
        onFocus() {
          ownerDoc.activeElement = itemB as unknown as Element;
        },
      });
      const itemC = createMockMenuItem({
        label: 'C',
        menu,
        onFocus() {
          ownerDoc.activeElement = itemC as unknown as Element;
        },
      });
      items = [itemA, itemDisabled, itemB, itemC];
      ownerDoc.activeElement = itemA as unknown as Element;

      const content = createMockContentElement({
        ownerDocument: ownerDoc,
        matches: () => true,
      });
      const closeCalls: boolean[] = [];

      const cleanup = bindDropdownMenuContent({
        content: content as unknown as HTMLElement,
        menu: menu as unknown as HTMLElement,
        triggerRef: { current: null },
        align: 'start',
        setOpen: () => {},
        focusOnOpenRef: { current: null },
        pointerOpenRef: { current: false },
        closeMenu: (restoreFocus = false) => closeCalls.push(restoreFocus),
        hasNativeFocusGroup: false,
      });

      // Modified navigation keys must be ignored completely.
      for (const modEvent of [
        { key: 'ArrowDown', altKey: true },
        { key: 'ArrowUp', metaKey: true },
        { key: 'Home', ctrlKey: true },
        { key: 'End', ctrlKey: true },
        { key: 'ArrowDown', metaKey: true },
        { key: 'End', altKey: true },
        { key: 'Escape', ctrlKey: true },
      ]) {
        let prevented = false;
        let stoppedImmediate = false;
        menu.dispatchKeyDown({
          ...modEvent,
          preventDefault() {
            prevented = true;
          },
          stopImmediatePropagation() {
            stoppedImmediate = true;
          },
        });
        assert.equal(prevented, false);
        assert.equal(stoppedImmediate, false);
      }
      assert.equal(ownerDoc.activeElement, itemA as unknown as Element);
      assert.deepEqual(closeCalls, []);

      // Unmodified ArrowDown skips disabled item -> focuses B.
      let downPrevented = false;
      let downStopped = false;
      menu.dispatchKeyDown({
        key: 'ArrowDown',
        preventDefault() {
          downPrevented = true;
        },
        stopImmediatePropagation() {
          downStopped = true;
        },
      });
      assert.equal(downPrevented, true);
      assert.equal(downStopped, true);
      assert.equal(ownerDoc.activeElement, itemB as unknown as Element);

      // End -> focuses C; ArrowDown wraps to A; Home -> A; ArrowUp wraps to C.
      menu.dispatchKeyDown({
        key: 'End',
        preventDefault() {},
        stopImmediatePropagation() {},
      });
      assert.equal(ownerDoc.activeElement, itemC as unknown as Element);

      menu.dispatchKeyDown({
        key: 'ArrowDown',
        preventDefault() {},
        stopImmediatePropagation() {},
      });
      assert.equal(ownerDoc.activeElement, itemA as unknown as Element);

      menu.dispatchKeyDown({
        key: 'ArrowUp',
        preventDefault() {},
        stopImmediatePropagation() {},
      });
      assert.equal(ownerDoc.activeElement, itemC as unknown as Element);

      menu.dispatchKeyDown({
        key: 'Home',
        preventDefault() {},
        stopImmediatePropagation() {},
      });
      assert.equal(ownerDoc.activeElement, itemA as unknown as Element);

      // Shift+Tab closes without restoring focus; Escape closes and restores focus.
      menu.dispatchKeyDown({ key: 'Tab', shiftKey: true });
      let escPrevented = false;
      let escStopped = false;
      menu.dispatchKeyDown({
        key: 'Escape',
        preventDefault() {
          escPrevented = true;
        },
        stopPropagation() {
          escStopped = true;
        },
      });
      assert.equal(escPrevented, true);
      assert.equal(escStopped, true);
      assert.deepEqual(closeCalls, [false, true]);

      cleanup();
      assert.equal(menu.listenerCount('keydown'), 0);
      assert.equal(content.listenerCount('toggle'), 0);
    });

    it('re-syncs fallback roles on open, handles :popover-open SyntaxError, repositions on align re-bind, and cleans up fallback position', () => {
      withMockGlobals(
        {
          window: { innerWidth: 1000, innerHeight: 700 },
          CSS: { supports: () => false },
        },
        () => {
          const dynamicItems: MockMenuItem[] = [];
          const menu = createMockMenuElement({ items: () => dynamicItems });
          const trigger = {
            getBoundingClientRect: () => ({
              top: 60,
              bottom: 96,
              left: 300,
              right: 420,
              width: 120,
              height: 36,
            }),
          } as unknown as HTMLElement;

          let isOpen = false;
          let throwSyntax = true;
          const content = createMockContentElement({
            rect: { width: 210, height: 140 },
            matches() {
              if (throwSyntax) {
                throw new DOMException(
                  "':popover-open' is not a valid selector",
                  'SyntaxError'
                );
              }
              return isOpen;
            },
          });

          const openStates: boolean[] = [];
          const focusOnOpenRef = {
            current: 'first' as 'first' | 'last' | null,
          };
          const pointerOpenRef = { current: false };

          const cleanupA = bindDropdownMenuContent({
            content: content as unknown as HTMLElement,
            menu: menu as unknown as HTMLElement,
            triggerRef: { current: trigger },
            align: 'start',
            setOpen: (next) => openStates.push(next),
            focusOnOpenRef,
            pointerOpenRef,
            closeMenu: () => {},
            hasNativeFocusGroup: false,
          });

          // Dynamically render an item after mount, before opening.
          const dynamicItem = createMockMenuItem({ label: 'dynamic', menu });
          dynamicItems.push(dynamicItem);
          assert.equal(dynamicItem.getAttribute('role'), null);

          // Toggle open with newState="open" succeeds even when matches() throws SyntaxError.
          content.dispatchToggle({ newState: 'open' });
          assert.deepEqual(openStates, [true]);
          assert.equal(dynamicItem.getAttribute('role'), 'menuitem');
          assert.equal(dynamicItem.focusCalls.length, 1);
          assert.equal(content.dataset.positioned, 'true');
          assert.equal(content.style.left, '300px');
          assert.equal(content.style.top, '102px');
          assert.equal(focusOnOpenRef.current, null);

          // Toggle close with undefined newState + throwing matches(':popover-open') clears fallback position safely.
          assert.doesNotThrow(() => content.dispatchToggle({}));
          assert.deepEqual(openStates, [true, false]);
          assert.equal(content.dataset.positioned, undefined);
          assert.equal(content.style.left, '');

          // Simulate align re-bind while already open.
          throwSyntax = false;
          isOpen = true;
          cleanupA();
          assert.equal(content.dataset.positioned, undefined);

          const cleanupB = bindDropdownMenuContent({
            content: content as unknown as HTMLElement,
            menu: menu as unknown as HTMLElement,
            triggerRef: { current: trigger },
            align: 'end',
            setOpen: (next) => openStates.push(next),
            focusOnOpenRef,
            pointerOpenRef,
            closeMenu: () => {},
            hasNativeFocusGroup: false,
          });

          assert.equal(content.dataset.positioned, 'true');
          assert.equal(content.style.left, '210px');
          assert.equal(content.style.top, '102px');

          // Unmount cleanup clears fallback position and removes listeners.
          cleanupB();
          assert.equal(content.dataset.positioned, undefined);
          assert.equal(content.style.left, '');
          assert.equal(content.style.top, '');
          assert.equal(menu.listenerCount('keydown'), 0);
          assert.equal(content.listenerCount('toggle'), 0);
        }
      );
    });
  });

  describe('bindDropdownMenuOutsideFocus', () => {
    it('attaches focusin only when open using content.ownerDocument and guards :popover-open SyntaxError', () => {
      const ownerDoc = createMockDocument();
      const insideNode = { id: 'inside' } as unknown as Node;
      const triggerNode = { id: 'trigger' } as unknown as Node;
      const outsideNode = { id: 'outside' } as unknown as Node;

      let matchesResult = true;
      let throwSyntax = false;
      const content = createMockContentElement({
        ownerDocument: ownerDoc,
        matches() {
          if (throwSyntax) {
            throw new DOMException(
              "':popover-open' is not a valid selector",
              'SyntaxError'
            );
          }
          return matchesResult;
        },
        contains: (node) => node === insideNode,
      });
      const trigger = {
        contains: (node: Node | null) => node === triggerNode,
      } as unknown as HTMLElement;

      const closeCalls: boolean[] = [];

      // Closed state: ZERO document listener attached.
      const closedCleanup = bindDropdownMenuOutsideFocus({
        open: false,
        content: content as unknown as HTMLElement,
        triggerRef: { current: trigger },
        closeMenu: (restore = false) => closeCalls.push(restore),
      });
      assert.equal(ownerDoc.listenerCount('focusin'), 0);
      closedCleanup();

      // Open state: listener attached to content.ownerDocument.
      const openCleanup = bindDropdownMenuOutsideFocus({
        open: true,
        content: content as unknown as HTMLElement,
        triggerRef: { current: trigger },
        closeMenu: (restore = false) => closeCalls.push(restore),
      });
      assert.equal(ownerDoc.listenerCount('focusin'), 1);

      // Focus inside content or trigger does not close.
      ownerDoc.dispatch('focusin', { target: insideNode });
      ownerDoc.dispatch('focusin', { target: triggerNode });
      assert.deepEqual(closeCalls, []);

      // Focus outside while matches(':popover-open') throws SyntaxError -> returns safely without closing.
      throwSyntax = true;
      assert.doesNotThrow(() =>
        ownerDoc.dispatch('focusin', { target: outsideNode })
      );
      assert.deepEqual(closeCalls, []);

      // Focus outside while closed -> does not close.
      throwSyntax = false;
      matchesResult = false;
      ownerDoc.dispatch('focusin', { target: outsideNode });
      assert.deepEqual(closeCalls, []);

      // Focus outside while open -> closes without restoring focus.
      matchesResult = true;
      ownerDoc.dispatch('focusin', { target: outsideNode });
      assert.deepEqual(closeCalls, [false]);

      // Cleanup detaches listener.
      openCleanup();
      assert.equal(ownerDoc.listenerCount('focusin'), 0);
    });

    it('isolates throwing ownerDocument, event.target, contains, and add/removeEventListener', () => {
      const throwingDoc = {
        addEventListener() {
          throw new Error('add failed');
        },
        removeEventListener() {
          throw new Error('remove should not be called');
        },
      };
      assert.doesNotThrow(() => {
        const cleanup = bindDropdownMenuOutsideFocus({
          open: true,
          content: { ownerDocument: throwingDoc } as unknown as HTMLElement,
          triggerRef: { current: null },
          closeMenu: () => {},
        });
        cleanup();
      });

      const ownerDoc = createMockDocument();
      const hostileContent = {
        ownerDocument: ownerDoc,
        matches: () => true,
        contains() {
          throw new Error('contains failed');
        },
      };
      let closed = 0;
      const cleanup = bindDropdownMenuOutsideFocus({
        open: true,
        content: hostileContent as unknown as HTMLElement,
        triggerRef: { current: null },
        closeMenu: () => {
          closed += 1;
        },
      });
      assert.doesNotThrow(() =>
        ownerDoc.dispatch('focusin', {
          get target() {
            throw new Error('target denied');
          },
        })
      );
      assert.equal(closed, 0);
      cleanup();
    });
  });

  describe('Custom DropdownMenuTrigger id ARIA synchronization and SSR invariants', () => {
    it('syncs custom id passed directly to DropdownMenuTrigger with aria-labelledby on the menu container', () => {
      const html = renderToStaticMarkup(
        React.createElement(
          DropdownMenu,
          null,
          React.createElement(
            DropdownMenuTrigger,
            { id: 'custom-actions-trigger' },
            'Actions'
          ),
          React.createElement(
            DropdownMenuContent,
            { align: 'end' },
            React.createElement(DropdownMenuItem, null, 'Copy link')
          )
        )
      );

      assert.match(html, /<button\b[^>]*id="custom-actions-trigger"/);
      assert.match(
        html,
        /focusgroup="menu nomemory"[^>]*aria-labelledby="custom-actions-trigger"/
      );
      assert.doesNotMatch(html, /\brole="menu"\b/);
      assert.doesNotMatch(html, /\brole="menuitem"\b/);
    });

    it('syncs custom id from DropdownMenuTrigger asChild child element with aria-labelledby', () => {
      const html = renderToStaticMarkup(
        React.createElement(
          DropdownMenu,
          null,
          React.createElement(
            DropdownMenuTrigger,
            { asChild: true },
            React.createElement(
              'button',
              { type: 'button', id: 'as-child-sort-btn' },
              'Sort'
            )
          ),
          React.createElement(
            DropdownMenuContent,
            null,
            React.createElement(
              DropdownMenuLink,
              { href: '/phones?sort=top' },
              'Top rated'
            )
          )
        )
      );

      assert.match(html, /<button\b[^>]*id="as-child-sort-btn"/);
      assert.match(html, /aria-labelledby="as-child-sort-btn"/);
    });

    it('keeps default SSR markup identical when no custom id or whitespace-only id is passed', () => {
      const defaultHtml = renderToStaticMarkup(
        React.createElement(
          DropdownMenu,
          null,
          React.createElement(DropdownMenuTrigger, null, 'Menu'),
          React.createElement(
            DropdownMenuContent,
            null,
            React.createElement(DropdownMenuItem, null, 'Item'),
            React.createElement(DropdownMenuSeparator, null)
          )
        )
      );
      const idMatch = defaultHtml.match(
        /<button\b[^>]*id="(rate-menu-trigger-[^"]+)"/
      );
      assert.ok(idMatch?.[1], 'Expected default rate-menu-trigger-* id');
      assert.ok(
        defaultHtml.includes(`aria-labelledby="${idMatch[1]}"`),
        'Menu container aria-labelledby must match default trigger id'
      );

      const blankIdHtml = renderToStaticMarkup(
        React.createElement(
          DropdownMenu,
          null,
          React.createElement(DropdownMenuTrigger, { id: '   ' }, 'Menu'),
          React.createElement(
            DropdownMenuContent,
            null,
            React.createElement(DropdownMenuItem, null, 'Item')
          )
        )
      );
      const blankMatch = blankIdHtml.match(
        /<button\b[^>]*id="(rate-menu-trigger-[^"]+)"/
      );
      assert.ok(blankMatch?.[1], 'Whitespace id must fall back to default id');
      assert.ok(blankIdHtml.includes(`aria-labelledby="${blankMatch[1]}"`));
    });

    it('allows DropdownMenuTrigger custom id to override DropdownMenu triggerId while staying linked', () => {
      const html = renderToStaticMarkup(
        React.createElement(
          DropdownMenu,
          { triggerId: 'base-trigger' },
          React.createElement(
            DropdownMenuTrigger,
            { id: 'override-trigger' },
            'Menu'
          ),
          React.createElement(
            DropdownMenuContent,
            null,
            React.createElement(DropdownMenuItem, null, 'Action')
          )
        )
      );

      assert.match(html, /<button\b[^>]*id="override-trigger"/);
      assert.match(html, /aria-labelledby="override-trigger"/);
    });
  });

  describe('Source hygiene invariants', () => {
    it('removes raw :popover-open matches and instanceof HTMLButtonElement from dropdown-menu.tsx', () => {
      const src = readFileSync(COMPONENT_PATH, 'utf8');
      assert.doesNotMatch(src, /\.matches\(\s*['"]:popover-open['"]\s*\)/);
      assert.doesNotMatch(src, /\binstanceof\s+HTMLButtonElement\b/);
    });

    it('contains zero Unicode em-dashes, en-dashes, or slash-ten rating strings', () => {
      const slashTenPattern = new RegExp(`/${'10'}`);
      for (const filePath of [COMPONENT_PATH, TEST_PATH]) {
        const src = readFileSync(filePath, 'utf8');
        assert.equal(
          /[\u2013\u2014]/.test(src),
          false,
          `${filePath} must not contain em-dashes or en-dashes`
        );
        assert.equal(
          slashTenPattern.test(src),
          false,
          `${filePath} must not contain slash-ten strings`
        );
      }
    });
  });
});
