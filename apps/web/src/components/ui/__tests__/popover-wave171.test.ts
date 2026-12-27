import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  Popover,
  PopoverContent,
  PopoverTrigger,
  bindPopoverContentToggle,
  clearPopoverFallbackPosition,
  closePopoverElement,
  focusElementSafely,
  isPopoverOpenSafe,
  mergeElementRefs,
  positionPopoverFallback,
  resolvePopoverToggleOpen,
  shouldRestorePopoverTriggerFocus,
} from '../popover';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPONENT_PATH = join(HERE, '..', 'popover.tsx');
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
  const style: MockStyle = {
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
  return style;
}

function withMockGlobals(
  overrides: {
    readonly window?: unknown;
    readonly CSS?: unknown;
  },
  fn: () => void
): void {
  const g = globalThis as Record<string, unknown>;
  const hadWindow = Object.hasOwn(g, 'window');
  const prevWindow = g.window;
  const hadCss = Object.hasOwn(g, 'CSS');
  const prevCss = g.CSS;

  try {
    if ('window' in overrides) {
      if (overrides.window === undefined) {
        delete g.window;
      } else {
        g.window = overrides.window;
      }
    }
    if ('CSS' in overrides) {
      if (overrides.CSS === undefined) {
        delete g.CSS;
      } else {
        g.CSS = overrides.CSS;
      }
    }
    fn();
  } finally {
    if (hadWindow) {
      g.window = prevWindow;
    } else {
      delete g.window;
    }
    if (hadCss) {
      g.CSS = prevCss;
    } else {
      delete g.CSS;
    }
  }
}

function createMockContentElement(options?: {
  readonly rect?: Record<string, unknown>;
  readonly offsetWidth?: number;
  readonly offsetHeight?: number;
  readonly matches?: (selector: string) => boolean;
  readonly hidePopover?: () => void;
  readonly contains?: (node: Node | null) => boolean;
}) {
  const style = createMockStyle();
  const dataset: Record<string, string | undefined> = {};
  const listeners = new Map<string, Set<EventListener>>();

  const el = {
    style,
    dataset,
    offsetWidth: options?.offsetWidth ?? 200,
    offsetHeight: options?.offsetHeight ?? 120,
    getBoundingClientRect() {
      return (
        options?.rect ?? {
          top: 0,
          bottom: 120,
          left: 0,
          right: 200,
          width: 200,
          height: 120,
        }
      );
    },
    matches: options?.matches,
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

  return el;
}

describe('Popover Wave 171 hardening (DOS/Rate#5678)', () => {
  describe('mergeElementRefs', () => {
    it('isolates throwing callback refs so internal triggerRef/contentRef still receive node and null', () => {
      const internalRef: React.MutableRefObject<HTMLElement | null> = {
        current: null,
      };
      const callbackNodes: Array<HTMLElement | null> = [];
      const throwingRef: React.RefCallback<HTMLElement> = () => {
        throw new Error('boom from consumer ref');
      };
      const goodCallbackRef: React.RefCallback<HTMLElement> = (node) => {
        callbackNodes.push(node);
      };

      const merged = mergeElementRefs<HTMLElement>(
        throwingRef,
        internalRef,
        goodCallbackRef
      );
      const fakeNode = { tagName: 'BUTTON' } as unknown as HTMLElement;

      assert.doesNotThrow(() => merged(fakeNode));
      assert.equal(internalRef.current, fakeNode);
      assert.deepEqual(callbackNodes, [fakeNode]);

      assert.doesNotThrow(() => merged(null));
      assert.equal(internalRef.current, null);
      assert.deepEqual(callbackNodes, [fakeNode, null]);
    });

    it('skips frozen, non-writable, non-extensible, primitive, array, throwing-setter, and revoked-proxy refs safely', () => {
      const frozenRef = Object.freeze({ current: null });
      const readOnlyCurrentRef = Object.defineProperty({}, 'current', {
        value: null,
        writable: false,
        configurable: false,
        enumerable: true,
      });
      const nonExtensibleRef = Object.preventExtensions({});
      const throwingSetterRef = {};
      Object.defineProperty(throwingSetterRef, 'current', {
        set() {
          throw new Error('setter threw');
        },
        configurable: true,
      });
      const revokedRef = makeRevokedProxy({ current: null });
      const validRef: React.MutableRefObject<HTMLDivElement | null> = {
        current: null,
      };

      const merged = mergeElementRefs<HTMLDivElement>(
        undefined,
        null,
        'primitive-ref' as unknown as React.Ref<HTMLDivElement>,
        42 as unknown as React.Ref<HTMLDivElement>,
        true as unknown as React.Ref<HTMLDivElement>,
        [] as unknown as React.Ref<HTMLDivElement>,
        frozenRef as unknown as React.Ref<HTMLDivElement>,
        readOnlyCurrentRef as unknown as React.Ref<HTMLDivElement>,
        nonExtensibleRef as unknown as React.Ref<HTMLDivElement>,
        throwingSetterRef as unknown as React.Ref<HTMLDivElement>,
        revokedRef as unknown as React.Ref<HTMLDivElement>,
        validRef
      );

      const node = { tagName: 'DIV' } as unknown as HTMLDivElement;
      assert.doesNotThrow(() => merged(node));
      assert.equal(frozenRef.current, null);
      assert.equal(validRef.current, node);
    });
  });

  describe('positionPopoverFallback and clearPopoverFallbackPosition', () => {
    it('positions start/end aligned popovers and flips above when space below is tight', () => {
      withMockGlobals(
        {
          window: { innerWidth: 1000, innerHeight: 600 },
          CSS: { supports: () => false },
        },
        () => {
          const trigger = {
            getBoundingClientRect: () => ({
              top: 100,
              bottom: 136,
              left: 200,
              right: 300,
              width: 100,
              height: 36,
            }),
          } as unknown as HTMLElement;
          const content = createMockContentElement({
            rect: {
              top: 0,
              bottom: 120,
              left: 0,
              right: 200,
              width: 200,
              height: 120,
            },
          });

          positionPopoverFallback(
            trigger,
            content as unknown as HTMLElement,
            'start'
          );
          assert.equal(content.dataset.positioned, 'true');
          assert.equal(content.style.left, '200px');
          assert.equal(content.style.top, '142px');

          positionPopoverFallback(
            trigger,
            content as unknown as HTMLElement,
            'end'
          );
          assert.equal(content.style.left, '100px');
          assert.equal(content.style.top, '142px');

          // Near bottom edge -> flip above trigger.
          const bottomTrigger = {
            getBoundingClientRect: () => ({
              top: 520,
              bottom: 560,
              left: 950,
              right: 990,
            }),
          } as unknown as HTMLElement;
          positionPopoverFallback(
            bottomTrigger,
            content as unknown as HTMLElement,
            'start'
          );
          assert.equal(content.style.top, '394px');
          assert.equal(content.style.left, '792px');
        }
      );
    });

    it('falls back to offsetWidth/offsetHeight when contentRect reports 0 dimensions', () => {
      withMockGlobals(
        {
          window: { innerWidth: 800, innerHeight: 600 },
          CSS: { supports: () => false },
        },
        () => {
          const trigger = {
            getBoundingClientRect: () => ({
              top: 50,
              bottom: 86,
              left: 100,
              right: 200,
              width: 100,
              height: 36,
            }),
          } as unknown as HTMLElement;
          const content = createMockContentElement({
            rect: { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 },
            offsetWidth: 180,
            offsetHeight: 90,
          });

          positionPopoverFallback(
            trigger,
            content as unknown as HTMLElement,
            'end'
          );
          assert.equal(content.dataset.positioned, 'true');
          assert.equal(content.style.left, '20px');
          assert.equal(content.style.top, '92px');
        }
      );
    });

    it('skips JS fallback when CSS anchor positioning is supported, and recovers when CSS.supports throws', () => {
      withMockGlobals(
        {
          window: { innerWidth: 800, innerHeight: 600 },
          CSS: { supports: () => true },
        },
        () => {
          const trigger = {
            getBoundingClientRect: () => ({
              top: 50,
              bottom: 86,
              left: 100,
              right: 200,
              width: 100,
              height: 36,
            }),
          } as unknown as HTMLElement;
          const content = createMockContentElement();

          positionPopoverFallback(trigger, content as unknown as HTMLElement);
          assert.equal(content.dataset.positioned, undefined);
          assert.equal(content.style.left, '');
          assert.equal(content.style.top, '');
        }
      );

      withMockGlobals(
        {
          window: { innerWidth: 800, innerHeight: 600 },
          CSS: {
            supports() {
              throw new Error('CSS.supports failed');
            },
          },
        },
        () => {
          const trigger = {
            getBoundingClientRect: () => ({
              top: 50,
              bottom: 86,
              left: 100,
              right: 200,
              width: 100,
              height: 36,
            }),
          } as unknown as HTMLElement;
          const content = createMockContentElement();

          assert.doesNotThrow(() =>
            positionPopoverFallback(trigger, content as unknown as HTMLElement)
          );
          assert.equal(content.dataset.positioned, 'true');
          assert.equal(content.style.left, '100px');
          assert.equal(content.style.top, '92px');
        }
      );
    });

    it('never writes NaNpx or Infinitypx for non-finite, zero, negative, or overflowing dimensions', () => {
      const invalidCases: Array<{
        readonly label: string;
        readonly win: Record<string, unknown>;
        readonly triggerRect: Record<string, unknown>;
        readonly contentRect: Record<string, unknown>;
        readonly offsetWidth?: number;
        readonly offsetHeight?: number;
      }> = [
        {
          label: 'NaN viewportW',
          win: { innerWidth: Number.NaN, innerHeight: 600 },
          triggerRect: {
            top: 40,
            bottom: 80,
            left: 20,
            right: 120,
            width: 100,
            height: 40,
          },
          contentRect: { width: 200, height: 100 },
        },
        {
          label: 'Infinity viewportH',
          win: { innerWidth: 800, innerHeight: Number.POSITIVE_INFINITY },
          triggerRect: {
            top: 40,
            bottom: 80,
            left: 20,
            right: 120,
            width: 100,
            height: 40,
          },
          contentRect: { width: 200, height: 100 },
        },
        {
          label: 'zero viewportW',
          win: { innerWidth: 0, innerHeight: 600 },
          triggerRect: {
            top: 40,
            bottom: 80,
            left: 20,
            right: 120,
            width: 100,
            height: 40,
          },
          contentRect: { width: 200, height: 100 },
        },
        {
          label: 'negative viewportH',
          win: { innerWidth: 800, innerHeight: -10 },
          triggerRect: {
            top: 40,
            bottom: 80,
            left: 20,
            right: 120,
            width: 100,
            height: 40,
          },
          contentRect: { width: 200, height: 100 },
        },
        {
          label: 'NaN triggerRect.bottom',
          win: { innerWidth: 800, innerHeight: 600 },
          triggerRect: {
            top: 40,
            bottom: Number.NaN,
            left: 20,
            right: 120,
            width: 100,
            height: 40,
          },
          contentRect: { width: 200, height: 100 },
        },
        {
          label: 'Infinity triggerRect.left',
          win: { innerWidth: 800, innerHeight: 600 },
          triggerRect: {
            top: 40,
            bottom: 80,
            left: Number.NEGATIVE_INFINITY,
            right: 120,
            width: 100,
            height: 40,
          },
          contentRect: { width: 200, height: 100 },
        },
        {
          label: 'zero-sized detached triggerRect',
          win: { innerWidth: 800, innerHeight: 600 },
          triggerRect: {
            top: 0,
            bottom: 0,
            left: 0,
            right: 0,
            width: 0,
            height: 0,
          },
          contentRect: { width: 200, height: 100 },
        },
        {
          label: 'NaN triggerRect.width',
          win: { innerWidth: 800, innerHeight: 600 },
          triggerRect: {
            top: 40,
            bottom: 80,
            left: 20,
            right: 120,
            width: Number.NaN,
            height: 40,
          },
          contentRect: { width: 200, height: 100 },
        },
        {
          label: 'NaN contentRect.width',
          win: { innerWidth: 800, innerHeight: 600 },
          triggerRect: {
            top: 40,
            bottom: 80,
            left: 20,
            right: 120,
            width: 100,
            height: 40,
          },
          contentRect: { width: Number.NaN, height: 100 },
          offsetWidth: 200,
        },
        {
          label: 'Infinity contentRect.height',
          win: { innerWidth: 800, innerHeight: 600 },
          triggerRect: {
            top: 40,
            bottom: 80,
            left: 20,
            right: 120,
            width: 100,
            height: 40,
          },
          contentRect: { width: 200, height: Number.POSITIVE_INFINITY },
        },
        {
          label: 'zero content dimensions with zero offset fallback',
          win: { innerWidth: 800, innerHeight: 600 },
          triggerRect: {
            top: 40,
            bottom: 80,
            left: 20,
            right: 120,
            width: 100,
            height: 40,
          },
          contentRect: { width: 0, height: 0 },
          offsetWidth: 0,
          offsetHeight: 0,
        },
        {
          label: 'overflowing spaceBelow calculation',
          win: { innerWidth: 800, innerHeight: Number.MAX_VALUE },
          triggerRect: {
            top: -Number.MAX_VALUE,
            bottom: -Number.MAX_VALUE,
            left: 20,
            right: 120,
            width: 100,
            height: 40,
          },
          contentRect: { width: 200, height: 100 },
        },
        {
          label: 'overflowing inferred triggerRect height',
          win: { innerWidth: 800, innerHeight: 600 },
          triggerRect: {
            top: -Number.MAX_VALUE,
            bottom: Number.MAX_VALUE,
            left: 20,
            right: 120,
          },
          contentRect: { width: 200, height: 100 },
        },
      ];

      for (const tc of invalidCases) {
        withMockGlobals(
          {
            window: tc.win,
            CSS: { supports: () => false },
          },
          () => {
            const trigger = {
              getBoundingClientRect: () => tc.triggerRect,
            } as unknown as HTMLElement;
            const content = createMockContentElement({
              rect: tc.contentRect,
              offsetWidth: tc.offsetWidth ?? 200,
              offsetHeight: tc.offsetHeight ?? 100,
            });

            assert.doesNotThrow(
              () =>
                positionPopoverFallback(
                  trigger,
                  content as unknown as HTMLElement
                ),
              `Failed case: ${tc.label}`
            );
            assert.equal(
              content.style.left,
              '',
              `${tc.label}: style.left must stay empty`
            );
            assert.equal(
              content.style.top,
              '',
              `${tc.label}: style.top must stay empty`
            );
            assert.equal(
              content.dataset.positioned,
              undefined,
              `${tc.label}: dataset.positioned must not be set`
            );
          }
        );
      }
    });

    it('catches throwing getBoundingClientRect, style, and dataset mutations and rolls back partial writes', () => {
      withMockGlobals(
        {
          window: { innerWidth: 800, innerHeight: 600 },
          CSS: { supports: () => false },
        },
        () => {
          const validTrigger = {
            getBoundingClientRect: () => ({
              top: 40,
              bottom: 80,
              left: 20,
              right: 120,
              width: 100,
              height: 40,
            }),
          } as unknown as HTMLElement;

          const throwingTrigger = {
            getBoundingClientRect() {
              throw new Error('rect failed');
            },
          } as unknown as HTMLElement;
          const contentOk = createMockContentElement();
          assert.doesNotThrow(() =>
            positionPopoverFallback(
              throwingTrigger,
              contentOk as unknown as HTMLElement
            )
          );
          assert.equal(contentOk.style.left, '');

          // Partial failure: style.left succeeds, dataset.positioned throws -> left/top cleaned up.
          const style = createMockStyle();
          const frozenDataset = Object.freeze({});
          const hostileContent = {
            style,
            dataset: frozenDataset,
            offsetWidth: 200,
            offsetHeight: 120,
            getBoundingClientRect: () => ({ width: 200, height: 120 }),
          } as unknown as HTMLElement;
          assert.doesNotThrow(() =>
            positionPopoverFallback(validTrigger, hostileContent)
          );
          assert.equal(style.left, '');
          assert.equal(style.top, '');
          assert.deepEqual(style.removed, ['left', 'top']);

          // Revoked proxies never throw.
          assert.doesNotThrow(() =>
            positionPopoverFallback(
              makeRevokedProxy({}) as unknown as HTMLElement,
              makeRevokedProxy({}) as unknown as HTMLElement
            )
          );
        }
      );
    });

    it('clearPopoverFallbackPosition isolates dataset and per-property style failures', () => {
      assert.doesNotThrow(() => clearPopoverFallbackPosition(null));
      assert.doesNotThrow(() =>
        clearPopoverFallbackPosition('bad-element' as unknown as HTMLElement)
      );
      assert.doesNotThrow(() =>
        clearPopoverFallbackPosition(
          makeRevokedProxy({}) as unknown as HTMLElement
        )
      );

      // Throwing dataset getter must not prevent style cleanup.
      const style = createMockStyle();
      style.left = '10px';
      style.top = '20px';
      const throwingDatasetEl = {
        get dataset() {
          throw new Error('dataset denied');
        },
        style,
      } as unknown as HTMLElement;
      assert.doesNotThrow(() =>
        clearPopoverFallbackPosition(throwingDatasetEl)
      );
      assert.equal(style.left, '');
      assert.equal(style.top, '');

      // Throwing removeProperty('left') must still clear 'top'.
      let removedTop = false;
      const partialRemoveEl = {
        dataset: { positioned: 'true' },
        style: {
          removeProperty(prop: string) {
            if (prop === 'left') throw new Error('left failed');
            if (prop === 'top') removedTop = true;
            return '';
          },
        },
      } as unknown as HTMLElement;
      assert.doesNotThrow(() => clearPopoverFallbackPosition(partialRemoveEl));
      assert.equal(
        (partialRemoveEl.dataset as Record<string, unknown>).positioned,
        undefined
      );
      assert.equal(removedTop, true);

      // Style object without removeProperty falls back to clearing left/top strings.
      const plainStyleEl = {
        dataset: { positioned: 'true' },
        style: { left: '12px', top: '34px' },
      } as unknown as HTMLElement;
      assert.doesNotThrow(() => clearPopoverFallbackPosition(plainStyleEl));
      assert.equal(plainStyleEl.style.left, '');
      assert.equal(plainStyleEl.style.top, '');
    });
  });

  describe(':popover-open SyntaxError fallback and toggle resolution', () => {
    it('returns false without throwing when matches(":popover-open") throws DOMException SyntaxError', () => {
      const legacyEl = {
        matches() {
          throw new DOMException(
            "':popover-open' is not a valid selector",
            'SyntaxError'
          );
        },
      };

      assert.equal(isPopoverOpenSafe(legacyEl), false);
      assert.equal(resolvePopoverToggleOpen({}, legacyEl), false);
      assert.equal(
        resolvePopoverToggleOpen({ newState: 'open' }, legacyEl),
        true
      );
      assert.equal(
        resolvePopoverToggleOpen({ newState: 'closed' }, legacyEl),
        false
      );
    });

    it('falls back safely when toggle event newState getter throws', () => {
      const openEl = { matches: () => true };
      const hostileEvent = {
        get newState() {
          throw new Error('newState denied');
        },
      };
      assert.equal(resolvePopoverToggleOpen(hostileEvent, openEl), true);
      assert.equal(resolvePopoverToggleOpen(null, null), false);
    });
  });

  describe('focusElementSafely and closePopoverElement', () => {
    it('blocks focus on detached, disabled, aria-disabled, non-callable, and throwing triggers', () => {
      let focused = 0;

      assert.equal(focusElementSafely(null), false);
      assert.equal(
        focusElementSafely({
          isConnected: false,
          focus() {
            focused += 1;
          },
        }),
        false
      );
      assert.equal(
        focusElementSafely({
          isConnected: true,
          disabled: true,
          focus() {
            focused += 1;
          },
        }),
        false
      );
      assert.equal(
        focusElementSafely({
          isConnected: true,
          getAttribute: (name: string) => (name === 'disabled' ? '' : null),
          focus() {
            focused += 1;
          },
        }),
        false
      );
      assert.equal(
        focusElementSafely({
          isConnected: true,
          getAttribute: (name: string) =>
            name === 'aria-disabled' ? 'true' : null,
          focus() {
            focused += 1;
          },
        }),
        false
      );
      assert.equal(
        focusElementSafely({
          isConnected: true,
          focus() {
            throw new Error('focus blocked');
          },
        }),
        false
      );
      assert.equal(focusElementSafely(makeRevokedProxy({})), false);
      assert.equal(focused, 0);

      assert.equal(
        focusElementSafely({
          isConnected: true,
          disabled: false,
          getAttribute: () => null,
          focus() {
            focused += 1;
          },
        }),
        true
      );
      assert.equal(focused, 1);
    });

    it('clears fallback position and sets open=false when native hidePopover is unavailable', () => {
      const content = createMockContentElement();
      content.dataset.positioned = 'true';
      content.style.left = '120px';
      content.style.top = '88px';
      const states: boolean[] = [];
      let focusCount = 0;
      const trigger = {
        isConnected: true,
        focus() {
          focusCount += 1;
        },
      } as unknown as HTMLElement;

      closePopoverElement({
        content: content as unknown as HTMLElement,
        trigger,
        setOpen: (next) => states.push(next),
        restoreFocus: true,
      });

      assert.equal(content.dataset.positioned, undefined);
      assert.equal(content.style.left, '');
      assert.equal(content.style.top, '');
      assert.deepEqual(states, [false]);
      assert.equal(focusCount, 1);
    });

    it('calls native hidePopover when open, and falls back cleanly when hidePopover or matches throws', () => {
      // Case 1: native hidePopover succeeds while open.
      let hideCalls = 0;
      const nativeOpenContent = createMockContentElement({
        matches: () => true,
        hidePopover: () => {
          hideCalls += 1;
        },
      });
      nativeOpenContent.dataset.positioned = 'true';
      const nativeStates: boolean[] = [];
      closePopoverElement({
        content: nativeOpenContent as unknown as HTMLElement,
        trigger: null,
        setOpen: (next) => nativeStates.push(next),
      });
      assert.equal(hideCalls, 1);
      assert.deepEqual(nativeStates, []);

      // Case 2: native hidePopover throws -> clears fallback position and updates open=false.
      const throwingHideContent = createMockContentElement({
        matches: () => true,
        hidePopover: () => {
          throw new Error('InvalidStateError');
        },
      });
      throwingHideContent.dataset.positioned = 'true';
      throwingHideContent.style.left = '50px';
      const fallbackStates: boolean[] = [];
      closePopoverElement({
        content: throwingHideContent as unknown as HTMLElement,
        trigger: {
          isConnected: false,
          focus() {
            throw new Error('should not focus detached element');
          },
        } as unknown as HTMLElement,
        setOpen: (next) => fallbackStates.push(next),
        restoreFocus: true,
      });
      assert.equal(throwingHideContent.dataset.positioned, undefined);
      assert.equal(throwingHideContent.style.left, '');
      assert.deepEqual(fallbackStates, [false]);

      // Case 3: matches(':popover-open') returns false while hidePopover exists.
      let closedHideCalls = 0;
      const alreadyClosedContent = createMockContentElement({
        matches: () => false,
        hidePopover: () => {
          closedHideCalls += 1;
        },
      });
      alreadyClosedContent.dataset.positioned = 'true';
      alreadyClosedContent.style.left = '44px';
      const closedStates: boolean[] = [];
      closePopoverElement({
        content: alreadyClosedContent as unknown as HTMLElement,
        trigger: null,
        setOpen: (next) => closedStates.push(next),
      });
      assert.equal(closedHideCalls, 0);
      assert.equal(alreadyClosedContent.dataset.positioned, undefined);
      assert.equal(alreadyClosedContent.style.left, '');
      assert.deepEqual(closedStates, [false]);

      // Case 4: matches(':popover-open') throws SyntaxError while hidePopover exists.
      let syntaxHideCalls = 0;
      const syntaxContent = createMockContentElement({
        matches: () => {
          throw new DOMException('invalid selector', 'SyntaxError');
        },
        hidePopover: () => {
          syntaxHideCalls += 1;
        },
      });
      syntaxContent.dataset.positioned = 'true';
      const syntaxStates: boolean[] = [];
      closePopoverElement({
        content: syntaxContent as unknown as HTMLElement,
        trigger: null,
        setOpen: (next) => syntaxStates.push(next),
      });
      assert.equal(syntaxHideCalls, 1);
      assert.equal(syntaxContent.dataset.positioned, undefined);
      assert.deepEqual(syntaxStates, [false]);
    });
  });

  describe('bindPopoverContentToggle (PopoverContent useEffect)', () => {
    it('handles toggle open/close, :popover-open SyntaxError, focus guard, and unmount fallback cleanup', () => {
      withMockGlobals(
        {
          window: { innerWidth: 1000, innerHeight: 700 },
          CSS: { supports: () => false },
        },
        () => {
          const innerButton = { tagName: 'BUTTON' } as unknown as Element;
          const bodyEl = { tagName: 'BODY' } as unknown as HTMLElement;
          const outsideEl = { tagName: 'INPUT' } as unknown as Element;

          let currentActive: Element | null = innerButton;
          const mockDoc = {
            get activeElement() {
              return currentActive;
            },
            body: bodyEl,
          };

          let triggerFocusCalls = 0;
          const trigger = {
            isConnected: true,
            getBoundingClientRect: () => ({
              top: 60,
              bottom: 96,
              left: 40,
              right: 160,
              width: 120,
              height: 36,
            }),
            focus() {
              triggerFocusCalls += 1;
            },
          } as unknown as HTMLElement;

          const content = createMockContentElement({
            matches: () => {
              throw new DOMException('unsupported pseudo', 'SyntaxError');
            },
            contains: (node) => node === (innerButton as unknown as Node),
          });

          const openStates: boolean[] = [];
          const cleanup = bindPopoverContentToggle({
            content: content as unknown as HTMLElement,
            triggerRef: { current: trigger },
            align: 'start',
            setOpen: (next) => openStates.push(next),
            doc: mockDoc,
          });

          assert.equal(content.listenerCount('toggle'), 1);

          // Open toggle positions fallback.
          content.dispatchToggle({ newState: 'open' });
          assert.deepEqual(openStates, [true]);
          assert.equal(content.dataset.positioned, 'true');
          assert.equal(content.style.left, '40px');
          assert.equal(content.style.top, '102px');

          // Close toggle with undefined newState + throwing :popover-open clears fallback and restores focus.
          content.dispatchToggle({});
          assert.deepEqual(openStates, [true, false]);
          assert.equal(content.dataset.positioned, undefined);
          assert.equal(content.style.left, '');
          assert.equal(triggerFocusCalls, 1);

          // Close toggle while focus is on an unrelated outside element does NOT steal focus.
          currentActive = outsideEl;
          content.dispatchToggle({ newState: 'open' });
          content.dispatchToggle({ newState: 'closed' });
          assert.equal(triggerFocusCalls, 1);

          // Re-open so fallback position is applied, then unmount cleanup must clear fallback position.
          content.dispatchToggle({ newState: 'open' });
          assert.equal(content.dataset.positioned, 'true');
          assert.equal(content.style.left, '40px');

          cleanup();
          assert.equal(content.listenerCount('toggle'), 0);
          assert.equal(content.dataset.positioned, undefined);
          assert.equal(content.style.left, '');
          assert.equal(content.style.top, '');
        }
      );
    });

    it('preserves and updates fallback positioning when re-binding on align change while open', () => {
      withMockGlobals(
        {
          window: { innerWidth: 1000, innerHeight: 700 },
          CSS: { supports: () => false },
        },
        () => {
          const trigger = {
            isConnected: true,
            getBoundingClientRect: () => ({
              top: 60,
              bottom: 96,
              left: 300,
              right: 420,
              width: 120,
              height: 36,
            }),
          } as unknown as HTMLElement;

          let isOpen = true;
          const content = createMockContentElement({
            rect: { width: 200, height: 120 },
            matches: () => isOpen,
          });

          const cleanupStart = bindPopoverContentToggle({
            content: content as unknown as HTMLElement,
            triggerRef: { current: trigger },
            align: 'start',
            setOpen: () => {},
          });
          assert.equal(content.dataset.positioned, 'true');
          assert.equal(content.style.left, '300px');
          assert.equal(content.style.top, '102px');

          // Simulate React effect re-run when align changes from 'start' to 'end' while open.
          cleanupStart();
          assert.equal(content.dataset.positioned, undefined);

          const cleanupEnd = bindPopoverContentToggle({
            content: content as unknown as HTMLElement,
            triggerRef: { current: trigger },
            align: 'end',
            setOpen: () => {},
          });
          assert.equal(content.dataset.positioned, 'true');
          assert.equal(content.style.left, '220px');
          assert.equal(content.style.top, '102px');

          // Final unmount still clears fallback positioning.
          isOpen = false;
          cleanupEnd();
          assert.equal(content.dataset.positioned, undefined);
          assert.equal(content.style.left, '');
          assert.equal(content.style.top, '');
        }
      );
    });

    it('isolates throwing document.activeElement, document.body, content.contains, and add/removeEventListener', () => {
      const innerEl = { tagName: 'BUTTON' } as unknown as Element;

      // Throwing document.activeElement returns false safely.
      assert.equal(
        shouldRestorePopoverTriggerFocus(
          { contains: () => true },
          {
            get activeElement(): Element | null {
              throw new Error('activeElement denied');
            },
            body: {} as HTMLElement,
          }
        ),
        false
      );

      // Throwing document.body still falls through to content.contains(active).
      assert.equal(
        shouldRestorePopoverTriggerFocus(
          {
            contains: (node: Node | null) =>
              node === (innerEl as unknown as Node),
          },
          {
            activeElement: innerEl,
            get body(): HTMLElement {
              throw new Error('body denied');
            },
          }
        ),
        true
      );

      // Throwing content.contains returns false safely.
      assert.equal(
        shouldRestorePopoverTriggerFocus(
          {
            contains() {
              throw new Error('contains denied');
            },
          },
          {
            activeElement: innerEl,
            body: {} as HTMLElement,
          }
        ),
        false
      );

      // Throwing addEventListener still returns cleanup that clears fallback position.
      const styleA = createMockStyle();
      styleA.left = '24px';
      styleA.top = '48px';
      const throwingAddEl = {
        style: styleA,
        dataset: { positioned: 'true' },
        addEventListener() {
          throw new Error('addEventListener failed');
        },
        removeEventListener() {
          throw new Error('should not be called when attach failed');
        },
      } as unknown as HTMLElement;

      const cleanupA = bindPopoverContentToggle({
        content: throwingAddEl,
        triggerRef: { current: null },
        align: 'start',
        setOpen: () => {},
      });
      assert.doesNotThrow(() => cleanupA());
      assert.equal(
        (throwingAddEl.dataset as Record<string, unknown>).positioned,
        undefined
      );
      assert.equal(styleA.left, '');
      assert.equal(styleA.top, '');

      // Throwing removeEventListener still runs clearPopoverFallbackPosition on unmount.
      const styleB = createMockStyle();
      styleB.left = '16px';
      styleB.top = '32px';
      const throwingRemoveEl = {
        style: styleB,
        dataset: { positioned: 'true' },
        addEventListener() {
          // attach succeeds
        },
        removeEventListener() {
          throw new Error('removeEventListener failed');
        },
      } as unknown as HTMLElement;

      const cleanupB = bindPopoverContentToggle({
        content: throwingRemoveEl,
        triggerRef: { current: null },
        align: 'start',
        setOpen: () => {},
      });
      assert.doesNotThrow(() => cleanupB());
      assert.equal(
        (throwingRemoveEl.dataset as Record<string, unknown>).positioned,
        undefined
      );
      assert.equal(styleB.left, '');
      assert.equal(styleB.top, '');
    });
  });

  describe('SSR contract and source hygiene invariants', () => {
    it('preserves SSR markup contract for Popover, PopoverTrigger, and PopoverContent', () => {
      const html = renderToStaticMarkup(
        React.createElement(
          Popover,
          null,
          React.createElement(PopoverTrigger, null, 'Filter'),
          React.createElement(
            PopoverContent,
            { align: 'end' },
            React.createElement('span', null, 'Options')
          )
        )
      );

      assert.match(html, /data-slot="popover"/);
      assert.match(html, /data-slot="popover-trigger"/);
      assert.match(html, /data-slot="popover-content"/);
      assert.match(html, /popover="auto"/);
      assert.match(html, /data-align="end"/);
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
