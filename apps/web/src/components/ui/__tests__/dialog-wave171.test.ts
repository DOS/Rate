import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  attachNativeModalDialogListeners,
  invokeDialogOpenChange,
  isPointerOutsideDialog,
  safeCloseNativeModalDialog,
  supportsNativeDialogClosedBy,
  syncNativeModalDialogOpen,
  type DialogPointerEventLike,
  type DialogRectLike,
  type NativeModalDialogLike,
} from '../dialog';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIALOG_PATH = join(HERE, '..', 'dialog.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

const STANDARD_RECT: DialogRectLike = {
  left: 100,
  right: 500,
  top: 80,
  bottom: 380,
  width: 400,
  height: 300,
};

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

interface MockDialogHarness {
  readonly dialog: NativeModalDialogLike;
  readonly listeners: Map<string, Set<EventListener>>;
  readonly addedTypes: string[];
  readonly removedTypes: string[];
  state: {
    open: boolean;
    isConnected: boolean;
    returnValue: string;
    rect: DialogRectLike;
    showModalCalls: number;
    closeCalls: number;
  };
  dispatch: (type: string, event?: unknown) => void;
}

function createMockDialog(overrides?: {
  open?: boolean;
  isConnected?: boolean;
  returnValue?: string;
  rect?: DialogRectLike;
  onShowModal?: () => void;
  onClose?: () => void;
  onGetBoundingClientRect?: () => DialogRectLike;
  onSetReturnValue?: (value: string) => void;
  onAddEventListener?: (type: string, listener: EventListener) => void;
  onRemoveEventListener?: (type: string, listener: EventListener) => void;
}): MockDialogHarness {
  const listeners = new Map<string, Set<EventListener>>();
  const addedTypes: string[] = [];
  const removedTypes: string[] = [];
  const state = {
    open: overrides?.open ?? false,
    isConnected: overrides?.isConnected ?? true,
    returnValue: overrides?.returnValue ?? '',
    rect: overrides?.rect ?? STANDARD_RECT,
    showModalCalls: 0,
    closeCalls: 0,
  };

  const dialog: NativeModalDialogLike = {
    get open() {
      return state.open;
    },
    get isConnected() {
      return state.isConnected;
    },
    get returnValue() {
      return state.returnValue;
    },
    set returnValue(value: string) {
      if (overrides?.onSetReturnValue) {
        overrides.onSetReturnValue(value);
      }
      state.returnValue = value;
    },
    showModal() {
      state.showModalCalls += 1;
      if (overrides?.onShowModal) {
        overrides.onShowModal();
      }
      state.open = true;
    },
    close() {
      state.closeCalls += 1;
      if (overrides?.onClose) {
        overrides.onClose();
      }
      state.open = false;
    },
    getBoundingClientRect() {
      if (overrides?.onGetBoundingClientRect) {
        return overrides.onGetBoundingClientRect();
      }
      return state.rect;
    },
    addEventListener(type: string, listener: EventListener) {
      if (overrides?.onAddEventListener) {
        overrides.onAddEventListener(type, listener);
      }
      addedTypes.push(type);
      let bucket = listeners.get(type);
      if (!bucket) {
        bucket = new Set();
        listeners.set(type, bucket);
      }
      bucket.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      if (overrides?.onRemoveEventListener) {
        overrides.onRemoveEventListener(type, listener);
      }
      removedTypes.push(type);
      listeners.get(type)?.delete(listener);
    },
  };

  const dispatch = (type: string, event: unknown = {}) => {
    const bucket = listeners.get(type);
    if (!bucket) return;
    for (const listener of Array.from(bucket)) {
      listener(event as Event);
    }
  };

  return { dialog, listeners, addedTypes, removedTypes, state, dispatch };
}

describe('Dialog Wave 171 hardening (DOS/Rate#5677)', () => {
  describe('static source guards and hygiene invariants', () => {
    it('contains zero em-dashes, en-dashes, HTML dash entities, or 10-point rating strings', () => {
      const tenScaleRe = new RegExp(`/${'10'}`);
      for (const filePath of [DIALOG_PATH, TEST_PATH]) {
        const src = readFileSync(filePath, 'utf8');
        assert.equal(
          /[\u2013\u2014]|&[mn]dash;/i.test(src),
          false,
          `${filePath} must contain zero Unicode em-dashes, en-dashes, or HTML dash entities`
        );
        assert.equal(
          tenScaleRe.test(src),
          false,
          `${filePath} must contain zero 10-point scale strings`
        );
      }

      const dialogSrc = readFileSync(DIALOG_PATH, 'utf8');
      assert.match(
        dialogSrc,
        /'closedBy'\s+in\s+HTMLDialogElement\.prototype/,
        'dialog.tsx must preserve HTMLDialogElement.prototype closedBy feature detection'
      );
      assert.doesNotMatch(
        dialogSrc,
        /document\.body\.style\.overflow/,
        'dialog.tsx must never lock document.body.style.overflow'
      );
      assert.match(dialogSrc, /syncNativeModalDialogOpen\(/);
      assert.match(dialogSrc, /attachNativeModalDialogListeners\(/);
      assert.match(dialogSrc, /invokeDialogOpenChange\(/);

      // Verify spread props precede closedby inside Dialog's JSX opening tag so dismissible cannot be silently overwritten.
      const dialogFnStart = dialogSrc.indexOf('function Dialog(');
      assert.ok(dialogFnStart !== -1, 'dialog.tsx must define function Dialog');
      const dialogFnSrc = dialogSrc.slice(dialogFnStart);
      const dialogElementMatch = dialogFnSrc.match(
        /<dialog\b[\s\S]*?\{children\}/
      );
      assert.ok(dialogElementMatch, 'Dialog must render native <dialog>');
      const dialogJsx = dialogElementMatch[0];
      const spreadIdx = dialogJsx.indexOf('{...safeProps}');
      const closedByIdx = dialogJsx.indexOf('closedby:');
      assert.ok(
        spreadIdx !== -1 && closedByIdx !== -1 && spreadIdx < closedByIdx,
        'Dialog must place spread props before closedby so dismissible is preserved'
      );
    });
  });

  describe('syncNativeModalDialogOpen and safeCloseNativeModalDialog', () => {
    it('opens and closes connected dialogs and skips disconnected or already-synced dialogs', () => {
      const harness = createMockDialog({ open: false, isConnected: true });

      syncNativeModalDialogOpen(harness.dialog, true);
      assert.equal(harness.state.showModalCalls, 1);
      assert.equal(harness.state.open, true);

      // Already open: does not invoke showModal again.
      syncNativeModalDialogOpen(harness.dialog, true);
      assert.equal(harness.state.showModalCalls, 1);

      // Close while connected and open.
      syncNativeModalDialogOpen(harness.dialog, false);
      assert.equal(harness.state.closeCalls, 1);
      assert.equal(harness.state.open, false);

      // Already closed: does not invoke close again.
      syncNativeModalDialogOpen(harness.dialog, false);
      assert.equal(harness.state.closeCalls, 1);

      // Disconnected dialog: never calls showModal() or close().
      harness.state.isConnected = false;
      syncNativeModalDialogOpen(harness.dialog, true);
      assert.equal(harness.state.showModalCalls, 1);

      harness.state.open = true;
      syncNativeModalDialogOpen(harness.dialog, false);
      assert.equal(harness.state.closeCalls, 1);
      assert.equal(safeCloseNativeModalDialog(harness.dialog), false);
    });

    it('isolates throwing showModal(), close(), getters, and invalid dialog nodes', () => {
      const throwingShow = createMockDialog({
        open: false,
        isConnected: true,
        onShowModal() {
          throw new DOMException('Dialog not connected', 'InvalidStateError');
        },
      });
      assert.doesNotThrow(() => {
        syncNativeModalDialogOpen(throwingShow.dialog, true);
      });
      assert.equal(throwingShow.state.showModalCalls, 1);

      const throwingClose = createMockDialog({
        open: true,
        isConnected: true,
        onClose() {
          throw new DOMException('Cannot close dialog', 'InvalidStateError');
        },
      });
      assert.doesNotThrow(() => {
        syncNativeModalDialogOpen(throwingClose.dialog, false);
      });
      assert.equal(throwingClose.state.closeCalls, 1);
      assert.equal(safeCloseNativeModalDialog(throwingClose.dialog), false);

      // Throwing getters and missing methods.
      const hostileConnected = {
        get isConnected(): boolean {
          throw new Error('isConnected blocked');
        },
        open: false,
        showModal() {
          throw new Error('must not be called');
        },
        close() {
          throw new Error('must not be called');
        },
      };
      const hostileOpen = {
        isConnected: true,
        get open(): boolean {
          throw new Error('open blocked');
        },
        showModal() {
          throw new Error('must not be called');
        },
        close() {
          throw new Error('must not be called');
        },
      };
      const missingMethods = {
        isConnected: true,
        open: false,
        showModal: null as unknown as () => void,
        close: null as unknown as () => void,
      };

      assert.doesNotThrow(() => {
        syncNativeModalDialogOpen(null, true);
        syncNativeModalDialogOpen(undefined, false);
        syncNativeModalDialogOpen(hostileConnected, true);
        syncNativeModalDialogOpen(hostileConnected, false);
        syncNativeModalDialogOpen(hostileOpen, true);
        syncNativeModalDialogOpen(hostileOpen, false);
        syncNativeModalDialogOpen(missingMethods, true);
        syncNativeModalDialogOpen({ ...missingMethods, open: true }, false);
        syncNativeModalDialogOpen(
          makeRevokedProxy(createMockDialog().dialog),
          true
        );
        syncNativeModalDialogOpen(
          makeRevokedProxy(createMockDialog({ open: true }).dialog),
          false
        );
      });
      assert.equal(safeCloseNativeModalDialog(null), false);
      assert.equal(safeCloseNativeModalDialog(undefined), false);
      assert.equal(safeCloseNativeModalDialog(hostileConnected), false);
      assert.equal(safeCloseNativeModalDialog(hostileOpen), false);
      assert.equal(
        safeCloseNativeModalDialog({ ...missingMethods, open: true }),
        false
      );
    });
  });

  describe('isPointerOutsideDialog hit-testing guards', () => {
    it('detects primary mouse, touch, and pen backdrop pointers and ignores interior clicks', () => {
      const { dialog } = createMockDialog();
      const target = dialog as unknown as EventTarget;

      // All four outside regions with primary mouse button.
      for (const [clientX, clientY] of [
        [99, 200],
        [501, 200],
        [250, 79],
        [250, 381],
      ] as const) {
        assert.equal(
          isPointerOutsideDialog(
            { target, clientX, clientY, pointerType: 'mouse', button: 0 },
            dialog
          ),
          true,
          `Expected (${clientX}, ${clientY}) to be outside dialog`
        );
      }

      // Touch and pen outside pointers (regardless of button value).
      assert.equal(
        isPointerOutsideDialog(
          { target, clientX: 20, clientY: 20, pointerType: 'touch', button: 0 },
          dialog
        ),
        true
      );
      assert.equal(
        isPointerOutsideDialog(
          {
            target,
            clientX: 20,
            clientY: 20,
            pointerType: 'touch',
            button: -1,
          },
          dialog
        ),
        true
      );
      assert.equal(
        isPointerOutsideDialog(
          { target, clientX: 600, clientY: 200, pointerType: 'pen', button: 0 },
          dialog
        ),
        true
      );

      // Interior points and exact boundary edges are inside the dialog.
      for (const [clientX, clientY] of [
        [100, 80],
        [500, 380],
        [250, 200],
        [100, 380],
        [500, 80],
      ] as const) {
        assert.equal(
          isPointerOutsideDialog(
            { target, clientX, clientY, pointerType: 'mouse', button: 0 },
            dialog
          ),
          false,
          `Expected (${clientX}, ${clientY}) to be inside dialog`
        );
      }
    });

    it('rejects overflowing child targets, non-primary mouse buttons, 0x0/non-finite rects, and hostile objects', () => {
      const { dialog } = createMockDialog();
      const target = dialog as unknown as EventTarget;
      const overflowingChild = {} as EventTarget;

      // Overflowing child popover/menu/tooltip outside dialog bounds must never dismiss.
      assert.equal(
        isPointerOutsideDialog(
          {
            target: overflowingChild,
            clientX: 10,
            clientY: 10,
            pointerType: 'mouse',
            button: 0,
          },
          dialog
        ),
        false
      );
      assert.equal(
        isPointerOutsideDialog(
          {
            target: null,
            clientX: 10,
            clientY: 10,
            pointerType: 'mouse',
            button: 0,
          },
          dialog
        ),
        false
      );

      // Non-primary mouse buttons (middle, right, aux, missing).
      for (const button of [1, 2, 3, 4, -1, undefined] as const) {
        assert.equal(
          isPointerOutsideDialog(
            { target, clientX: 10, clientY: 10, pointerType: 'mouse', button },
            dialog
          ),
          false,
          `Expected non-primary mouse button ${String(button)} to return false`
        );
      }

      // Non-finite pointer coordinates.
      for (const [clientX, clientY] of [
        [Number.NaN, 10],
        [10, Number.NaN],
        [Number.POSITIVE_INFINITY, 10],
        [10, Number.NEGATIVE_INFINITY],
      ] as const) {
        assert.equal(
          isPointerOutsideDialog(
            { target, clientX, clientY, pointerType: 'mouse', button: 0 },
            dialog
          ),
          false
        );
      }

      // Degenerate 0x0, negative, inverted, and non-finite bounding rects.
      const badRects: DialogRectLike[] = [
        { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 },
        { left: 100, right: 100, top: 80, bottom: 380, width: 0, height: 300 },
        { left: 100, right: 500, top: 80, bottom: 80, width: 400, height: 0 },
        {
          left: 100,
          right: 500,
          top: 80,
          bottom: 380,
          width: -10,
          height: 300,
        },
        {
          left: 100,
          right: 500,
          top: 80,
          bottom: 380,
          width: 400,
          height: -10,
        },
        {
          left: 500,
          right: 100,
          top: 80,
          bottom: 380,
          width: 400,
          height: 300,
        },
        {
          left: 100,
          right: 500,
          top: 380,
          bottom: 80,
          width: 400,
          height: 300,
        },
        {
          left: Number.NaN,
          right: 500,
          top: 80,
          bottom: 380,
          width: 400,
          height: 300,
        },
        {
          left: 100,
          right: Number.POSITIVE_INFINITY,
          top: 80,
          bottom: 380,
          width: 400,
          height: 300,
        },
        {
          left: 100,
          right: 500,
          top: 80,
          bottom: 380,
          width: Number.NaN,
          height: 300,
        },
        {
          left: 100,
          right: 500,
          top: 80,
          bottom: 380,
          width: 400,
          height: Number.POSITIVE_INFINITY,
        },
      ];

      for (const rect of badRects) {
        const h = createMockDialog({ rect });
        assert.equal(
          isPointerOutsideDialog(
            {
              target: h.dialog as unknown as EventTarget,
              clientX: 10,
              clientY: 10,
              pointerType: 'mouse',
              button: 0,
            },
            h.dialog
          ),
          false,
          `Expected bad rect ${JSON.stringify(rect)} to be rejected`
        );
      }

      // Throwing getBoundingClientRect, null rect, throwing rect getter, and throwing event getter.
      const throwingRectDialog = createMockDialog({
        onGetBoundingClientRect() {
          throw new Error('layout measurement blocked');
        },
      });
      assert.equal(
        isPointerOutsideDialog(
          {
            target: throwingRectDialog.dialog as unknown as EventTarget,
            clientX: 10,
            clientY: 10,
            pointerType: 'mouse',
            button: 0,
          },
          throwingRectDialog.dialog
        ),
        false
      );

      const nullRectDialog = createMockDialog({
        onGetBoundingClientRect: () => null as unknown as DialogRectLike,
      });
      assert.equal(
        isPointerOutsideDialog(
          {
            target: nullRectDialog.dialog as unknown as EventTarget,
            clientX: 10,
            clientY: 10,
            pointerType: 'mouse',
            button: 0,
          },
          nullRectDialog.dialog
        ),
        false
      );

      const throwingWidthRect = {
        ...STANDARD_RECT,
        get width(): number {
          throw new Error('rect width getter blocked');
        },
      };
      const hostileGetterDialog = createMockDialog({
        onGetBoundingClientRect: () => throwingWidthRect,
      });
      assert.equal(
        isPointerOutsideDialog(
          {
            target: hostileGetterDialog.dialog as unknown as EventTarget,
            clientX: 10,
            clientY: 10,
            pointerType: 'mouse',
            button: 0,
          },
          hostileGetterDialog.dialog
        ),
        false
      );

      const throwingEvent: DialogPointerEventLike = {
        get target(): EventTarget | null {
          throw new Error('event target blocked');
        },
        clientX: 10,
        clientY: 10,
        pointerType: 'mouse',
        button: 0,
      };
      assert.equal(isPointerOutsideDialog(throwingEvent, dialog), false);
      assert.equal(isPointerOutsideDialog(null, dialog), false);
      assert.equal(
        isPointerOutsideDialog(
          { target, clientX: 10, clientY: 10, pointerType: 'mouse', button: 0 },
          null
        ),
        false
      );
      assert.equal(
        isPointerOutsideDialog(
          { target, clientX: 10, clientY: 10, pointerType: 'mouse', button: 0 },
          makeRevokedProxy(dialog)
        ),
        false
      );
    });
  });

  describe('supportsNativeDialogClosedBy feature detection', () => {
    it('safely detects closedBy support and isolates throwing prototypes and globals', () => {
      assert.equal(supportsNativeDialogClosedBy({ closedBy: 'any' }), true);
      assert.equal(supportsNativeDialogClosedBy({}), false);
      assert.equal(supportsNativeDialogClosedBy(null), false);
      assert.equal(supportsNativeDialogClosedBy('not-an-object'), false);

      const throwingProto = new Proxy(
        {},
        {
          has() {
            throw new Error('in trap blocked');
          },
        }
      );
      assert.equal(supportsNativeDialogClosedBy(throwingProto), false);

      // Test global HTMLDialogElement.prototype lookup path safely with restore.
      const globalRecord = globalThis as Record<string, unknown>;
      const hadGlobal = Object.prototype.hasOwnProperty.call(
        globalRecord,
        'HTMLDialogElement'
      );
      const previousDescriptor = Object.getOwnPropertyDescriptor(
        globalRecord,
        'HTMLDialogElement'
      );

      try {
        delete globalRecord.HTMLDialogElement;
        assert.equal(supportsNativeDialogClosedBy(), false);

        globalRecord.HTMLDialogElement = { prototype: { closedBy: '' } };
        assert.equal(supportsNativeDialogClosedBy(), true);

        globalRecord.HTMLDialogElement = { prototype: {} };
        assert.equal(supportsNativeDialogClosedBy(), false);

        globalRecord.HTMLDialogElement = { prototype: null };
        assert.equal(supportsNativeDialogClosedBy(), false);

        Object.defineProperty(globalRecord, 'HTMLDialogElement', {
          configurable: true,
          get() {
            throw new Error('global HTMLDialogElement blocked');
          },
        });
        assert.equal(supportsNativeDialogClosedBy(), false);
      } finally {
        if (hadGlobal && previousDescriptor) {
          Object.defineProperty(
            globalRecord,
            'HTMLDialogElement',
            previousDescriptor
          );
        } else {
          delete globalRecord.HTMLDialogElement;
        }
      }
    });
  });

  describe('attachNativeModalDialogListeners lifecycle and isolation', () => {
    it('handles close, cancel, returnValue reset, and throwing callback/setter isolation', () => {
      const openChanges: boolean[] = [];
      const onOpenChangeRef = {
        current: ((next: boolean) => {
          openChanges.push(next);
        }) as unknown,
      };
      const harness = createMockDialog({
        open: true,
        isConnected: true,
        returnValue: 'confirm',
      });

      const cleanup = attachNativeModalDialogListeners(harness.dialog, {
        onOpenChangeRef,
        dismissible: false,
        supportsClosedBy: true,
      });

      assert.deepEqual(harness.addedTypes, ['close', 'cancel']);

      // Non-dismissible cancels cancelable cancel events.
      let prevented = 0;
      harness.dispatch('cancel', {
        cancelable: true,
        preventDefault() {
          prevented += 1;
        },
      });
      assert.equal(prevented, 1);

      // Non-cancelable event does not invoke preventDefault.
      harness.dispatch('cancel', {
        cancelable: false,
        preventDefault() {
          prevented += 1;
        },
      });
      assert.equal(prevented, 1);

      // Throwing preventDefault on cancel event is isolated.
      assert.doesNotThrow(() => {
        harness.dispatch('cancel', {
          cancelable: true,
          preventDefault() {
            throw new Error('preventDefault blocked');
          },
        });
      });

      // Close resets returnValue and calls onOpenChange(false).
      harness.dispatch('close');
      assert.equal(harness.state.returnValue, '');
      assert.deepEqual(openChanges, [false]);

      // Non-function onOpenChangeRef.current does not throw on close.
      onOpenChangeRef.current = null;
      assert.doesNotThrow(() => {
        harness.dispatch('close');
      });

      // Throwing onOpenChangeRef.current is isolated.
      onOpenChangeRef.current = () => {
        throw new Error('consumer onOpenChange crashed');
      };
      assert.doesNotThrow(() => {
        harness.dispatch('close');
      });

      cleanup();
      assert.deepEqual(harness.removedTypes, ['close', 'cancel']);

      // Idempotent cleanup does not duplicate removeEventListener calls.
      cleanup();
      assert.deepEqual(harness.removedTypes, ['close', 'cancel']);

      // Throwing returnValue setter still invokes onOpenChangeRef.current(false).
      const setterCalls: boolean[] = [];
      const readOnlyReturnHarness = createMockDialog({
        open: true,
        isConnected: true,
        onSetReturnValue() {
          throw new TypeError('returnValue is read-only');
        },
      });
      const cleanupReadOnly = attachNativeModalDialogListeners(
        readOnlyReturnHarness.dialog,
        {
          onOpenChangeRef: {
            current: (next: boolean) => setterCalls.push(next),
          },
          dismissible: true,
          supportsClosedBy: true,
        }
      );
      readOnlyReturnHarness.dispatch('close');
      assert.deepEqual(setterCalls, [false]);

      // Dismissible dialog does not preventDefault on cancel.
      let dismissiblePrevented = 0;
      readOnlyReturnHarness.dispatch('cancel', {
        cancelable: true,
        preventDefault() {
          dismissiblePrevented += 1;
        },
      });
      assert.equal(dismissiblePrevented, 0);
      cleanupReadOnly();
    });

    it('enforces backdrop fallback rules: target equality, mouse buttons, pointercancel, close reset, and 0x0 rects', () => {
      const harness = createMockDialog({ open: true, isConnected: true });
      const target = harness.dialog as unknown as EventTarget;
      const child = {} as EventTarget;
      const openChanges: boolean[] = [];

      const cleanup = attachNativeModalDialogListeners(harness.dialog, {
        onOpenChangeRef: {
          current: (next: boolean) => openChanges.push(next),
        },
        dismissible: true,
        supportsClosedBy: false,
      });

      assert.deepEqual(harness.addedTypes, [
        'close',
        'cancel',
        'pointerdown',
        'pointerup',
        'pointercancel',
      ]);

      // 1. Primary press outside + primary release outside closes dialog.
      harness.dispatch('pointerdown', {
        target,
        clientX: 10,
        clientY: 10,
        pointerType: 'mouse',
        button: 0,
      });
      harness.dispatch('pointerup', {
        target,
        clientX: 12,
        clientY: 12,
        pointerType: 'mouse',
        button: 0,
      });
      assert.equal(harness.state.closeCalls, 1);
      assert.equal(harness.state.open, false);

      // Reopen for subsequent gesture checks.
      harness.state.open = true;

      // 2. Overflowing child popover click (target !== dialog) outside bounds never closes.
      harness.dispatch('pointerdown', {
        target: child,
        clientX: 10,
        clientY: 10,
        pointerType: 'mouse',
        button: 0,
      });
      harness.dispatch('pointerup', {
        target: child,
        clientX: 10,
        clientY: 10,
        pointerType: 'mouse',
        button: 0,
      });
      assert.equal(harness.state.closeCalls, 1);

      // Press outside, release on overflowing child outside bounds: never closes.
      harness.dispatch('pointerdown', {
        target,
        clientX: 10,
        clientY: 10,
        pointerType: 'mouse',
        button: 0,
      });
      harness.dispatch('pointerup', {
        target: child,
        clientX: 10,
        clientY: 10,
        pointerType: 'mouse',
        button: 0,
      });
      assert.equal(harness.state.closeCalls, 1);

      // 3. Text-selection drag from inside to backdrop does not close.
      harness.dispatch('pointerdown', {
        target,
        clientX: 250,
        clientY: 200,
        pointerType: 'mouse',
        button: 0,
      });
      harness.dispatch('pointerup', {
        target,
        clientX: 10,
        clientY: 10,
        pointerType: 'mouse',
        button: 0,
      });
      assert.equal(harness.state.closeCalls, 1);

      // 4. Right-click and middle-click on backdrop are ignored.
      for (const button of [1, 2] as const) {
        harness.dispatch('pointerdown', {
          target,
          clientX: 10,
          clientY: 10,
          pointerType: 'mouse',
          button,
        });
        harness.dispatch('pointerup', {
          target,
          clientX: 10,
          clientY: 10,
          pointerType: 'mouse',
          button,
        });
      }
      assert.equal(harness.state.closeCalls, 1);

      // 5. pointercancel resets pressedOutside so a later stray pointerup outside does not close.
      harness.dispatch('pointerdown', {
        target,
        clientX: 10,
        clientY: 10,
        pointerType: 'mouse',
        button: 0,
      });
      harness.dispatch('pointercancel');
      harness.dispatch('pointerup', {
        target,
        clientX: 10,
        clientY: 10,
        pointerType: 'mouse',
        button: 0,
      });
      assert.equal(harness.state.closeCalls, 1);

      // 6. close event resets pressedOutside so a stale press cannot close after reopening.
      harness.dispatch('pointerdown', {
        target,
        clientX: 10,
        clientY: 10,
        pointerType: 'mouse',
        button: 0,
      });
      harness.dispatch('close');
      assert.deepEqual(openChanges, [false]);
      harness.state.open = true;
      harness.dispatch('pointerup', {
        target,
        clientX: 10,
        clientY: 10,
        pointerType: 'mouse',
        button: 0,
      });
      assert.equal(harness.state.closeCalls, 1);

      // 7. Degenerate 0x0 rect never triggers close.
      harness.state.rect = {
        left: 0,
        right: 0,
        top: 0,
        bottom: 0,
        width: 0,
        height: 0,
      };
      harness.dispatch('pointerdown', {
        target,
        clientX: 10,
        clientY: 10,
        pointerType: 'mouse',
        button: 0,
      });
      harness.dispatch('pointerup', {
        target,
        clientX: 10,
        clientY: 10,
        pointerType: 'mouse',
        button: 0,
      });
      assert.equal(harness.state.closeCalls, 1);

      // 8. Disconnected dialog during pointerup does not call close().
      harness.state.rect = STANDARD_RECT;
      harness.dispatch('pointerdown', {
        target,
        clientX: 10,
        clientY: 10,
        pointerType: 'mouse',
        button: 0,
      });
      harness.state.isConnected = false;
      harness.dispatch('pointerup', {
        target,
        clientX: 10,
        clientY: 10,
        pointerType: 'mouse',
        button: 0,
      });
      assert.equal(harness.state.closeCalls, 1);

      cleanup();
      assert.deepEqual(harness.removedTypes, [
        'close',
        'cancel',
        'pointerdown',
        'pointerup',
        'pointercancel',
      ]);
    });

    it('isolates throwing addEventListener and removeEventListener calls per listener', () => {
      const addAttempts: string[] = [];
      const removeAttempts: string[] = [];

      const throwingAddHarness = createMockDialog({
        open: true,
        isConnected: true,
        onAddEventListener(type) {
          addAttempts.push(type);
          if (type === 'close' || type === 'pointerup') {
            throw new Error(`addEventListener blocked for ${type}`);
          }
        },
        onRemoveEventListener(type) {
          removeAttempts.push(type);
          if (type === 'cancel') {
            throw new Error('removeEventListener blocked for cancel');
          }
        },
      });

      const cleanup = attachNativeModalDialogListeners(
        throwingAddHarness.dialog,
        {
          onOpenChangeRef: { current: () => {} },
          dismissible: true,
          supportsClosedBy: false,
        }
      );

      // Every listener was attempted despite earlier throws.
      assert.deepEqual(addAttempts, [
        'close',
        'cancel',
        'pointerdown',
        'pointerup',
        'pointercancel',
      ]);

      // Only successfully added listeners are removed, and a throw on cancel does not stop pointer teardown.
      assert.doesNotThrow(() => cleanup());
      assert.deepEqual(removeAttempts, [
        'cancel',
        'pointerdown',
        'pointercancel',
      ]);

      // Non-dismissible without closedBy does not register pointer fallback listeners.
      const nonDismissible = createMockDialog({
        open: true,
        isConnected: true,
      });
      const cleanupNonDismissible = attachNativeModalDialogListeners(
        nonDismissible.dialog,
        {
          onOpenChangeRef: { current: () => {} },
          dismissible: false,
          supportsClosedBy: false,
        }
      );
      assert.deepEqual(nonDismissible.addedTypes, ['close', 'cancel']);
      cleanupNonDismissible();
    });
  });

  describe('Dialog component SSR, dismissible contract, and onClose callback guard', () => {
    it('preserves dismissible closedby contract even when spread props pass conflicting closedby/closedBy', () => {
      const nonDismissibleProps = {
        open: true,
        onOpenChange: () => {},
        dismissible: false,
        'data-testid': 'guarded-non-dismissible-dialog',
        closedby: 'any',
        closedBy: 'any',
      } as unknown as React.ComponentProps<typeof Dialog>;

      const nonDismissibleHtml = renderToStaticMarkup(
        React.createElement(
          Dialog,
          nonDismissibleProps,
          React.createElement(
            DialogHeader,
            null,
            React.createElement(DialogTitle, null, 'Locked dialog'),
            React.createElement(DialogDescription, null, 'Must confirm')
          ),
          React.createElement(
            DialogFooter,
            null,
            React.createElement(DialogClose, { 'aria-label': 'Close' }, 'X')
          )
        )
      );

      assert.match(
        nonDismissibleHtml,
        /\bdata-testid="guarded-non-dismissible-dialog"/
      );
      assert.match(nonDismissibleHtml, /\bclosedby="none"/);
      assert.doesNotMatch(nonDismissibleHtml, /\bclosedby="any"/i);

      const dismissibleProps = {
        open: true,
        onOpenChange: () => {},
        dismissible: true,
        closedby: 'none',
        closedBy: 'none',
      } as unknown as React.ComponentProps<typeof Dialog>;

      const dismissibleHtml = renderToStaticMarkup(
        React.createElement(Dialog, dismissibleProps, 'Body')
      );
      assert.match(dismissibleHtml, /\bclosedby="any"/);
      assert.doesNotMatch(dismissibleHtml, /\bclosedby="none"/i);
    });

    it('guards invokeDialogOpenChange against non-functions and throwing callbacks', () => {
      const seen: boolean[] = [];
      assert.equal(
        invokeDialogOpenChange((next: boolean) => seen.push(next), false),
        true
      );
      assert.deepEqual(seen, [false]);

      assert.equal(invokeDialogOpenChange(undefined, false), false);
      assert.equal(invokeDialogOpenChange(null, false), false);
      assert.equal(invokeDialogOpenChange('not-a-fn', false), false);
      assert.equal(invokeDialogOpenChange(123, false), false);
      assert.equal(
        invokeDialogOpenChange(() => {
          throw new Error('onOpenChange failed');
        }, false),
        false
      );

      // Dialog renders cleanly even when onOpenChange is omitted/invalid at runtime.
      const html = renderToStaticMarkup(
        React.createElement(
          Dialog,
          {
            open: true,
            onOpenChange: undefined as unknown as (open: boolean) => void,
          },
          React.createElement(DialogTitle, null, 'Safe fallback')
        )
      );
      assert.match(html, /^<dialog\b/);
      assert.match(html, /\bdata-slot="dialog"/);
    });
  });
});
