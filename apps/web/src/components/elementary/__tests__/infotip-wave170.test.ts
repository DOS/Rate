import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import InfoTip, {
  HOVER_CLOSE_DELAY_MS,
  MAX_INFOTIP_TEXT_LENGTH,
  attachInfoTipOpenListeners,
  attachInfoTipPopoverListeners,
  clearInfoTipCloseTimer,
  computeInfoTipFallbackPosition,
  handleInfoTipTriggerClick,
  hasUnrelatedOpenPopover,
  hideInfoTipPopover,
  isOutsideInfoTipPointerTarget,
  isPopoverOpenSafe,
  readToggleEventNewState,
  resolveInfoTipToggleOpen,
  sanitizeInfoTipText,
  scheduleInfoTipHoverClose,
  shouldDismissInfoTipOnKeyDown,
  showInfoTipPopover,
  supportsNativePopover,
  type InfoTipEventTargetLike,
  type InfoTipRectLike,
} from '../InfoTip';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPONENT_PATH = join(HERE, '..', 'InfoTip.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeTimerHarness() {
  const scheduled = new Map<number, { fn: () => void; ms: number }>();
  const cleared: number[] = [];
  let nextId = 1;

  const setTimeoutFn = (fn: () => void, ms: number) => {
    const id = nextId++;
    scheduled.set(id, { fn, ms });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  const clearTimeoutFn = (timer: ReturnType<typeof setTimeout>) => {
    const id = timer as unknown as number;
    cleared.push(id);
    scheduled.delete(id);
  };

  const fire = (id: number) => {
    const entry = scheduled.get(id);
    assert.ok(entry, `Expected timer ${id} to be scheduled`);
    scheduled.delete(id);
    entry.fn();
  };

  return { scheduled, cleared, setTimeoutFn, clearTimeoutFn, fire };
}

describe('InfoTip Wave 170 hardening (DOS/Rate#5664)', () => {
  describe('fallback-mode stuck-open toggle regression', () => {
    it('recovers cleanly when showPopover() throws so hideTip and onClick toggle closed instead of sticking open', () => {
      let showCalls = 0;
      let hideCalls = 0;
      let syncCalls = 0;
      let clearTimerCalls = 0;
      let open = false;
      let fallbackPopover = false;
      const fallbackPopoverRef = { current: false };
      const dismissedRef = { current: false };
      const pinnedRef = { current: false };
      const hoverOpenedRef = { current: true };

      const hostileBubble = {
        showPopover() {
          showCalls += 1;
          throw new Error('InvalidStateError: popover not connected');
        },
        hidePopover() {
          hideCalls += 1;
        },
        matches() {
          return false;
        },
      } as unknown as HTMLElement;

      const showTip = () => {
        showInfoTipPopover({
          bubble: hostileBubble,
          fallbackPopover,
          fallbackPopoverRef,
          syncFallbackPosition: () => {
            syncCalls += 1;
          },
          setFallbackPopover: (next) => {
            fallbackPopover = next;
          },
          setOpen: (next) => {
            open = next;
          },
        });
      };

      const hideTip = () => {
        hideInfoTipPopover({
          bubble: hostileBubble,
          fallbackPopover,
          fallbackPopoverRef,
          pinnedRef,
          hoverOpenedRef,
          clearCloseTimer: () => {
            clearTimerCalls += 1;
          },
          setOpen: (next) => {
            open = next;
          },
        });
      };

      // Step 1: Opening triggers showPopover() failure -> enters fallback mode and opens.
      showTip();
      assert.equal(showCalls, 1);
      assert.equal(syncCalls, 1);
      assert.equal(fallbackPopover, true);
      assert.equal(fallbackPopoverRef.current, true);
      assert.equal(open, true);

      // Step 2: First click on a hover-opened fallback tooltip pins it (matching native mode)
      // while preventing the native popoverTarget toggle.
      let preventDefaultCount = 0;
      handleInfoTipTriggerClick(
        {
          preventDefault() {
            preventDefaultCount += 1;
          },
        },
        {
          bubble: hostileBubble,
          open,
          fallbackPopover,
          fallbackPopoverRef,
          dismissedRef,
          pinnedRef,
          hoverOpenedRef,
          showTip,
          hideTip,
        }
      );
      assert.equal(preventDefaultCount, 1);
      assert.equal(open, true);
      assert.equal(pinnedRef.current, true);
      assert.equal(hoverOpenedRef.current, false);
      assert.equal(hideCalls, 0);

      // Step 3: Clicking trigger while pinned in fallback mode must cleanly close the tooltip
      // (setOpen(false)), rather than sticking open.
      handleInfoTipTriggerClick(
        {
          preventDefault() {
            preventDefaultCount += 1;
          },
        },
        {
          bubble: hostileBubble,
          open,
          fallbackPopover,
          fallbackPopoverRef,
          dismissedRef,
          pinnedRef,
          hoverOpenedRef,
          showTip,
          hideTip,
        }
      );
      assert.equal(preventDefaultCount, 2);
      assert.equal(open, false);
      assert.equal(hideCalls, 0);
      assert.equal(clearTimerCalls, 1);
      assert.equal(pinnedRef.current, false);
      assert.equal(hoverOpenedRef.current, false);

      // Step 4: Clicking again re-opens in fallback mode without re-calling throwing showPopover().
      handleInfoTipTriggerClick(
        {
          preventDefault() {
            preventDefaultCount += 1;
          },
        },
        {
          bubble: hostileBubble,
          open,
          fallbackPopover,
          fallbackPopoverRef,
          dismissedRef,
          pinnedRef,
          hoverOpenedRef,
          showTip,
          hideTip,
        }
      );
      assert.equal(preventDefaultCount, 3);
      assert.equal(open, true);
      assert.equal(pinnedRef.current, true);
      assert.equal(showCalls, 1);

      // Step 5: Direct hideTip() (e.g., outside pointerdown / blur / hover timer) closes cleanly.
      hideTip();
      assert.equal(open, false);
      assert.equal(pinnedRef.current, false);
      assert.equal(hideCalls, 0);
    });

    it('closes even on same-tick hideTip before React state re-renders fallbackPopover', () => {
      let open = false;
      const fallbackPopoverRef = { current: false };
      const pinnedRef = { current: false };
      const hoverOpenedRef = { current: false };
      const throwingBubble = {
        showPopover() {
          throw new Error('blocked');
        },
        hidePopover() {},
        matches() {
          return false;
        },
      } as unknown as HTMLElement;

      showInfoTipPopover({
        bubble: throwingBubble,
        fallbackPopover: false,
        fallbackPopoverRef,
        syncFallbackPosition: () => {},
        setFallbackPopover: () => {},
        setOpen: (next) => {
          open = next;
        },
      });
      assert.equal(open, true);
      assert.equal(fallbackPopoverRef.current, true);

      // Stale React closure still passes fallbackPopover: false, but ref catches it.
      hideInfoTipPopover({
        bubble: throwingBubble,
        fallbackPopover: false,
        fallbackPopoverRef,
        pinnedRef,
        hoverOpenedRef,
        clearCloseTimer: () => {},
        setOpen: (next) => {
          open = next;
        },
      });
      assert.equal(open, false);
    });

    it('preserves native hover-to-pin click behavior and syncs open state when native hide succeeds or fails', () => {
      let nativeOpen = true;
      let hideCalls = 0;
      let open = true;
      let preventDefaultCount = 0;
      const dismissedRef = { current: true };
      const pinnedRef = { current: false };
      const hoverOpenedRef = { current: true };

      const nativeBubble = {
        showPopover() {
          nativeOpen = true;
        },
        hidePopover() {
          hideCalls += 1;
          nativeOpen = false;
        },
        matches(selector: string) {
          return selector === ':popover-open' && nativeOpen;
        },
      } as unknown as HTMLElement;

      handleInfoTipTriggerClick(
        {
          preventDefault() {
            preventDefaultCount += 1;
          },
        },
        {
          bubble: nativeBubble,
          open,
          fallbackPopover: false,
          dismissedRef,
          pinnedRef,
          hoverOpenedRef,
          showTip: () => {},
          hideTip: () => {},
        }
      );
      assert.equal(dismissedRef.current, false);
      assert.equal(preventDefaultCount, 1);
      assert.equal(pinnedRef.current, true);
      assert.equal(hoverOpenedRef.current, false);

      hideInfoTipPopover({
        bubble: nativeBubble,
        fallbackPopover: false,
        pinnedRef,
        hoverOpenedRef,
        clearCloseTimer: () => {},
        setOpen: (next) => {
          open = next;
        },
      });
      assert.equal(hideCalls, 1);
      assert.equal(nativeOpen, false);
      assert.equal(open, false);

      // If open drifted true while native popover is already closed, hideTip still resets open.
      open = true;
      hideInfoTipPopover({
        bubble: nativeBubble,
        fallbackPopover: false,
        pinnedRef,
        hoverOpenedRef,
        clearCloseTimer: () => {},
        setOpen: (next) => {
          open = next;
        },
      });
      assert.equal(open, false);
      assert.equal(hideCalls, 1);
    });
  });

  describe('computeInfoTipFallbackPosition hostile input hardening', () => {
    it('handles nullish, non-object, throwing getter, and revoked proxy inputs without throwing or returning NaN/Infinity/-0', () => {
      const revokedRect = makeRevokedProxy({
        top: 10,
        bottom: 34,
        left: 10,
        right: 34,
        width: 24,
        height: 24,
      });
      const throwingRect = {
        get top(): number {
          throw new Error('top threw');
        },
        get bottom(): number {
          throw new Error('bottom threw');
        },
        get left(): number {
          throw new Error('left threw');
        },
        get right(): number {
          throw new Error('right threw');
        },
        get width(): number {
          throw new Error('width threw');
        },
        get height(): number {
          throw new Error('height threw');
        },
      } as unknown as InfoTipRectLike;

      const hostileCases: ReadonlyArray<[unknown, unknown, unknown, unknown]> =
        [
          [null, null, null, null],
          [undefined, undefined, undefined, undefined],
          [42, 'wide', true, 'bad-opts'],
          [
            revokedRect,
            makeRevokedProxy({ width: 200, height: 60 }),
            makeRevokedProxy({ width: 390, height: 844 }),
            makeRevokedProxy({ gapPx: 6, marginPx: 12 }),
          ],
          [
            throwingRect,
            {
              get width() {
                throw new Error('w');
              },
              get height() {
                throw new Error('h');
              },
            },
            {
              get width() {
                throw new Error('vw');
              },
              get height() {
                throw new Error('vh');
              },
            },
            {
              get gapPx() {
                throw new Error('g');
              },
              get marginPx() {
                throw new Error('m');
              },
            },
          ],
          [
            {
              top: Number.NaN,
              bottom: Number.POSITIVE_INFINITY,
              left: Number.NEGATIVE_INFINITY,
              right: Number.NaN,
              width: Number.NaN,
              height: -50,
            },
            { width: Number.POSITIVE_INFINITY, height: Number.NaN },
            { width: Number.NaN, height: Number.NEGATIVE_INFINITY },
            { gapPx: Number.NaN, marginPx: Number.POSITIVE_INFINITY },
          ],
          [
            {
              top: Number.MAX_VALUE,
              bottom: Number.MAX_VALUE,
              left: Number.MAX_VALUE,
              right: Number.MAX_VALUE,
              width: Number.MAX_VALUE,
              height: Number.MAX_VALUE,
            },
            { width: 280, height: 80 },
            { width: 390, height: 844 },
            { gapPx: Number.MAX_VALUE, marginPx: Number.MAX_VALUE },
          ],
        ];

      for (const [rect, bubble, viewport, options] of hostileCases) {
        const result = computeInfoTipFallbackPosition(
          rect as InfoTipRectLike,
          bubble as { width: number; height: number },
          viewport as { width: number; height: number },
          options as { gapPx?: number; marginPx?: number }
        );
        assert.equal(Number.isFinite(result.top), true);
        assert.equal(Number.isFinite(result.left), true);
        assert.equal(Object.is(result.top, -0), false);
        assert.equal(Object.is(result.left, -0), false);
        assert.ok(result.placement === 'top' || result.placement === 'bottom');
      }
    });

    it('normalizes -0 inputs and negative options without emitting -0 coordinates', () => {
      const result = computeInfoTipFallbackPosition(
        { top: -0, bottom: -0, left: -0, right: -0, width: -0, height: -0 },
        { width: -0, height: -0 },
        { width: 390, height: 844 },
        { gapPx: -0, marginPx: -0 }
      );
      assert.equal(result.top, 0);
      assert.equal(result.left, 0);
      assert.equal(Object.is(result.top, -0), false);
      assert.equal(Object.is(result.left, -0), false);
      assert.equal(result.placement, 'bottom');

      const negativeOpts = computeInfoTipFallbackPosition(
        { top: -0.4, bottom: -0.4, left: -0.4, right: 0, width: 0, height: 0 },
        { width: 0, height: 0 },
        { width: 390, height: 844 },
        { gapPx: -10, marginPx: -12 }
      );
      assert.equal(negativeOpts.top, 0);
      assert.equal(negativeOpts.left, 0);
      assert.equal(Object.is(negativeOpts.top, -0), false);
      assert.equal(Object.is(negativeOpts.left, -0), false);
    });
  });

  describe('popover capability, toggle event, and unrelated popover guards', () => {
    it('guards supportsNativePopover and isPopoverOpenSafe against non-objects, throwing getters, and revoked proxies', () => {
      assert.equal(supportsNativePopover(null), false);
      assert.equal(supportsNativePopover(undefined), false);
      assert.equal(supportsNativePopover('div'), false);
      assert.equal(
        supportsNativePopover(
          makeRevokedProxy({ showPopover() {}, hidePopover() {} })
        ),
        false
      );
      assert.equal(
        supportsNativePopover({
          get showPopover() {
            throw new Error('blocked');
          },
          hidePopover() {},
        }),
        false
      );
      assert.equal(
        supportsNativePopover({ showPopover() {}, hidePopover() {} }),
        true
      );

      assert.equal(isPopoverOpenSafe(null), false);
      assert.equal(
        isPopoverOpenSafe(makeRevokedProxy({ matches: () => true })),
        false
      );
      assert.equal(
        isPopoverOpenSafe({
          matches() {
            throw new SyntaxError('Unsupported pseudo-class :popover-open');
          },
        }),
        false
      );
      assert.equal(
        isPopoverOpenSafe({ matches: (s: string) => s === ':popover-open' }),
        true
      );
    });

    it('guards onToggle state resolution across explicit newState, throwing getters, and throwing matches()', () => {
      const throwingBubble = {
        matches() {
          throw new SyntaxError(':popover-open unsupported');
        },
      };
      const openBubble = {
        matches: (s: string) => s === ':popover-open',
      };

      assert.equal(readToggleEventNewState({ newState: 'open' }), 'open');
      assert.equal(readToggleEventNewState({ newState: 'closed' }), 'closed');
      assert.equal(readToggleEventNewState({ newState: 'other' }), null);
      assert.equal(
        readToggleEventNewState({
          get newState() {
            throw new Error('getter failed');
          },
        }),
        null
      );
      assert.equal(
        readToggleEventNewState(makeRevokedProxy({ newState: 'open' })),
        null
      );

      assert.equal(
        resolveInfoTipToggleOpen({ newState: 'open' }, throwingBubble),
        true
      );
      assert.equal(
        resolveInfoTipToggleOpen({ newState: 'closed' }, openBubble),
        false
      );
      assert.equal(resolveInfoTipToggleOpen({}, openBubble), true);
      assert.equal(
        resolveInfoTipToggleOpen(
          {
            get newState() {
              throw new Error('getter failed');
            },
          },
          throwingBubble
        ),
        false
      );
    });

    it('guards hasUnrelatedOpenPopover against revoked roots and hostile node lists', () => {
      assert.equal(
        hasUnrelatedOpenPopover(
          null,
          makeRevokedProxy({ querySelectorAll: () => [] }) as unknown as Pick<
            Document,
            'querySelectorAll'
          >
        ),
        false
      );
      assert.equal(
        hasUnrelatedOpenPopover(null, {
          querySelectorAll: () =>
            ({
              length: Number.POSITIVE_INFINITY,
            }) as unknown as NodeListOf<Element>,
        }),
        false
      );
    });
  });

  describe('DOM listener registration and cleanup isolation', () => {
    it('isolates bubble beforetoggle/toggle registration and cleanup failures to prevent leaks', () => {
      const removed: string[] = [];
      let failBeforeToggleRemove = true;
      const bubble: InfoTipEventTargetLike = {
        addEventListener() {},
        removeEventListener(type) {
          if (type === 'beforetoggle' && failBeforeToggleRemove) {
            throw new Error('beforetoggle remove failed');
          }
          removed.push(type);
        },
      };

      const { toggleAttached, cleanup } = attachInfoTipPopoverListeners(
        bubble,
        () => {},
        () => {}
      );
      assert.equal(toggleAttached, true);
      assert.doesNotThrow(() => cleanup());
      assert.deepEqual(removed, ['toggle']);

      // Double cleanup is idempotent.
      failBeforeToggleRemove = false;
      assert.doesNotThrow(() => cleanup());
      assert.deepEqual(removed, ['toggle']);

      // When toggle registration throws, beforetoggle is still cleaned up cleanly.
      const partialRemoved: string[] = [];
      const partialBubble: InfoTipEventTargetLike = {
        addEventListener(type) {
          if (type === 'toggle') {
            throw new Error('toggle add failed');
          }
        },
        removeEventListener(type) {
          partialRemoved.push(type);
        },
      };
      const partial = attachInfoTipPopoverListeners(
        partialBubble,
        () => {},
        () => {}
      );
      assert.equal(partial.toggleAttached, false);
      partial.cleanup();
      assert.deepEqual(partialRemoved, ['beforetoggle']);

      // Revoked proxy target does not throw.
      const revokedTarget = makeRevokedProxy({
        addEventListener() {},
        removeEventListener() {},
      });
      const revokedRes = attachInfoTipPopoverListeners(
        revokedTarget,
        () => {},
        () => {}
      );
      assert.equal(revokedRes.toggleAttached, false);
      assert.doesNotThrow(() => revokedRes.cleanup());
    });

    it('isolates document/window listener registration and cleanup failures across keydown, pointerdown, resize, and scroll', () => {
      const added: string[] = [];
      const removed: string[] = [];

      const doc: InfoTipEventTargetLike = {
        addEventListener(type) {
          added.push(`doc:${type}`);
        },
        removeEventListener(type) {
          if (type === 'keydown') {
            throw new Error('keydown remove failed');
          }
          removed.push(`doc:${type}`);
        },
      };

      const win: InfoTipEventTargetLike = {
        addEventListener(type) {
          if (type === 'resize') {
            throw new Error('resize add failed');
          }
          added.push(`win:${type}`);
        },
        removeEventListener(type) {
          removed.push(`win:${type}`);
        },
      };

      const cleanup = attachInfoTipOpenListeners(doc, win, {
        onKeyDown: () => {},
        onPointerDown: () => {},
        onViewportChange: () => {},
      });
      assert.deepEqual(added, ['doc:keydown', 'doc:pointerdown', 'win:scroll']);

      assert.doesNotThrow(() => cleanup());
      assert.deepEqual(removed, ['doc:pointerdown', 'win:scroll']);

      // Idempotent second cleanup call does not remove again.
      assert.doesNotThrow(() => cleanup());
      assert.deepEqual(removed, ['doc:pointerdown', 'win:scroll']);

      // Revoked proxy doc/win does not throw.
      const revokedCleanup = attachInfoTipOpenListeners(
        makeRevokedProxy({ addEventListener() {}, removeEventListener() {} }),
        makeRevokedProxy({ addEventListener() {}, removeEventListener() {} }),
        {
          onKeyDown: () => {},
          onPointerDown: () => {},
          onViewportChange: () => {},
        }
      );
      assert.doesNotThrow(() => revokedCleanup());
    });
  });

  describe('keyboard and pointer event guards', () => {
    it('dismisses only on unmodified, non-composing, non-defaultPrevented Escape', () => {
      assert.equal(shouldDismissInfoTipOnKeyDown({ key: 'Escape' }), true);
      assert.equal(
        shouldDismissInfoTipOnKeyDown({
          key: 'Escape',
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          isComposing: false,
          defaultPrevented: false,
        }),
        true
      );

      for (const ignored of [
        { key: 'Enter' },
        { key: 'Escape', defaultPrevented: true },
        { key: 'Escape', altKey: true },
        { key: 'Escape', ctrlKey: true },
        { key: 'Escape', metaKey: true },
        { key: 'Escape', isComposing: true },
        null,
        undefined,
        'Escape',
        makeRevokedProxy({ key: 'Escape' }),
        {
          get key() {
            throw new Error('key getter failed');
          },
        },
      ]) {
        assert.equal(shouldDismissInfoTipOnKeyDown(ignored), false);
      }
    });

    it('guards pointerdown contains(target) against non-Node targets and throwing containers', () => {
      const insideRoot = { id: 'btn' } as unknown as Node;
      const insideBubble = { id: 'bubble-text' } as unknown as Node;
      const outsideNode = { id: 'outside' } as unknown as Node;
      const nonNodeTarget = { synthetic: true };

      const rootEl = {
        contains(target: Node | null) {
          if (target === (nonNodeTarget as unknown as Node)) {
            throw new TypeError("parameter 1 is not of type 'Node'");
          }
          return target === insideRoot;
        },
      };
      const bubbleEl = {
        contains(target: Node | null) {
          if (target === (nonNodeTarget as unknown as Node)) {
            throw new TypeError("parameter 1 is not of type 'Node'");
          }
          return target === insideBubble;
        },
      };

      assert.equal(
        isOutsideInfoTipPointerTarget({ target: insideRoot }, rootEl, bubbleEl),
        false
      );
      assert.equal(
        isOutsideInfoTipPointerTarget(
          { target: insideBubble },
          rootEl,
          bubbleEl
        ),
        false
      );
      assert.equal(
        isOutsideInfoTipPointerTarget({ target: rootEl }, rootEl, bubbleEl),
        false
      );
      assert.equal(
        isOutsideInfoTipPointerTarget({ target: bubbleEl }, rootEl, bubbleEl),
        false
      );
      assert.equal(
        isOutsideInfoTipPointerTarget(
          { target: outsideNode },
          rootEl,
          bubbleEl
        ),
        true
      );
      // Non-Node target where contains() throws TypeError does not throw.
      assert.equal(
        isOutsideInfoTipPointerTarget(
          { target: nonNodeTarget },
          rootEl,
          bubbleEl
        ),
        true
      );

      // Nullish, missing target, throwing target getter, or revoked event fail safely.
      assert.equal(
        isOutsideInfoTipPointerTarget(null, rootEl, bubbleEl),
        false
      );
      assert.equal(
        isOutsideInfoTipPointerTarget({ target: null }, rootEl, bubbleEl),
        false
      );
      assert.equal(
        isOutsideInfoTipPointerTarget(
          {
            get target() {
              throw new Error('target getter threw');
            },
          },
          rootEl,
          bubbleEl
        ),
        false
      );
      assert.equal(
        isOutsideInfoTipPointerTarget(
          makeRevokedProxy({ target: outsideNode }),
          rootEl,
          bubbleEl
        ),
        false
      );
    });
  });

  describe('unmount timer guards and setTimeout/clearTimeout safety', () => {
    it('blocks hover-close callback after unmount even if clearTimeout threw', () => {
      const harness = makeTimerHarness();
      const closeTimerRef: { current: ReturnType<typeof setTimeout> | null } = {
        current: null,
      };
      const mountedRef = { current: true };
      const pinnedRef = { current: false };
      const hoverInsideTriggerRef = { current: false };
      const hoverInsideBubbleRef = { current: false };
      let closeCount = 0;

      scheduleInfoTipHoverClose({
        closeTimerRef,
        mountedRef,
        pinnedRef,
        hoverInsideTriggerRef,
        hoverInsideBubbleRef,
        onClose: () => {
          closeCount += 1;
        },
        setTimeoutFn: harness.setTimeoutFn,
        clearTimeoutFn: harness.clearTimeoutFn,
      });
      assert.equal(harness.scheduled.size, 1);
      assert.equal(harness.scheduled.get(1)?.ms, HOVER_CLOSE_DELAY_MS);

      // Simulate unmount where clearTimeout throws so timer callback still runs later.
      mountedRef.current = false;
      assert.doesNotThrow(() =>
        clearInfoTipCloseTimer(closeTimerRef, () => {
          throw new Error('clearTimeout blocked');
        })
      );
      assert.equal(closeTimerRef.current, null);

      harness.fire(1);
      assert.equal(
        closeCount,
        0,
        'Hover-close timer callback must not call onClose after unmount'
      );
    });

    it('handles throwing setTimeout, respects pinned/hover refs, and clears previous timers', () => {
      const harness = makeTimerHarness();
      const closeTimerRef: { current: ReturnType<typeof setTimeout> | null } = {
        current: null,
      };
      const mountedRef = { current: true };
      const pinnedRef = { current: false };
      const hoverInsideTriggerRef = { current: false };
      const hoverInsideBubbleRef = { current: false };
      let closeCount = 0;

      // Throwing setTimeout leaves closeTimerRef null without throwing.
      assert.doesNotThrow(() =>
        scheduleInfoTipHoverClose({
          closeTimerRef,
          mountedRef,
          pinnedRef,
          hoverInsideTriggerRef,
          hoverInsideBubbleRef,
          onClose: () => {
            closeCount += 1;
          },
          setTimeoutFn: () => {
            throw new Error('setTimeout blocked');
          },
          clearTimeoutFn: harness.clearTimeoutFn,
        })
      );
      assert.equal(closeTimerRef.current, null);

      // Scheduling twice cancels the first timer.
      scheduleInfoTipHoverClose({
        closeTimerRef,
        mountedRef,
        pinnedRef,
        hoverInsideTriggerRef,
        hoverInsideBubbleRef,
        onClose: () => {
          closeCount += 1;
        },
        setTimeoutFn: harness.setTimeoutFn,
        clearTimeoutFn: harness.clearTimeoutFn,
      });
      scheduleInfoTipHoverClose({
        closeTimerRef,
        mountedRef,
        pinnedRef,
        hoverInsideTriggerRef,
        hoverInsideBubbleRef,
        onClose: () => {
          closeCount += 1;
        },
        setTimeoutFn: harness.setTimeoutFn,
        clearTimeoutFn: harness.clearTimeoutFn,
      });
      assert.deepEqual(harness.cleared, [1]);

      // While pinned or hovered, timer firing does not close.
      pinnedRef.current = true;
      harness.fire(2);
      assert.equal(closeCount, 0);

      pinnedRef.current = false;
      hoverInsideBubbleRef.current = true;
      scheduleInfoTipHoverClose({
        closeTimerRef,
        mountedRef,
        pinnedRef,
        hoverInsideTriggerRef,
        hoverInsideBubbleRef,
        onClose: () => {
          closeCount += 1;
        },
        setTimeoutFn: harness.setTimeoutFn,
        clearTimeoutFn: harness.clearTimeoutFn,
      });
      harness.fire(3);
      assert.equal(closeCount, 0);

      // When mounted, unpinned, and pointer is outside both trigger and bubble, closes once.
      hoverInsideBubbleRef.current = false;
      scheduleInfoTipHoverClose({
        closeTimerRef,
        mountedRef,
        pinnedRef,
        hoverInsideTriggerRef,
        hoverInsideBubbleRef,
        onClose: () => {
          closeCount += 1;
        },
        delayMs: Number.NaN,
        setTimeoutFn: harness.setTimeoutFn,
        clearTimeoutFn: harness.clearTimeoutFn,
      });
      assert.equal(harness.scheduled.get(4)?.ms, HOVER_CLOSE_DELAY_MS);
      harness.fire(4);
      assert.equal(closeCount, 1);
      assert.equal(closeTimerRef.current, null);
    });
  });

  describe('text sanitization (\\p{Cf} bidi chars, lone surrogates, and length cap)', () => {
    it('strips bidi format characters, control characters, and lone surrogates while preserving valid emoji and Vietnamese', () => {
      const bidiPayload =
        '\u202E\u2066\u200E\uFEFF  Đánh giá xác thực \u202D\u2069\u200B\uD800\u0000\uDC00\uDC00\uD800\uD83D\uDE00  ';
      const cleaned = sanitizeInfoTipText(bidiPayload);
      assert.equal(cleaned, 'Đánh giá xác thực \uD83D\uDE00');
      assert.equal(/[\p{Cc}\p{Cf}\p{Cs}]/u.test(cleaned), false);

      assert.equal(sanitizeInfoTipText('\u202E\u2066\u200B   '), '');
      assert.equal(sanitizeInfoTipText(12345), '');
      assert.equal(sanitizeInfoTipText(null), '');
    });

    it('caps excessive length without splitting UTF-16 surrogate pairs', () => {
      const longAscii = 'a'.repeat(MAX_INFOTIP_TEXT_LENGTH + 500);
      const cappedAscii = sanitizeInfoTipText(longAscii);
      assert.equal(cappedAscii.length, MAX_INFOTIP_TEXT_LENGTH);

      // Place a surrogate-pair emoji straddling the exact MAX_INFOTIP_TEXT_LENGTH boundary.
      const boundaryEmoji =
        'x'.repeat(MAX_INFOTIP_TEXT_LENGTH - 1) + '\uD83D\uDE00' + 'tail';
      const cappedEmoji = sanitizeInfoTipText(boundaryEmoji);
      assert.equal(cappedEmoji.length, MAX_INFOTIP_TEXT_LENGTH - 1);
      assert.equal(/[\p{Cs}]/u.test(cappedEmoji), false);
    });

    it('renders sanitized SSR markup and keeps source free of em/en-dashes and 10-point score strings', () => {
      const html = renderToStaticMarkup(
        React.createElement(InfoTip, {
          label: '\u202EAbout price\u2069',
          text: 'Verified\u200B\u202E price\u0000 note',
          testId: '\u202Etip-bidi',
        })
      );
      assert.match(html, /aria-label="About price"/);
      assert.match(html, /data-testid="tip-bidi"/);
      assert.ok(html.includes('Verified price note'));
      assert.equal(/[\p{Cc}\p{Cf}\p{Cs}]/u.test(html), false);

      const componentSrc = readFileSync(COMPONENT_PATH, 'utf8');
      const testSrc = readFileSync(TEST_PATH, 'utf8');
      for (const [label, src] of [
        ['InfoTip.tsx', componentSrc],
        ['infotip-wave170.test.ts', testSrc],
      ] as const) {
        assert.equal(
          /[\u2013\u2014]|&[mn]dash;/i.test(src),
          false,
          `${label} must not contain Unicode em/en-dashes`
        );
        assert.equal(
          /(?:^|[\s"'`])\d*\s*\/\s*10(?:\.0)?(?![\w/])/.test(src),
          false,
          `${label} must not contain 10-point denominator strings`
        );
      }
    });
  });
});
