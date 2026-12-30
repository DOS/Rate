import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  attachNativeModalDialogListeners,
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  safeCloseNativeModalDialog,
  type NativeModalDialogLike,
} from '../../ui/dialog';
import { resolveNextReviewDialogIdAfterDelete } from '../JReviewsSection';

const jreviewsSrc = readFileSync(
  new URL('../JReviewsSection.tsx', import.meta.url),
  'utf8'
);

function createFakeDialog(): {
  dialog: NativeModalDialogLike;
  emit: (type: string, event?: Partial<Event>) => void;
  getCloseCalls: () => number;
} {
  const listeners = new Map<string, Set<EventListener>>();
  let open = true;
  let closeCalls = 0;

  const dialog: NativeModalDialogLike = {
    get open() {
      return open;
    },
    isConnected: true,
    returnValue: 'stale',
    showModal() {
      open = true;
    },
    close() {
      closeCalls += 1;
      open = false;
      emit('close', {});
    },
    getBoundingClientRect() {
      return {
        left: 100,
        right: 500,
        top: 100,
        bottom: 300,
        width: 400,
        height: 200,
      };
    },
    addEventListener(type, listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
  };

  function emit(type: string, event: Partial<Event> = {}): void {
    const set = listeners.get(type);
    if (!set) return;
    for (const listener of Array.from(set)) {
      listener(event as Event);
    }
  }

  return {
    dialog,
    emit,
    getCloseCalls: () => closeCalls,
  };
}

describe('JReviewsSection delete confirmation native <dialog> (DOS/Rate#6950)', () => {
  it('migrates review-delete-confirm-box off role="alertdialog" onto shared native Dialog primitive with autoFocus on Cancel', () => {
    assert.doesNotMatch(jreviewsSrc, /role="alertdialog"/);
    assert.doesNotMatch(jreviewsSrc, /role="dialog"/);
    assert.doesNotMatch(jreviewsSrc, /aria-modal=/);

    const dialogStart = jreviewsSrc.indexOf(
      'data-testid="review-delete-confirm-box"'
    );
    assert.notEqual(
      dialogStart,
      -1,
      'Expected review-delete-confirm-box in JReviewsSection.tsx'
    );
    const blockStart = jreviewsSrc.lastIndexOf('<Dialog', dialogStart);
    const blockEnd = jreviewsSrc.indexOf('</Dialog>', dialogStart);
    assert.notEqual(blockStart, -1, 'Expected native <Dialog> wrapper');
    assert.notEqual(blockEnd, -1, 'Expected closing </Dialog> tag');

    const block = jreviewsSrc.slice(blockStart, blockEnd + '</Dialog>'.length);
    assert.match(block, /ref=\{deleteDialogRef\}/);
    assert.match(block, /dismissible=\{!isDeletingThis\}/);
    assert.match(
      block,
      /aria-labelledby=\{`review-delete-title-\$\{rev\.id\}`\}/
    );
    assert.match(
      block,
      /aria-describedby=\{`review-delete-desc-\$\{rev\.id\}`\}/
    );
    assert.match(
      block,
      /<Button[\s\S]*?autoFocus[\s\S]*?safeCloseNativeModalDialog\(deleteDialogRef\.current\)[\s\S]*?resolveNextReviewDialogIdAfterDelete\(prev,\s*rev\.id\)[\s\S]*?data-testid="review-delete-cancel-btn"/
    );
    assert.match(
      block,
      /<Button[\s\S]*?handleConfirmDelete\(rev\.id\)[\s\S]*?data-testid="review-delete-confirm-btn"/
    );
  });

  it('renders native <dialog closedby="any"> with zero ARIA modal overrides during SSR', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        Dialog,
        {
          open: true,
          onOpenChange: () => undefined,
          dismissible: true,
          'aria-labelledby': 'review-delete-title-r1',
          'aria-describedby': 'review-delete-desc-r1',
          ...({ 'data-testid': 'review-delete-confirm-box' } as Record<
            string,
            string
          >),
        },
        React.createElement(
          DialogHeader,
          null,
          React.createElement(
            DialogTitle,
            { id: 'review-delete-title-r1' },
            'Delete review'
          )
        ),
        React.createElement(
          DialogDescription,
          { id: 'review-delete-desc-r1' },
          'Are you sure?'
        ),
        React.createElement(
          DialogFooter,
          null,
          React.createElement(
            'button',
            {
              type: 'button',
              autoFocus: true,
              'data-testid': 'review-delete-cancel-btn',
            },
            'Cancel'
          ),
          React.createElement(
            'button',
            {
              type: 'button',
              'data-testid': 'review-delete-confirm-btn',
            },
            'Delete'
          )
        )
      )
    );

    assert.match(html, /^<dialog\b/);
    assert.match(html, /closedby="any"/);
    assert.match(html, /data-testid="review-delete-confirm-box"/);
    assert.doesNotMatch(html, /role="alertdialog"/);
    assert.doesNotMatch(html, /role="dialog"/);
    assert.doesNotMatch(html, /aria-modal=/);
  });

  it('handles Escape dismissal, Cancel close, and non-dismissible in-flight delete guard cleanly', () => {
    // 1. Dismissible: Escape closes and clears returnValue + active dialog id.
    let activeId: string | null = 'rev-42';
    const openState = {
      current: (next: boolean) => {
        if (!next) {
          activeId = resolveNextReviewDialogIdAfterDelete(activeId, 'rev-42');
        }
      },
    };
    const fake1 = createFakeDialog();
    const detach1 = attachNativeModalDialogListeners(fake1.dialog, {
      onOpenChangeRef: openState,
      dismissible: true,
      supportsClosedBy: false,
    });
    let prevented = false;
    fake1.emit('cancel', {
      cancelable: true,
      preventDefault() {
        prevented = true;
      },
    });
    assert.equal(prevented, false);
    assert.equal(safeCloseNativeModalDialog(fake1.dialog), true);
    assert.equal(fake1.dialog.returnValue, '');
    assert.equal(activeId, null);
    detach1();

    // 2. Non-dismissible (delete in flight): Escape is prevented.
    let activeInFlight: string | null = 'rev-42';
    const inFlightState = {
      current: (next: boolean) => {
        if (!next) {
          activeInFlight = resolveNextReviewDialogIdAfterDelete(
            activeInFlight,
            'rev-42'
          );
        }
      },
    };
    const fake2 = createFakeDialog();
    const detach2 = attachNativeModalDialogListeners(fake2.dialog, {
      onOpenChangeRef: inFlightState,
      dismissible: false,
      supportsClosedBy: true,
    });
    let inFlightPrevented = false;
    fake2.emit('cancel', {
      cancelable: true,
      preventDefault() {
        inFlightPrevented = true;
      },
    });
    assert.equal(inFlightPrevented, true);
    assert.equal(activeInFlight, 'rev-42');
    detach2();

    // 3. Cancel button triggers safe close once without duplicate close calls.
    const fake3 = createFakeDialog();
    assert.equal(safeCloseNativeModalDialog(fake3.dialog), true);
    assert.equal(fake3.getCloseCalls(), 1);
    assert.equal(safeCloseNativeModalDialog(fake3.dialog), false);
    assert.equal(fake3.getCloseCalls(), 1);
  });

  it('closes the delete confirm dialog on auth, HTTP, and network errors so review-mutation-error stays reachable', () => {
    const start = jreviewsSrc.indexOf(
      'async function handleConfirmDelete(reviewId: string)'
    );
    assert.notEqual(start, -1);
    const bodyEnd = jreviewsSrc.indexOf('// The compact summary card', start);
    assert.notEqual(bodyEnd, -1);
    const block = jreviewsSrc.slice(start, bodyEnd);

    assert.match(
      block,
      /const closeDeleteConfirmOnError = \(\) => \{\s*if \(confirmDeleteReviewIdRef\.current === reviewId\) \{\s*safeCloseNativeModalDialog\(deleteDialogRef\.current\);\s*\}\s*setConfirmDeleteReviewId\(\(prev\) =>\s*resolveNextReviewDialogIdAfterDelete\(prev,\s*reviewId\)\s*\);\s*\};/
    );
    assert.match(
      block,
      /onAuth:\s*\(\) => \{\s*closeDeleteConfirmOnError\(\);\s*setMutationError\(t\('errLoginRequired'\)\);/
    );
    assert.match(
      block,
      /onError:\s*\(code\) => \{\s*closeDeleteConfirmOnError\(\);\s*setMutationError\(t\(submitErrorKey\(code,\s*'errDeleteFailed'\)\)\);/
    );
    assert.match(
      block,
      /catch\s*\{\s*if \(mountedRef\.current\) \{\s*closeDeleteConfirmOnError\(\);\s*setMutationError\(t\('errNetworkFailed'\)\);/
    );
  });
});
