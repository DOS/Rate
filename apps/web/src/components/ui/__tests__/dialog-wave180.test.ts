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
  invokeDialogCloseClick,
  mergeDialogRefs,
  omitControlledDialogProps,
  omitControlledDialogSubcomponentProps,
  type DialogProps,
} from '../dialog';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIALOG_PATH = join(HERE, '..', 'dialog.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

// Compile-time guards: DialogProps must omit role, aria-modal, closedby, and closedBy
// while preserving React 19 ref forwarding support.
type AssertTrue<T extends true> = T;
type _NoRole = AssertTrue<'role' extends keyof DialogProps ? false : true>;
type _NoAriaModal = AssertTrue<
  'aria-modal' extends keyof DialogProps ? false : true
>;
type _NoClosedByLower = AssertTrue<
  'closedby' extends keyof DialogProps ? false : true
>;
type _NoClosedByCamel = AssertTrue<
  'closedBy' extends keyof DialogProps ? false : true
>;
type _HasCallerRef = AssertTrue<'ref' extends keyof DialogProps ? true : false>;

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

interface GlobalDescriptorOverrides {
  readonly reportError?: PropertyDescriptor | 'delete';
  readonly console?: PropertyDescriptor | 'delete';
}

function withGlobalDescriptors(
  overrides: GlobalDescriptorOverrides,
  fn: () => void
): void {
  const saved = new Map<string, PropertyDescriptor | undefined>();

  for (const key of ['reportError', 'console'] as const) {
    if (!(key in overrides)) continue;
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    const spec = overrides[key];
    if (spec === 'delete') {
      delete (globalThis as Record<string, unknown>)[key];
    } else if (spec !== undefined) {
      Object.defineProperty(globalThis, key, spec);
    }
  }

  try {
    fn();
  } finally {
    for (const [key, desc] of saved.entries()) {
      if (desc) {
        Object.defineProperty(globalThis, key, desc);
      } else {
        delete (globalThis as Record<string, unknown>)[key];
      }
    }
  }
}

describe('Dialog Wave 180 hardening (DOS/Rate#5796)', () => {
  describe('static source hygiene and prop precedence guards', () => {
    it('contains zero em-dashes, en-dashes, HTML dash entities, hardcoded hex colors, or 10-point strings', () => {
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
          `${filePath} must contain zero 10-point rating strings`
        );
      }

      const dialogSrc = readFileSync(DIALOG_PATH, 'utf8');
      const dialogCode = stripComments(dialogSrc);
      assert.doesNotMatch(
        dialogCode,
        /#[0-9a-f]{3,8}/i,
        'dialog.tsx must contain zero hardcoded hex colors'
      );
      assert.match(
        dialogCode,
        /FORBIDDEN_DIALOG_PROP_KEYS\s*=\s*new Set<string>\(\[[\s\S]*?'__proto__'[\s\S]*?'constructor'[\s\S]*?'prototype'[\s\S]*?\]\)/,
        'dialog.tsx must strip __proto__, constructor, and prototype keys'
      );
      assert.doesNotMatch(
        dialogCode,
        /Object\.defineProperty\(next,\s*key,/,
        'dialog.tsx must strip __proto__ instead of forwarding it via Object.defineProperty'
      );
    });

    it('spreads sanitized props before all managed attributes in Dialog and every subcomponent', () => {
      const dialogSrc = readFileSync(DIALOG_PATH, 'utf8');

      const dialogFnStart = dialogSrc.indexOf('function Dialog(');
      assert.ok(dialogFnStart !== -1, 'dialog.tsx must define function Dialog');
      const dialogMatch = dialogSrc
        .slice(dialogFnStart)
        .match(/<dialog\b[\s\S]*?\{children\}/);
      assert.ok(dialogMatch, 'Dialog must render native <dialog>');
      const dialogJsx = dialogMatch[0];
      const safeSpreadIdx = dialogJsx.indexOf('{...safeProps}');
      assert.ok(safeSpreadIdx !== -1, 'Dialog must spread {...safeProps}');
      for (const managed of [
        'ref={mergedRef}',
        'data-slot="dialog"',
        'aria-label={resolvedAriaLabel}',
        'aria-labelledby={resolvedAriaLabelledBy}',
        'className={cn(',
        'closedby:',
      ]) {
        const idx = dialogJsx.indexOf(managed);
        assert.ok(
          idx > safeSpreadIdx,
          `Dialog <dialog> must place ${managed} after {...safeProps}`
        );
      }

      const subChecks: Array<{
        fnName: string;
        managedTokens: string[];
      }> = [
        {
          fnName: 'function DialogHeader(',
          managedTokens: ['data-slot="dialog-header"', 'className={cn('],
        },
        {
          fnName: 'function DialogTitle(',
          managedTokens: [
            'id={resolvedId}',
            'data-slot="dialog-title"',
            'className={cn(styles.title',
          ],
        },
        {
          fnName: 'function DialogDescription(',
          managedTokens: [
            'id={resolvedId}',
            'data-slot="dialog-description"',
            'className={cn(styles.description',
          ],
        },
        {
          fnName: 'function DialogFooter(',
          managedTokens: ['data-slot="dialog-footer"', 'className={cn('],
        },
        {
          fnName: 'function DialogClose(',
          managedTokens: [
            'data-slot="dialog-close"',
            'type={resolvedType}',
            'className={cn(',
            'onClick={(event) =>',
          ],
        },
      ];

      for (const { fnName, managedTokens } of subChecks) {
        const start = dialogSrc.indexOf(fnName);
        assert.ok(start !== -1, `dialog.tsx must define ${fnName}`);
        const nextFn = dialogSrc.indexOf('\nfunction ', start + fnName.length);
        const body = dialogSrc.slice(
          start,
          nextFn === -1 ? dialogSrc.length : nextFn
        );
        assert.match(
          body,
          /omitControlledDialogSubcomponentProps\(/,
          `${fnName} must sanitize caller props via omitControlledDialogSubcomponentProps`
        );
        const spreadIdx = body.indexOf('{...safeProps}');
        assert.ok(spreadIdx !== -1, `${fnName} must spread {...safeProps}`);
        for (const token of managedTokens) {
          const tokenIdx = body.indexOf(token);
          assert.ok(
            tokenIdx > spreadIdx,
            `${fnName} must place ${token} after {...safeProps}`
          );
        }
      }
    });
  });

  describe('omitControlledDialogProps and omitControlledDialogSubcomponentProps', () => {
    it('strips controlled and prototype keys without mutating caller input', () => {
      const onKeyDown = () => {};
      const input = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","open":true,"role":"alert","aria-modal":"false","closedby":"any","closedBy":"any","data-slot":"spoofed","id":"dialog-ok","data-testid":"kept"}'
      ) as Record<string, unknown>;
      input.onKeyDown = onKeyDown;

      const sanitized = omitControlledDialogProps(input);
      assert.notEqual(sanitized, input);
      assert.deepEqual(sanitized, {
        id: 'dialog-ok',
        'data-testid': 'kept',
        onKeyDown,
      });
      assert.equal(Object.getPrototypeOf(sanitized), Object.prototype);
      assert.equal((sanitized as { polluted?: unknown }).polluted, undefined);
      for (const stripped of [
        'open',
        'role',
        'aria-modal',
        'closedby',
        'closedBy',
        'data-slot',
        '__proto__',
        'constructor',
        'prototype',
      ]) {
        assert.equal(
          Object.hasOwn(sanitized, stripped),
          false,
          `Expected ${stripped} to be stripped`
        );
      }

      // Caller input must remain untouched.
      assert.equal(input.open, true);
      assert.equal(input.role, 'alert');
      assert.equal(input['aria-modal'], 'false');
      assert.equal(input.closedby, 'any');
      assert.equal(input.closedBy, 'any');
      assert.equal(input['data-slot'], 'spoofed');
      assert.equal(Object.hasOwn(input, '__proto__'), true);
      assert.deepEqual(input['__proto__'], { polluted: true });
      assert.equal(input.constructor, 'x');
      assert.equal(input.prototype, 'y');
      assert.equal(input.id, 'dialog-ok');
    });

    it('strips each guarded key individually including falsy and undefined values', () => {
      const cases: Array<Record<string, unknown>> = [
        { open: false, id: 'a' },
        { open: undefined, id: 'b' },
        { role: '', id: 'c' },
        { 'aria-modal': false, id: 'd' },
        { closedby: '', id: 'e' },
        { closedBy: undefined, id: 'f' },
        { 'data-slot': '', id: 'g' },
        { constructor: null, id: 'h' },
        { prototype: undefined, id: 'i' },
      ];

      for (const input of cases) {
        const sanitized = omitControlledDialogProps(input);
        assert.deepEqual(sanitized, { id: input.id });
      }
    });

    it('guards null, undefined, primitives, arrays, null-prototype objects, revoked Proxies, and throwing getters', () => {
      assert.deepEqual(omitControlledDialogProps(null), {});
      assert.deepEqual(omitControlledDialogProps(undefined), {});
      assert.deepEqual(
        omitControlledDialogProps(
          'not-an-object' as unknown as Record<string, unknown>
        ),
        {}
      );
      assert.deepEqual(
        omitControlledDialogProps(42 as unknown as Record<string, unknown>),
        {}
      );
      assert.deepEqual(
        omitControlledDialogProps(['a'] as unknown as Record<string, unknown>),
        {}
      );

      const revoked = makeRevokedProxy({
        id: 'revoked',
        open: true,
        role: 'alert',
        'data-slot': 'spoof',
      });
      assert.deepEqual(omitControlledDialogProps(revoked), {});

      // Skipped controlled/forbidden getters must never be invoked, and throwing sibling getters are skipped.
      const invoked: string[] = [];
      const hostile = Object.create(null) as Record<string, unknown>;
      hostile.id = 'safe-dialog';

      for (const skippedKey of [
        'open',
        'role',
        'aria-modal',
        'closedby',
        'closedBy',
        'data-slot',
        '__proto__',
        'constructor',
        'prototype',
      ]) {
        Object.defineProperty(hostile, skippedKey, {
          enumerable: true,
          get() {
            invoked.push(skippedKey);
            throw new Error(`must not read skipped key: ${skippedKey}`);
          },
        });
      }

      Object.defineProperty(hostile, 'explosiveSibling', {
        enumerable: true,
        get() {
          throw new Error('throwing sibling getter');
        },
      });

      const sanitized = omitControlledDialogProps(hostile);
      assert.deepEqual(sanitized, { id: 'safe-dialog' });
      assert.equal(Object.getPrototypeOf(sanitized), Object.prototype);
      assert.deepEqual(invoked, []);

      // Throwing sibling getter on an otherwise clean object (no controlled/forbidden keys) is also skipped safely.
      const cleanWithExplosive: Record<string, unknown> = {
        id: 'clean-with-explosive',
      };
      Object.defineProperty(cleanWithExplosive, 'boom', {
        enumerable: true,
        get() {
          throw new Error('unexpected getter throw');
        },
      });
      assert.deepEqual(omitControlledDialogProps(cleanWithExplosive), {
        id: 'clean-with-explosive',
      });
    });

    it('sanitizes subcomponent props by stripping data-slot and prototype keys and guarding hostile inputs', () => {
      const parsed = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","data-testid":"sub-ok","aria-live":"polite"}'
      ) as Record<string, unknown>;

      const sanitized = omitControlledDialogSubcomponentProps(parsed);
      assert.deepEqual(sanitized, {
        'data-testid': 'sub-ok',
        'aria-live': 'polite',
      });
      assert.equal(Object.getPrototypeOf(sanitized), Object.prototype);
      assert.equal(Object.hasOwn(sanitized, 'data-slot'), false);
      assert.equal(Object.hasOwn(sanitized, '__proto__'), false);
      assert.equal(Object.hasOwn(sanitized, 'constructor'), false);
      assert.equal(Object.hasOwn(sanitized, 'prototype'), false);

      assert.deepEqual(omitControlledDialogSubcomponentProps(null), {});
      assert.deepEqual(omitControlledDialogSubcomponentProps(undefined), {});
      assert.deepEqual(
        omitControlledDialogSubcomponentProps(
          makeRevokedProxy({ 'data-slot': 'spoof', id: 'x' })
        ),
        {}
      );
    });
  });

  describe('SSR markup, controlled prop precedence, ARIA/ID normalization, and DialogClose type normalization', () => {
    it('enforces controlled prop precedence and strips prototype keys across Dialog and all subcomponents', () => {
      const spoofDialog = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","role":"alert","aria-modal":"false","closedby":"any","closedBy":"any","data-slot":"spoof-dialog","id":"kept-dialog","data-testid":"kept-dialog-tid"}'
      ) as Partial<DialogProps>;

      const spoofSub = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof-sub","data-testid":"kept-sub"}'
      ) as Record<string, unknown>;

      const html = renderToStaticMarkup(
        React.createElement(
          Dialog,
          {
            open: true,
            onOpenChange: () => {},
            dismissible: false,
            ...spoofDialog,
          },
          React.createElement(
            DialogHeader,
            spoofSub as React.ComponentProps<'div'>,
            React.createElement(
              DialogTitle,
              spoofSub as React.ComponentProps<'h2'>,
              'Locked dialog'
            ),
            React.createElement(
              DialogDescription,
              spoofSub as React.ComponentProps<'p'>,
              'Review details'
            )
          ),
          React.createElement(
            DialogFooter,
            spoofSub as React.ComponentProps<'div'>,
            React.createElement(
              DialogClose,
              {
                ...(spoofSub as React.ComponentProps<'button'>),
                'aria-label': 'Close dialog',
              },
              'X'
            )
          )
        )
      );

      assert.match(html, /^<dialog\b/);
      assert.doesNotMatch(html, /^<dialog\b[^>]*\bopen(?=[=\s>])/i);
      assert.doesNotMatch(html, /\brole=/i);
      assert.doesNotMatch(html, /\baria-modal=/i);
      assert.doesNotMatch(html, /\bclosedby="any"/i);
      assert.match(html, /\bclosedby="none"/);
      assert.doesNotMatch(html, /\bdata-slot="spoof-/);
      assert.doesNotMatch(html, /\bconstructor=/i);
      assert.doesNotMatch(html, /\bprototype=/i);
      assert.doesNotMatch(html, /polluted/);
      assert.match(html, /\bid="kept-dialog"/);
      assert.match(html, /\bdata-testid="kept-dialog-tid"/);
      assert.match(html, /\bdata-testid="kept-sub"/);
      assert.match(html, /\bdata-slot="dialog"/);
      assert.match(html, /\bdata-slot="dialog-header"/);
      assert.match(html, /\bdata-slot="dialog-title"/);
      assert.match(html, /\bdata-slot="dialog-description"/);
      assert.match(html, /\bdata-slot="dialog-footer"/);
      assert.match(html, /\bdata-slot="dialog-close"/);
      assert.match(html, /\btype="button"/);
    });

    it('normalizes whitespace-only aria-label, aria-labelledby, and DialogTitle/DialogDescription ids', () => {
      // Whitespace-only aria-label must be omitted and must fall back to titleId.
      const blankAriaHtml = renderToStaticMarkup(
        React.createElement(
          Dialog,
          {
            open: true,
            onOpenChange: () => {},
            'aria-label': '   ',
          },
          React.createElement(
            DialogHeader,
            null,
            React.createElement(DialogTitle, { id: '   ' }, 'Confirm'),
            React.createElement(DialogDescription, { id: '   ' }, 'Details')
          )
        )
      );

      assert.doesNotMatch(blankAriaHtml, /\baria-label=/);
      const labelledByMatch = blankAriaHtml.match(
        /\baria-labelledby="([^"]+)"/
      );
      assert.ok(
        labelledByMatch?.[1],
        'Whitespace-only aria-label must still wire aria-labelledby={titleId}'
      );
      assert.ok(
        blankAriaHtml.includes(`id="${labelledByMatch[1]}"`),
        'Whitespace-only DialogTitle id must fall back to context titleId'
      );
      const descIdMatch = blankAriaHtml.match(
        /<p\b[^>]*\bid="([^"]+)"[^>]*\bdata-slot="dialog-description"/
      );
      assert.ok(
        descIdMatch?.[1] && descIdMatch[1].trim().length > 0,
        'Whitespace-only DialogDescription id must fall back to context descriptionId'
      );

      // Whitespace-only aria-labelledby also falls back to titleId.
      const blankLabelledByHtml = renderToStaticMarkup(
        React.createElement(
          Dialog,
          {
            open: true,
            onOpenChange: () => {},
            'aria-labelledby': '   ',
          },
          React.createElement(DialogTitle, null, 'Confirm')
        )
      );
      const fallbackLabelledBy = blankLabelledByHtml.match(
        /\baria-labelledby="([^"]+)"/
      );
      assert.ok(
        fallbackLabelledBy?.[1] && fallbackLabelledBy[1].trim().length > 0
      );
      assert.ok(blankLabelledByHtml.includes(`id="${fallbackLabelledBy[1]}"`));

      // Trimmed non-empty aria-label suppresses default titleId aria-labelledby when aria-labelledby is blank.
      const explicitAriaHtml = renderToStaticMarkup(
        React.createElement(
          Dialog,
          {
            open: true,
            onOpenChange: () => {},
            'aria-label': '  Delete item  ',
            'aria-labelledby': '   ',
          },
          React.createElement(
            DialogTitle,
            { id: '  custom-dialog-title  ' },
            'Delete'
          ),
          React.createElement(
            DialogDescription,
            { id: '  custom-dialog-desc  ' },
            'Permanent action'
          )
        )
      );
      assert.match(explicitAriaHtml, /\baria-label="Delete item"/);
      assert.doesNotMatch(explicitAriaHtml, /\baria-labelledby=/);
      assert.match(explicitAriaHtml, /\bid="custom-dialog-title"/);
      assert.match(explicitAriaHtml, /\bid="custom-dialog-desc"/);

      // Standalone DialogTitle / DialogDescription omit blank id attribute.
      const standaloneTitleHtml = renderToStaticMarkup(
        React.createElement(DialogTitle, { id: '   ' }, 'Standalone')
      );
      assert.doesNotMatch(standaloneTitleHtml, /\bid=/);
      const standaloneDescHtml = renderToStaticMarkup(
        React.createElement(DialogDescription, { id: '   ' }, 'Standalone')
      );
      assert.doesNotMatch(standaloneDescHtml, /\bid=/);
    });

    it('normalizes DialogClose type to button for empty, whitespace, non-string, or invalid runtime values', () => {
      const invalidTypes: unknown[] = [
        undefined,
        null,
        '',
        '   ',
        123,
        true,
        {},
        [],
        'invalid',
        'toString',
        '__proto__',
      ];

      for (const badType of invalidTypes) {
        const html = renderToStaticMarkup(
          React.createElement(
            DialogClose,
            {
              type: badType as React.ComponentProps<'button'>['type'],
              'aria-label': 'Close',
            },
            'X'
          )
        );
        assert.match(
          html,
          /\btype="button"/,
          `Expected type=${String(badType)} to normalize to type="button"`
        );
      }

      for (const [rawType, expected] of [
        ['button', 'button'],
        ['submit', 'submit'],
        ['reset', 'reset'],
        ['  submit  ', 'submit'],
      ] as const) {
        const html = renderToStaticMarkup(
          React.createElement(
            DialogClose,
            {
              type: rawType as React.ComponentProps<'button'>['type'],
              'aria-label': 'Close',
            },
            'X'
          )
        );
        assert.match(html, new RegExp(`\\btype="${expected}"`));
      }
    });
  });

  describe('invokeDialogCloseClick isolation and error reporting', () => {
    it('invokes onClick then onClose unless defaultPrevented === true', () => {
      const order: string[] = [];
      const event = {
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
      };

      const closed = invokeDialogCloseClick(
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
      const preventedResult = invokeDialogCloseClick(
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
      const truthyResult = invokeDialogCloseClick(
        { defaultPrevented: 1 },
        undefined,
        () => {
          closedTruthy += 1;
        }
      );
      assert.equal(truthyResult, true);
      assert.equal(closedTruthy, 1);
    });

    it('reports throwing onClick via reportError and still closes when defaultPrevented is false', () => {
      const boom = new Error('dialog close onClick crashed');
      const reported: Array<{ self: unknown; err: unknown }> = [];
      const consoleCalls: unknown[] = [];
      let closeCount = 0;

      withGlobalDescriptors(
        {
          reportError: {
            configurable: true,
            writable: true,
            value(this: unknown, err: unknown) {
              reported.push({ self: this, err });
            },
          },
          console: {
            configurable: true,
            writable: true,
            value: {
              error(err: unknown) {
                consoleCalls.push(err);
              },
            },
          },
        },
        () => {
          assert.doesNotThrow(() => {
            const result = invokeDialogCloseClick(
              { defaultPrevented: false },
              () => {
                throw boom;
              },
              () => {
                closeCount += 1;
              }
            );
            assert.equal(result, true);
          });
        }
      );

      assert.equal(closeCount, 1);
      assert.equal(reported.length, 1);
      assert.equal(reported[0]?.self, globalThis);
      assert.equal(reported[0]?.err, boom);
      assert.equal(consoleCalls.length, 0);
    });

    it('reports throwing onClick after preventDefault() while still honoring defaultPrevented === true', () => {
      const boom = new Error('boom after preventDefault');
      const reported: unknown[] = [];
      let closeCount = 0;

      const event = {
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
      };

      withGlobalDescriptors(
        {
          reportError: {
            configurable: true,
            writable: true,
            value(err: unknown) {
              reported.push(err);
            },
          },
        },
        () => {
          assert.doesNotThrow(() => {
            const result = invokeDialogCloseClick(
              event,
              (ev) => {
                ev.preventDefault();
                throw boom;
              },
              () => {
                closeCount += 1;
              }
            );
            assert.equal(result, false);
          });
        }
      );

      assert.equal(closeCount, 0);
      assert.deepEqual(reported, [boom]);
    });

    it('falls back to console.error when reportError is missing or throws, and survives double-throw and hostile inputs', () => {
      const boom = new Error('consumer close throw');

      // Missing reportError falls back to console.error with console receiver.
      const fallbackCalls: Array<{ self: unknown; err: unknown }> = [];
      const mockConsole = {
        error(this: unknown, err: unknown) {
          fallbackCalls.push({ self: this, err });
        },
      };
      let closeCountMissing = 0;

      withGlobalDescriptors(
        {
          reportError: 'delete',
          console: {
            configurable: true,
            writable: true,
            value: mockConsole,
          },
        },
        () => {
          const result = invokeDialogCloseClick(
            { defaultPrevented: false },
            () => {
              throw boom;
            },
            () => {
              closeCountMissing += 1;
            }
          );
          assert.equal(result, true);
        }
      );
      assert.equal(closeCountMissing, 1);
      assert.equal(fallbackCalls.length, 1);
      assert.equal(fallbackCalls[0]?.self, mockConsole);
      assert.equal(fallbackCalls[0]?.err, boom);

      // Throwing reportError and throwing console.error still invoke onClose without throwing.
      let closeCountDouble = 0;
      let reportAttempts = 0;
      let consoleAttempts = 0;
      withGlobalDescriptors(
        {
          reportError: {
            configurable: true,
            writable: true,
            value() {
              reportAttempts += 1;
              throw new Error('reportError exploded');
            },
          },
          console: {
            configurable: true,
            writable: true,
            value: Object.freeze({
              error() {
                consoleAttempts += 1;
                throw new Error('console.error exploded');
              },
            }),
          },
        },
        () => {
          assert.doesNotThrow(() => {
            const result = invokeDialogCloseClick(
              { defaultPrevented: false },
              () => {
                throw boom;
              },
              () => {
                closeCountDouble += 1;
              }
            );
            assert.equal(result, true);
          });
        }
      );
      assert.equal(reportAttempts, 1);
      assert.equal(consoleAttempts, 1);
      assert.equal(closeCountDouble, 1);

      // Throwing reportError getter and missing console still invoke onClose safely.
      let closeCountHostileGlobals = 0;
      withGlobalDescriptors(
        {
          reportError: {
            configurable: true,
            get() {
              throw new Error('reportError getter denied');
            },
          },
          console: 'delete',
        },
        () => {
          assert.doesNotThrow(() => {
            const result = invokeDialogCloseClick(
              { defaultPrevented: false },
              () => {
                throw boom;
              },
              () => {
                closeCountHostileGlobals += 1;
              }
            );
            assert.equal(result, true);
          });
        }
      );
      assert.equal(closeCountHostileGlobals, 1);

      // Throwing defaultPrevented getter, revoked proxy event, non-function onClick, and throwing onClose.
      const hostileEvent = {};
      Object.defineProperty(hostileEvent, 'defaultPrevented', {
        get() {
          throw new Error('defaultPrevented getter threw');
        },
      });
      let closedOnHostile = 0;
      assert.doesNotThrow(() => {
        assert.equal(
          invokeDialogCloseClick(hostileEvent, undefined, () => {
            closedOnHostile += 1;
          }),
          true
        );
      });
      assert.equal(closedOnHostile, 1);

      assert.doesNotThrow(() => {
        assert.equal(
          invokeDialogCloseClick(
            makeRevokedProxy({ defaultPrevented: false }),
            undefined,
            () => {}
          ),
          true
        );
        assert.equal(
          invokeDialogCloseClick(
            { defaultPrevented: false },
            'not-a-fn' as unknown as () => void,
            () => {}
          ),
          true
        );
        assert.equal(
          invokeDialogCloseClick({ defaultPrevented: false }, undefined, () => {
            throw new Error('onClose exploded');
          }),
          false
        );
        assert.equal(invokeDialogCloseClick(null, undefined, undefined), false);
      });
    });
  });

  describe('caller ref forwarding safety (mergeDialogRefs and Dialog ref prop)', () => {
    it('synchronizes dialogRef with callback and mutable object caller refs on attach and detach', () => {
      const dialogRef: React.RefObject<HTMLDialogElement | null> = {
        current: null,
      };
      const seen: Array<HTMLDialogElement | null> = [];
      const fakeDialog = { tagName: 'DIALOG' } as unknown as HTMLDialogElement;

      const mergedCallback = mergeDialogRefs(dialogRef, (node) => {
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
      const mergedObj = mergeDialogRefs(dialogRef, callerObjRef);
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

      const merged = mergeDialogRefs(dialogRef, () => () => {
        cleanedUp += 1;
      });
      const cleanup = merged(fakeDialog);
      assert.equal(dialogRef.current, fakeDialog);
      assert.equal(typeof cleanup, 'function');

      (cleanup as () => void)();
      assert.equal(dialogRef.current, null);
      assert.equal(cleanedUp, 1);

      const mergedThrowingCleanup = mergeDialogRefs(dialogRef, () => () => {
        throw new Error('cleanup boom');
      });
      const throwingCleanup = mergedThrowingCleanup(fakeDialog);
      assert.equal(dialogRef.current, fakeDialog);
      assert.equal(typeof throwingCleanup, 'function');
      assert.doesNotThrow(() => {
        (throwingCleanup as () => void)();
      });
      assert.equal(dialogRef.current, null);

      const mergedDetachReturn = mergeDialogRefs(dialogRef, (() =>
        () => {}) as unknown as React.Ref<HTMLDialogElement>);
      assert.equal(mergedDetachReturn(null), undefined);
    });

    it('isolates frozen, read-only, non-extensible, revoked, and throwing caller refs while keeping dialogRef authoritative', () => {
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
        const merged = mergeDialogRefs(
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

      // Hostile internal dialogRef does not crash and still forwards to callerRef.
      const callerObjRef: React.RefObject<HTMLDialogElement | null> = {
        current: null,
      };
      const frozenInternal = Object.freeze({ current: null });
      const mergedWithHostileInternal = mergeDialogRefs(
        frozenInternal as React.RefObject<HTMLDialogElement | null>,
        callerObjRef
      );
      assert.doesNotThrow(() => {
        mergedWithHostileInternal(fakeDialog);
      });
      assert.equal(callerObjRef.current, fakeDialog);

      // Dialog accepts caller ref in SSR without throwing.
      const ssrRef: React.RefObject<HTMLDialogElement | null> = {
        current: null,
      };
      const html = renderToStaticMarkup(
        React.createElement(
          Dialog,
          { open: true, onOpenChange: () => {}, ref: ssrRef },
          React.createElement(DialogTitle, null, 'Ref forwarded')
        )
      );
      assert.match(html, /^<dialog\b/);
      assert.match(html, /\bdata-slot="dialog"/);
    });
  });
});
