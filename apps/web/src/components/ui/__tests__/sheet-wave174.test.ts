import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  Sheet,
  SheetBody,
  SheetClose,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  invokeSheetCloseClick,
  mergeSheetRefs,
  omitControlledSheetProps,
  resolveSheetSide,
  type SheetProps,
  type SheetSide,
} from '../sheet';
import styles from '../dialog-sheet.module.css';

const HERE = dirname(fileURLToPath(import.meta.url));
const SHEET_PATH = join(HERE, '..', 'sheet.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

// Compile-time guard: SheetProps must omit closedby, closedBy, open, role, aria-modal
// while keeping React 19 ref support.
type AssertTrue<T extends true> = T;
type _NoClosedByLower = AssertTrue<
  'closedby' extends keyof SheetProps ? false : true
>;
type _NoClosedByCamel = AssertTrue<
  'closedBy' extends keyof SheetProps ? false : true
>;
type _HasCallerRef = AssertTrue<'ref' extends keyof SheetProps ? true : false>;

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

describe('Sheet Wave 174 hardening (DOS/Rate#5715)', () => {
  describe('static source guards and hygiene invariants', () => {
    it('contains zero em-dashes, en-dashes, HTML dash entities, or 10-point rating strings', () => {
      const tenScaleRe = new RegExp(`/${'10'}`);
      for (const filePath of [SHEET_PATH, TEST_PATH]) {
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
    });

    it('reuses invokeDialogOpenChange and useNativeModalDialog and places spread props before managed attributes', () => {
      const sheetSrc = readFileSync(SHEET_PATH, 'utf8');
      assert.match(
        sheetSrc,
        /import\s*\{[^}]*\binvokeDialogOpenChange\b[^}]*\buseNativeModalDialog\b[^}]*\}\s*from\s*'\.\/dialog'/
      );
      assert.match(sheetSrc, /invokeDialogOpenChange\(onOpenChange,\s*false\)/);
      assert.match(sheetSrc, /Object\.hasOwn\(SHEET_SIDE_CLASS,/);

      // Verify <dialog> spreads safeProps before all managed attributes.
      const sheetFnStart = sheetSrc.indexOf('function Sheet(');
      assert.ok(sheetFnStart !== -1, 'sheet.tsx must define function Sheet');
      const dialogMatch = sheetSrc
        .slice(sheetFnStart)
        .match(/<dialog\b[\s\S]*?\{children\}/);
      assert.ok(dialogMatch, 'Sheet must render native <dialog>');
      const dialogJsx = dialogMatch[0];
      const safeSpreadIdx = dialogJsx.indexOf('{...safeProps}');
      assert.ok(safeSpreadIdx !== -1, 'Sheet must spread {...safeProps}');
      for (const managed of [
        'ref={mergedRef}',
        'data-slot="sheet"',
        'data-side={resolvedSide}',
        'aria-label={resolvedAriaLabel}',
        'aria-labelledby={resolvedAriaLabelledBy}',
        'className={cn(',
        'closedby:',
      ]) {
        const idx = dialogJsx.indexOf(managed);
        assert.ok(
          idx > safeSpreadIdx,
          `Sheet <dialog> must place ${managed} after {...safeProps}`
        );
      }

      // Verify all sub-components spread {...props} before data-slot / className / type / onClick.
      const subChecks: Array<{
        fnName: string;
        managedTokens: string[];
      }> = [
        {
          fnName: 'function SheetHeader(',
          managedTokens: ['data-slot="sheet-header"', 'className={cn('],
        },
        {
          fnName: 'function SheetTitle(',
          managedTokens: [
            'id={resolvedId}',
            'data-slot="sheet-title"',
            'className={cn(styles.title',
          ],
        },
        {
          fnName: 'function SheetDescription(',
          managedTokens: [
            'id={resolvedId}',
            'data-slot="sheet-description"',
            'className={cn(styles.description',
          ],
        },
        {
          fnName: 'function SheetBody(',
          managedTokens: ['data-slot="sheet-body"', 'className={cn('],
        },
        {
          fnName: 'function SheetFooter(',
          managedTokens: ['data-slot="sheet-footer"', 'className={cn('],
        },
        {
          fnName: 'function SheetClose(',
          managedTokens: [
            'data-slot="sheet-close"',
            'type={type}',
            'className={cn(',
            'onClick={(event) =>',
          ],
        },
      ];

      for (const { fnName, managedTokens } of subChecks) {
        const start = sheetSrc.indexOf(fnName);
        assert.ok(start !== -1, `sheet.tsx must define ${fnName}`);
        const nextFn = sheetSrc.indexOf('\nfunction ', start + fnName.length);
        const body = sheetSrc.slice(
          start,
          nextFn === -1 ? sheetSrc.length : nextFn
        );
        const spreadIdx = body.indexOf('{...props}');
        assert.ok(spreadIdx !== -1, `${fnName} must spread {...props}`);
        for (const token of managedTokens) {
          const tokenIdx = body.indexOf(token);
          assert.ok(
            tokenIdx > spreadIdx,
            `${fnName} must place ${token} after {...props}`
          );
        }
      }
    });
  });

  describe('resolveSheetSide', () => {
    it('accepts valid SheetSide literals and falls back to right for invalid or prototype keys', () => {
      assert.equal(resolveSheetSide('right'), 'right');
      assert.equal(resolveSheetSide('left'), 'left');
      assert.equal(resolveSheetSide('bottom'), 'bottom');

      const invalidValues: unknown[] = [
        undefined,
        null,
        '',
        '   ',
        'top',
        'invalid',
        'LEFT',
        ' right ',
        'toString',
        'constructor',
        '__proto__',
        'valueOf',
        'hasOwnProperty',
        'isPrototypeOf',
        0,
        123,
        true,
        false,
        {},
        [],
        Symbol('left'),
        {
          toString() {
            throw new Error('must not coerce');
          },
          valueOf() {
            throw new Error('must not coerce');
          },
        },
      ];

      for (const candidate of invalidValues) {
        assert.equal(resolveSheetSide(candidate), 'right');
      }
    });
  });

  describe('omitControlledSheetProps', () => {
    it('strips controlled keys without mutating caller input and preserves safe props', () => {
      const onKeyDown = () => {};
      const input: Record<string, unknown> = {
        id: 'sheet-1',
        'data-testid': 'filters-sheet',
        closedby: 'any',
        closedBy: 'any',
        'data-slot': 'spoof',
        'data-side': 'left',
        onKeyDown,
      };

      const filtered = omitControlledSheetProps(input);
      assert.notEqual(filtered, input);
      assert.deepEqual(filtered, {
        id: 'sheet-1',
        'data-testid': 'filters-sheet',
        onKeyDown,
      });
      assert.equal(input.closedby, 'any');
      assert.equal(input['data-slot'], 'spoof');
    });

    it('returns clean props untouched on fast path and handles null, primitives, null-proto, throwing getters, and revoked proxies', () => {
      const clean = { id: 'ok', 'data-testid': 'clean' };
      assert.equal(omitControlledSheetProps(clean), clean);

      assert.deepEqual(omitControlledSheetProps(null), {});
      assert.deepEqual(omitControlledSheetProps(undefined), {});
      assert.deepEqual(
        omitControlledSheetProps('nope' as unknown as Record<string, unknown>),
        {}
      );

      const nullProto = Object.create(null) as Record<string, unknown>;
      nullProto.id = 'np';
      nullProto.closedby = 'any';
      assert.deepEqual(omitControlledSheetProps(nullProto), { id: 'np' });

      const hostile: Record<string, unknown> = {
        id: 'safe-prop',
        closedby: 'any',
      };
      Object.defineProperty(hostile, 'explosive', {
        enumerable: true,
        get() {
          throw new Error('getter exploded');
        },
      });
      assert.deepEqual(omitControlledSheetProps(hostile), { id: 'safe-prop' });

      const revoked = makeRevokedProxy({ id: 'x', closedby: 'any' });
      assert.deepEqual(omitControlledSheetProps(revoked), {});

      const parsedWithProto = JSON.parse(
        '{"__proto__":{"polluted":true},"closedby":"any","id":"safe"}'
      ) as Record<string, unknown>;
      const sanitized = omitControlledSheetProps(parsedWithProto);
      assert.equal(Object.getPrototypeOf(sanitized), Object.prototype);
      assert.equal((sanitized as { polluted?: unknown }).polluted, undefined);
      assert.equal(sanitized.id, 'safe');
    });
  });

  describe('mergeSheetRefs', () => {
    it('synchronizes dialogRef and callback or object caller refs on attach and detach', () => {
      const dialogRef: React.RefObject<HTMLDialogElement | null> = {
        current: null,
      };
      const seen: Array<HTMLDialogElement | null> = [];
      const fakeDialog = { tagName: 'DIALOG' } as unknown as HTMLDialogElement;

      const mergedCallback = mergeSheetRefs(dialogRef, (node) => {
        seen.push(node);
      });
      mergedCallback(fakeDialog);
      assert.equal(dialogRef.current, fakeDialog);
      assert.deepEqual(seen, [fakeDialog]);

      mergedCallback(null);
      assert.equal(dialogRef.current, null);
      assert.deepEqual(seen, [fakeDialog, null]);

      const callerObjRef: React.RefObject<HTMLDialogElement | null> = {
        current: null,
      };
      const mergedObj = mergeSheetRefs(dialogRef, callerObjRef);
      mergedObj(fakeDialog);
      assert.equal(dialogRef.current, fakeDialog);
      assert.equal(callerObjRef.current, fakeDialog);

      mergedObj(null);
      assert.equal(dialogRef.current, null);
      assert.equal(callerObjRef.current, null);
    });

    it('supports React 19 callback ref cleanups and isolates throwing cleanups', () => {
      const dialogRef: React.RefObject<HTMLDialogElement | null> = {
        current: null,
      };
      const fakeDialog = { tagName: 'DIALOG' } as unknown as HTMLDialogElement;
      let cleanedUp = 0;

      const merged = mergeSheetRefs(dialogRef, () => () => {
        cleanedUp += 1;
      });
      const cleanup = merged(fakeDialog);
      assert.equal(dialogRef.current, fakeDialog);
      assert.equal(typeof cleanup, 'function');

      (cleanup as () => void)();
      assert.equal(dialogRef.current, null);
      assert.equal(cleanedUp, 1);

      // Throwing cleanup must still reset dialogRef.current = null and not throw.
      const mergedThrowingCleanup = mergeSheetRefs(dialogRef, () => () => {
        throw new Error('cleanup boom');
      });
      const throwingCleanup = mergedThrowingCleanup(fakeDialog);
      assert.equal(dialogRef.current, fakeDialog);
      assert.equal(typeof throwingCleanup, 'function');
      assert.doesNotThrow(() => {
        (throwingCleanup as () => void)();
      });
      assert.equal(dialogRef.current, null);

      // Function returned when detaching (node === null) is ignored.
      const mergedDetachReturn = mergeSheetRefs(dialogRef, (() =>
        () => {}) as unknown as React.Ref<HTMLDialogElement>);
      assert.equal(mergedDetachReturn(null), undefined);
    });

    it('isolates throwing, frozen, non-writable, sealed, and revoked caller refs while keeping dialogRef updated', () => {
      const fakeDialog = { tagName: 'DIALOG' } as unknown as HTMLDialogElement;

      const frozenRef = Object.freeze({ current: null });
      const nonWritableRef = {};
      Object.defineProperty(nonWritableRef, 'current', {
        value: null,
        writable: false,
        configurable: false,
      });
      const getterOnlyRef = {};
      Object.defineProperty(getterOnlyRef, 'current', {
        get() {
          return null;
        },
      });
      const throwingSetterRef = {};
      Object.defineProperty(throwingSetterRef, 'current', {
        get() {
          return null;
        },
        set() {
          throw new Error('setter blocked');
        },
      });
      const sealedEmptyRef = Object.seal({});
      const revokedRef = makeRevokedProxy({ current: null });

      const hostileCallerRefs: unknown[] = [
        undefined,
        null,
        () => {
          throw new Error('callback ref exploded');
        },
        frozenRef,
        nonWritableRef,
        getterOnlyRef,
        throwingSetterRef,
        sealedEmptyRef,
        revokedRef,
        [],
        'not-a-ref',
        42,
      ];

      for (const callerRef of hostileCallerRefs) {
        const dialogRef: React.RefObject<HTMLDialogElement | null> = {
          current: null,
        };
        const merged = mergeSheetRefs(
          dialogRef,
          callerRef as React.Ref<HTMLDialogElement>
        );
        assert.doesNotThrow(() => {
          merged(fakeDialog);
        });
        assert.equal(dialogRef.current, fakeDialog);
        assert.doesNotThrow(() => {
          merged(null);
        });
        assert.equal(dialogRef.current, null);
      }

      // Hostile dialogRef does not crash and still forwards to callerRef.
      const callerObjRef: React.RefObject<HTMLDialogElement | null> = {
        current: null,
      };
      const frozenInternal = Object.freeze({ current: null });
      const mergedWithHostileInternal = mergeSheetRefs(
        frozenInternal as React.RefObject<HTMLDialogElement | null>,
        callerObjRef
      );
      assert.doesNotThrow(() => {
        mergedWithHostileInternal(fakeDialog);
      });
      assert.equal(callerObjRef.current, fakeDialog);
    });
  });

  describe('invokeSheetCloseClick', () => {
    it('runs onClick and invokes onClose unless defaultPrevented === true', () => {
      const order: string[] = [];
      const event = {
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
      };

      const closed = invokeSheetCloseClick(
        event,
        () => {
          order.push('click');
        },
        () => {
          order.push('close');
        }
      );
      assert.equal(closed, true);
      assert.deepEqual(order, ['click', 'close']);

      const preventedCalls: string[] = [];
      const preventedEvent = {
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
      };
      const preventedResult = invokeSheetCloseClick(
        preventedEvent,
        (ev) => {
          preventedCalls.push('click');
          ev.preventDefault();
        },
        () => {
          preventedCalls.push('close');
        }
      );
      assert.equal(preventedResult, false);
      assert.deepEqual(preventedCalls, ['click']);

      // Non-boolean truthy defaultPrevented does not block closing.
      let closedTruthy = 0;
      const truthyResult = invokeSheetCloseClick(
        { defaultPrevented: 1 },
        undefined,
        () => {
          closedTruthy += 1;
        }
      );
      assert.equal(truthyResult, true);
      assert.equal(closedTruthy, 1);
    });

    it('isolates throwing onClick, throwing defaultPrevented getter, throwing onClose, and non-function callbacks', () => {
      // Throwing onClick before preventDefault still closes.
      let closeCount = 0;
      assert.doesNotThrow(() => {
        const result = invokeSheetCloseClick(
          { defaultPrevented: false },
          () => {
            throw new Error('onClick failed');
          },
          () => {
            closeCount += 1;
          }
        );
        assert.equal(result, true);
      });
      assert.equal(closeCount, 1);

      // Throwing onClick AFTER setting defaultPrevented === true still respects prevention.
      let closeCountAfterPrevent = 0;
      const preventedThenThrowEvent = {
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
      };
      assert.doesNotThrow(() => {
        const result = invokeSheetCloseClick(
          preventedThenThrowEvent,
          (ev) => {
            ev.preventDefault();
            throw new Error('boom after preventDefault');
          },
          () => {
            closeCountAfterPrevent += 1;
          }
        );
        assert.equal(result, false);
      });
      assert.equal(closeCountAfterPrevent, 0);

      // Throwing defaultPrevented getter and revoked proxy event never throw.
      const hostileEvent = {};
      Object.defineProperty(hostileEvent, 'defaultPrevented', {
        get() {
          throw new Error('defaultPrevented getter threw');
        },
      });
      let closedOnHostileEvent = 0;
      assert.doesNotThrow(() => {
        const result = invokeSheetCloseClick(hostileEvent, undefined, () => {
          closedOnHostileEvent += 1;
        });
        assert.equal(result, true);
      });
      assert.equal(closedOnHostileEvent, 1);

      const revokedEvent = makeRevokedProxy({ defaultPrevented: false });
      assert.doesNotThrow(() => {
        assert.equal(
          invokeSheetCloseClick(revokedEvent, undefined, () => {}),
          true
        );
      });

      // Non-function onClick and non-function / throwing onClose.
      for (const badOnClick of [null, undefined, 'noop', 42, {}]) {
        let count = 0;
        assert.doesNotThrow(() => {
          assert.equal(
            invokeSheetCloseClick(
              { defaultPrevented: false },
              badOnClick as unknown as () => void,
              () => {
                count += 1;
              }
            ),
            true
          );
        });
        assert.equal(count, 1);
      }

      assert.doesNotThrow(() => {
        assert.equal(
          invokeSheetCloseClick({ defaultPrevented: false }, undefined, () => {
            throw new Error('onClose failed');
          }),
          false
        );
        assert.equal(invokeSheetCloseClick(null, undefined, undefined), false);
        assert.equal(
          invokeSheetCloseClick(
            undefined,
            undefined,
            'not-a-fn' as unknown as () => void
          ),
          false
        );
      });
    });
  });

  describe('SSR markup and runtime prop precedence', () => {
    it('prevents caller closedby, closedBy, data-slot, and data-side from overriding Sheet attributes', () => {
      const extraProps = {
        closedby: 'any',
        closedBy: 'any',
        'data-slot': 'spoofed',
        'data-side': 'left',
        'data-testid': 'preserved-sheet',
      } as unknown as Partial<SheetProps>;

      const html = renderToStaticMarkup(
        React.createElement(
          Sheet,
          {
            open: true,
            onOpenChange: () => {},
            dismissible: false,
            side: 'bottom',
            ...extraProps,
          },
          React.createElement(SheetTitle, null, 'Locked sheet')
        )
      );

      assert.match(html, /\bclosedby="none"/);
      assert.doesNotMatch(html, /\bclosedby="any"/i);
      assert.match(html, /\bdata-slot="sheet"/);
      assert.doesNotMatch(html, /\bdata-slot="spoofed"/);
      assert.match(html, /\bdata-side="bottom"/);
      assert.doesNotMatch(html, /\bdata-side="left"/);
      assert.match(html, /\bdata-testid="preserved-sheet"/);
    });

    it('falls back to data-side="right" and styles.sheetRight for prototype and invalid side values', () => {
      const baselineHtml = renderToStaticMarkup(
        React.createElement(
          Sheet,
          { open: true, onOpenChange: () => {}, side: 'right' },
          React.createElement(SheetTitle, null, 'Baseline')
        )
      );
      const baselineClassMatch = baselineHtml.match(/\bclass="([^"]+)"/);
      assert.ok(baselineClassMatch, 'Baseline right sheet must render class');

      for (const badSide of [
        'toString',
        'constructor',
        '__proto__',
        'invalid',
      ]) {
        const html = renderToStaticMarkup(
          React.createElement(
            Sheet,
            {
              open: true,
              onOpenChange: () => {},
              side: badSide as SheetSide,
            },
            React.createElement(SheetTitle, null, 'Fallback')
          )
        );
        assert.match(html, /\bdata-side="right"/);
        const classMatch = html.match(/\bclass="([^"]+)"/);
        assert.ok(
          classMatch && classMatch[1] !== undefined,
          `Fallback sheet (${badSide}) must render class`
        );
        assert.equal(classMatch[1], baselineClassMatch[1]);
        if (styles.sheetRight) {
          assert.ok(classMatch[1].includes(styles.sheetRight));
        }
      }
    });

    it('normalizes whitespace-only aria-label, aria-labelledby, and SheetTitle/SheetDescription ids', () => {
      // Whitespace-only aria-label must be omitted and must NOT suppress aria-labelledby={titleId}.
      const blankAriaHtml = renderToStaticMarkup(
        React.createElement(
          Sheet,
          {
            open: true,
            onOpenChange: () => {},
            'aria-label': '   ',
          },
          React.createElement(
            SheetHeader,
            null,
            React.createElement(SheetTitle, { id: '   ' }, 'Filters'),
            React.createElement(SheetDescription, { id: '   ' }, 'Details')
          )
        )
      );

      assert.doesNotMatch(blankAriaHtml, /\baria-label=/);
      const labelledByMatch = blankAriaHtml.match(
        /\baria-labelledby="([^"]+)"/
      );
      assert.ok(
        labelledByMatch,
        'Whitespace-only aria-label must still wire aria-labelledby={titleId}'
      );
      assert.ok(
        blankAriaHtml.includes(`id="${labelledByMatch[1]}"`),
        'Whitespace-only SheetTitle id must fall back to context titleId'
      );
      const descIdMatch = blankAriaHtml.match(
        /<p\b[^>]*\bid="([^"]+)"[^>]*\bdata-slot="sheet-description"/
      );
      assert.ok(
        descIdMatch && descIdMatch[1] && descIdMatch[1].trim().length > 0,
        'Whitespace-only SheetDescription id must fall back to context descriptionId'
      );

      // Whitespace-only aria-labelledby also falls back to titleId.
      const blankLabelledByHtml = renderToStaticMarkup(
        React.createElement(
          Sheet,
          {
            open: true,
            onOpenChange: () => {},
            'aria-labelledby': '   ',
          },
          React.createElement(SheetTitle, null, 'Filters')
        )
      );
      const fallbackLabelledBy = blankLabelledByHtml.match(
        /\baria-labelledby="([^"]+)"/
      );
      assert.ok(
        fallbackLabelledBy &&
          fallbackLabelledBy[1] &&
          fallbackLabelledBy[1].trim().length > 0
      );
      assert.ok(blankLabelledByHtml.includes(`id="${fallbackLabelledBy[1]}"`));

      // Trimmed non-empty aria-label omits aria-labelledby when aria-labelledby is blank.
      const explicitAriaHtml = renderToStaticMarkup(
        React.createElement(
          Sheet,
          {
            open: true,
            onOpenChange: () => {},
            'aria-label': '  Filter drawer  ',
            'aria-labelledby': '   ',
          },
          React.createElement(
            SheetTitle,
            { id: '  custom-title  ' },
            'Filters'
          ),
          React.createElement(
            SheetDescription,
            { id: '  custom-desc  ' },
            'Details'
          )
        )
      );
      assert.match(explicitAriaHtml, /\baria-label="Filter drawer"/);
      assert.doesNotMatch(explicitAriaHtml, /\baria-labelledby=/);
      assert.match(explicitAriaHtml, /\bid="custom-title"/);
      assert.match(explicitAriaHtml, /\bid="custom-desc"/);

      // Outside <Sheet>, whitespace-only id omits blank id attribute.
      const standaloneTitleHtml = renderToStaticMarkup(
        React.createElement(SheetTitle, { id: '   ' }, 'Standalone')
      );
      assert.doesNotMatch(standaloneTitleHtml, /\bid=/);
    });

    it('preserves managed data-slot and type attributes on Sheet sub-components when spoofed via spread props', () => {
      const spoofSlot = {
        'data-slot': 'spoofed',
        'data-testid': 'kept',
      } as Record<string, string>;

      const html = renderToStaticMarkup(
        React.createElement(
          Sheet,
          { open: true, onOpenChange: () => {} },
          React.createElement(
            SheetHeader,
            spoofSlot,
            React.createElement(SheetTitle, spoofSlot, 'Title'),
            React.createElement(SheetDescription, spoofSlot, 'Description')
          ),
          React.createElement(SheetBody, spoofSlot, 'Body'),
          React.createElement(
            SheetFooter,
            spoofSlot,
            React.createElement(
              SheetClose,
              { ...spoofSlot, 'aria-label': 'Close' },
              'X'
            )
          )
        )
      );

      assert.doesNotMatch(html, /\bdata-slot="spoofed"/);
      assert.match(html, /\bdata-slot="sheet-header"/);
      assert.match(html, /\bdata-slot="sheet-title"/);
      assert.match(html, /\bdata-slot="sheet-description"/);
      assert.match(html, /\bdata-slot="sheet-body"/);
      assert.match(html, /\bdata-slot="sheet-footer"/);
      assert.match(html, /\bdata-slot="sheet-close"/);
      assert.match(html, /\btype="button"/);
      assert.match(html, /\bdata-testid="kept"/);
    });
  });
});
