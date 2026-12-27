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
  DropdownMenuTrigger,
  invokeDropdownMenuItemClick,
  invokeDropdownMenuLinkClick,
  invokeDropdownMenuTriggerKeyDown,
  invokeDropdownMenuTriggerPointerDown,
  omitLowercasePopoverTarget,
  reportConsumerHandlerError,
  type DropdownMenuTriggerProps,
} from '../dropdown-menu';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPONENT_PATH = join(HERE, '..', 'dropdown-menu.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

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

describe('DropdownMenu Wave 178 error reporting and popoverTargetAction stripping (DOS/Rate#5769)', () => {
  describe('source hygiene invariants', () => {
    it('contains zero Unicode em-dashes, en-dashes, HTML dash entities, or slash-ten rating strings', () => {
      const slashTenPattern = new RegExp(`/${'10'}`);
      for (const filePath of [COMPONENT_PATH, TEST_PATH]) {
        const src = readFileSync(filePath, 'utf8');
        assert.equal(
          /[\u2013\u2014]|&[mn]dash;/i.test(src),
          false,
          `${filePath} must contain zero em-dashes, en-dashes, or HTML dash entities`
        );
        assert.equal(
          slashTenPattern.test(src),
          false,
          `${filePath} must contain zero slash-ten strings`
        );
      }
    });
  });

  describe('reportConsumerHandlerError', () => {
    it('calls globalThis.reportError with globalThis receiver and does not invoke console.error when reportError succeeds', () => {
      const reported: Array<{ self: unknown; arg: unknown }> = [];
      const consoleCalls: unknown[] = [];

      withGlobalDescriptors(
        {
          reportError: {
            configurable: true,
            writable: true,
            value(this: unknown, err: unknown) {
              reported.push({ self: this, arg: err });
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
          const boom = new Error('consumer failed');
          reportConsumerHandlerError(boom);
          reportConsumerHandlerError('string-reason');
          reportConsumerHandlerError(null);
          reportConsumerHandlerError(undefined);

          assert.equal(reported.length, 4);
          assert.equal(reported[0]?.self, globalThis);
          assert.equal(reported[0]?.arg, boom);
          assert.equal(reported[1]?.arg, 'string-reason');
          assert.equal(reported[2]?.arg, null);
          assert.equal(reported[3]?.arg, undefined);
          assert.equal(consoleCalls.length, 0);
        }
      );
    });

    it('falls back to console.error with console receiver when globalThis.reportError is missing or non-function', () => {
      for (const override of [
        'delete' as const,
        { configurable: true, writable: true, value: undefined },
        { configurable: true, writable: true, value: null },
        { configurable: true, writable: true, value: 'not-a-fn' },
      ]) {
        const consoleCalls: Array<{ self: unknown; arg: unknown }> = [];
        const mockConsole = {
          error(this: unknown, err: unknown) {
            consoleCalls.push({ self: this, arg: err });
          },
        };

        withGlobalDescriptors(
          {
            reportError: override,
            console: {
              configurable: true,
              writable: true,
              value: mockConsole,
            },
          },
          () => {
            const boom = new Error('fallback error');
            reportConsumerHandlerError(boom);
            assert.equal(consoleCalls.length, 1);
            assert.equal(consoleCalls[0]?.self, mockConsole);
            assert.equal(consoleCalls[0]?.arg, boom);
          }
        );
      }
    });

    it('falls back to console.error when globalThis.reportError throws or its getter throws', () => {
      const boom = new Error('original callback error');

      // Throwing reportError function
      const consoleCalls1: unknown[] = [];
      let reportErrorInvoked = false;
      withGlobalDescriptors(
        {
          reportError: {
            configurable: true,
            writable: true,
            value() {
              reportErrorInvoked = true;
              throw new Error('reportError exploded');
            },
          },
          console: {
            configurable: true,
            writable: true,
            value: {
              error(err: unknown) {
                consoleCalls1.push(err);
              },
            },
          },
        },
        () => {
          assert.doesNotThrow(() => reportConsumerHandlerError(boom));
          assert.equal(reportErrorInvoked, true);
          assert.deepEqual(consoleCalls1, [boom]);
        }
      );

      // Throwing reportError getter
      const consoleCalls2: unknown[] = [];
      withGlobalDescriptors(
        {
          reportError: {
            configurable: true,
            get() {
              throw new Error('reportError getter denied');
            },
          },
          console: {
            configurable: true,
            writable: true,
            value: {
              error(err: unknown) {
                consoleCalls2.push(err);
              },
            },
          },
        },
        () => {
          assert.doesNotThrow(() => reportConsumerHandlerError(boom));
          assert.deepEqual(consoleCalls2, [boom]);
        }
      );
    });

    it('isolates double-throw, frozen console, missing console, and hostile getters without throwing', () => {
      const boom = new Error('callback boom');

      // Both reportError and console.error throw.
      let reportAttempts = 0;
      let consoleAttempts = 0;
      withGlobalDescriptors(
        {
          reportError: {
            configurable: true,
            writable: true,
            value() {
              reportAttempts += 1;
              throw new Error('reportError throw');
            },
          },
          console: {
            configurable: true,
            writable: true,
            value: Object.freeze({
              error() {
                consoleAttempts += 1;
                throw new Error('console.error throw');
              },
            }),
          },
        },
        () => {
          assert.doesNotThrow(() => reportConsumerHandlerError(boom));
          assert.equal(reportAttempts, 1);
          assert.equal(consoleAttempts, 1);
        }
      );

      // Missing console / null console / frozen console without error method / throwing console getter.
      const hostileConsole = {};
      Object.defineProperty(hostileConsole, 'error', {
        get() {
          throw new Error('console.error getter denied');
        },
      });

      const consoleCases: Array<PropertyDescriptor | 'delete'> = [
        'delete',
        { configurable: true, writable: true, value: undefined },
        { configurable: true, writable: true, value: null },
        { configurable: true, writable: true, value: 42 },
        { configurable: true, writable: true, value: Object.freeze({}) },
        {
          configurable: true,
          writable: true,
          value: Object.freeze({ error: 'not-a-fn' }),
        },
        { configurable: true, writable: true, value: hostileConsole },
        {
          configurable: true,
          get() {
            throw new Error('console getter denied');
          },
        },
      ];

      for (const consoleSpec of consoleCases) {
        withGlobalDescriptors(
          {
            reportError: 'delete',
            console: consoleSpec,
          },
          () => {
            assert.doesNotThrow(() => reportConsumerHandlerError(boom));
          }
        );
      }
    });
  });

  describe('DropdownMenu callback error reporting and isolation', () => {
    it('reports Trigger onPointerDown throws via reportError and console.error fallback while still updating refs', () => {
      const boom = new Error('trigger pointerdown boom');

      // Primary path: globalThis.reportError
      const reported: unknown[] = [];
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
          const pointerOpenRef = { current: false };
          const focusOnOpenRef = {
            current: 'first' as 'first' | 'last' | null,
          };
          assert.doesNotThrow(() => {
            invokeDropdownMenuTriggerPointerDown({
              event: { type: 'pointerdown' },
              onPointerDown() {
                throw boom;
              },
              focusOnOpenRef,
              pointerOpenRef,
            });
          });
          assert.deepEqual(reported, [boom]);
          assert.equal(pointerOpenRef.current, true);
          assert.equal(focusOnOpenRef.current, null);
        }
      );

      // Fallback path: console.error when reportError is absent
      const logged: unknown[] = [];
      withGlobalDescriptors(
        {
          reportError: 'delete',
          console: {
            configurable: true,
            writable: true,
            value: {
              error(err: unknown) {
                logged.push(err);
              },
            },
          },
        },
        () => {
          const pointerOpenRef = { current: false };
          const focusOnOpenRef = { current: 'last' as 'first' | 'last' | null };
          assert.doesNotThrow(() => {
            invokeDropdownMenuTriggerPointerDown({
              event: { type: 'pointerdown' },
              onPointerDown() {
                throw boom;
              },
              focusOnOpenRef,
              pointerOpenRef,
            });
          });
          assert.deepEqual(logged, [boom]);
          assert.equal(pointerOpenRef.current, true);
          assert.equal(focusOnOpenRef.current, null);
        }
      );
    });

    it('reports Trigger onKeyDown throws and completes ArrowDown opening even under double-throw reporting', () => {
      const boom = new Error('trigger keydown boom');
      const reported: unknown[] = [];
      const logged: unknown[] = [];

      withGlobalDescriptors(
        {
          reportError: {
            configurable: true,
            writable: true,
            value(err: unknown) {
              reported.push(err);
              throw new Error('reportError failed');
            },
          },
          console: {
            configurable: true,
            writable: true,
            value: {
              error(err: unknown) {
                logged.push(err);
                throw new Error('console.error failed');
              },
            },
          },
        },
        () => {
          const showCalls: unknown[][] = [];
          const trigger = { tagName: 'BUTTON' } as unknown as HTMLElement;
          const content = {
            matches: () => false,
            showPopover(...args: unknown[]) {
              showCalls.push(args);
            },
          } as unknown as HTMLElement;
          const focusOnOpenRef = { current: null as 'first' | 'last' | null };
          const pointerOpenRef = { current: true };

          assert.doesNotThrow(() => {
            invokeDropdownMenuTriggerKeyDown({
              event: {
                key: 'ArrowDown',
                defaultPrevented: false,
                preventDefault() {},
              },
              onKeyDown() {
                throw boom;
              },
              content,
              menu: null,
              trigger,
              focusOnOpenRef,
              pointerOpenRef,
            });
          });

          assert.deepEqual(reported, [boom]);
          assert.deepEqual(logged, [boom]);
          assert.equal(showCalls.length, 1);
          assert.deepEqual(showCalls[0], [{ source: trigger }]);
          assert.equal(focusOnOpenRef.current, 'first');
          assert.equal(pointerOpenRef.current, false);
        }
      );
    });

    it('reports DropdownMenuItem onSelect and onClick throws in order and still closes the menu with focus restore', () => {
      const selectErr = new Error('item onSelect boom');
      const clickErr = new Error('item onClick boom');
      const reported: unknown[] = [];
      const closeArgs: Array<boolean | undefined> = [];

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
          const closed = invokeDropdownMenuItemClick({
            event: { defaultPrevented: false },
            onSelect() {
              throw selectErr;
            },
            onClick() {
              throw clickErr;
            },
            closeOnSelect: true,
            closeMenu(restoreFocus) {
              closeArgs.push(restoreFocus);
            },
          });

          assert.equal(closed, true);
          assert.deepEqual(reported, [selectErr, clickErr]);
          assert.deepEqual(closeArgs, [true]);
        }
      );

      // Double-throw reporter still lets closeMenu(true) run.
      const doubleCloseArgs: Array<boolean | undefined> = [];
      withGlobalDescriptors(
        {
          reportError: {
            configurable: true,
            writable: true,
            value() {
              throw new Error('reportError boom');
            },
          },
          console: {
            configurable: true,
            writable: true,
            value: {
              error() {
                throw new Error('console.error boom');
              },
            },
          },
        },
        () => {
          assert.doesNotThrow(() => {
            const closed = invokeDropdownMenuItemClick({
              event: { defaultPrevented: false },
              onSelect() {
                throw selectErr;
              },
              onClick() {
                throw clickErr;
              },
              closeOnSelect: true,
              closeMenu(restoreFocus) {
                doubleCloseArgs.push(restoreFocus);
              },
            });
            assert.equal(closed, true);
          });
          assert.deepEqual(doubleCloseArgs, [true]);
        }
      );
    });

    it('reports DropdownMenuLink onClick throws via reportError and console.error fallback and still closes without focus restore', () => {
      const linkErr = new Error('link onClick boom');
      const reported: unknown[] = [];
      const closeArgs: Array<boolean | undefined> = [];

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
          const closed = invokeDropdownMenuLinkClick({
            event: { defaultPrevented: false },
            onClick() {
              throw linkErr;
            },
            closeOnSelect: true,
            closeMenu(restoreFocus) {
              closeArgs.push(restoreFocus);
            },
          });

          assert.equal(closed, true);
          assert.deepEqual(reported, [linkErr]);
          assert.deepEqual(closeArgs, [false]);
        }
      );

      // Console fallback + double-throw isolation
      const logged: unknown[] = [];
      const fallbackCloseArgs: Array<boolean | undefined> = [];
      withGlobalDescriptors(
        {
          reportError: 'delete',
          console: {
            configurable: true,
            writable: true,
            value: {
              error(err: unknown) {
                logged.push(err);
                throw new Error('console.error failed');
              },
            },
          },
        },
        () => {
          assert.doesNotThrow(() => {
            const closed = invokeDropdownMenuLinkClick({
              event: { defaultPrevented: false },
              onClick() {
                throw linkErr;
              },
              closeOnSelect: true,
              closeMenu(restoreFocus) {
                fallbackCloseArgs.push(restoreFocus);
              },
            });
            assert.equal(closed, true);
          });
          assert.deepEqual(logged, [linkErr]);
          assert.deepEqual(fallbackCloseArgs, [false]);
        }
      );
    });
  });

  describe('omitLowercasePopoverTarget', () => {
    it('returns the exact input reference on the fast path when no blocked key is present', () => {
      const clean: Record<string, unknown> = {
        id: 'trigger-clean',
        'data-testid': 'clean-trigger',
        'aria-label': 'More actions',
        disabled: false,
      };
      assert.equal(omitLowercasePopoverTarget(clean), clean);
    });

    it('strips popovertarget and popovertargetaction in camelCase, lowercase, uppercase, and mixed-case without mutating input', () => {
      const input: Record<string, unknown> = {
        id: 'kept-id',
        'data-testid': 'kept-testid',
        popovertarget: 'spoof-lower',
        popoverTarget: 'spoof-camel',
        PopoverTarget: 'spoof-pascal',
        POPOVERTARGET: 'spoof-upper',
        popovertargetaction: 'hide',
        popoverTargetAction: 'show',
        PopoverTargetAction: 'hide',
        POPOVERTARGETACTION: 'show',
        pOpOvErTaRgEtAcTiOn: 'toggle',
      };

      const filtered = omitLowercasePopoverTarget(input);
      assert.notEqual(filtered, input);
      assert.deepEqual(filtered, {
        id: 'kept-id',
        'data-testid': 'kept-testid',
      });
      // Original object is untouched.
      assert.equal(input.popoverTargetAction, 'show');
      assert.equal(input.popovertargetaction, 'hide');
      assert.equal(input.popovertarget, 'spoof-lower');
    });

    it('strips each blocked key individually even when values are falsy or undefined', () => {
      const cases: Array<Record<string, unknown>> = [
        { popovertarget: '', id: 'a' },
        { popoverTarget: undefined, id: 'b' },
        { popovertargetaction: '', id: 'c' },
        { popoverTargetAction: undefined, id: 'd' },
        { PopoverTargetAction: false, id: 'e' },
        { POPOVERTARGETACTION: null, id: 'f' },
      ];

      for (const input of cases) {
        const filtered = omitLowercasePopoverTarget(input);
        assert.notEqual(filtered, input);
        assert.deepEqual(filtered, { id: input.id });
      }
    });

    it('handles null-prototype objects, throwing sibling getters, revoked proxies, and __proto__ safely', () => {
      const nullProto = Object.create(null) as Record<string, unknown>;
      nullProto.id = 'np-trigger';
      nullProto.popoverTargetAction = 'hide';
      nullProto.popovertarget = 'spoof';
      assert.deepEqual(omitLowercasePopoverTarget(nullProto), {
        id: 'np-trigger',
      });

      const hostile: Record<string, unknown> = {
        id: 'safe-prop',
        popoverTargetAction: 'hide',
      };
      Object.defineProperty(hostile, 'explosive', {
        enumerable: true,
        get() {
          throw new Error('getter exploded');
        },
      });
      assert.deepEqual(omitLowercasePopoverTarget(hostile), {
        id: 'safe-prop',
      });

      const revoked = makeRevokedProxy({
        id: 'revoked',
        popoverTargetAction: 'hide',
      });
      assert.deepEqual(omitLowercasePopoverTarget(revoked), {});

      const parsedWithProto = JSON.parse(
        '{"__proto__":{"polluted":true},"popoverTargetAction":"hide","popovertarget":"spoof","id":"safe"}'
      ) as Record<string, unknown>;
      const sanitized = omitLowercasePopoverTarget(parsedWithProto);
      assert.equal(Object.getPrototypeOf(sanitized), Object.prototype);
      assert.equal((sanitized as { polluted?: unknown }).polluted, undefined);
      assert.equal(sanitized.id, 'safe');
      assert.equal(Object.hasOwn(sanitized, 'popoverTargetAction'), false);
      assert.equal(Object.hasOwn(sanitized, 'popovertarget'), false);
    });
  });

  describe('DropdownMenuTrigger SSR popoverTargetAction stripping', () => {
    it('strips popoverTargetAction, popovertargetaction, and mixed-case variants in default trigger SSR output', () => {
      const spoofedTrigger = {
        popoverTargetAction: 'hide',
        popovertargetaction: 'show',
        PopoverTargetAction: 'hide',
        POPOVERTARGETACTION: 'show',
        popoverTarget: 'spoof-camel',
        popovertarget: 'spoof-lower',
        POPOVERTARGET: 'spoof-upper',
        'data-testid': 'kept-default-trigger',
      } as unknown as Partial<DropdownMenuTriggerProps>;

      const html = renderToStaticMarkup(
        React.createElement(
          DropdownMenu,
          null,
          React.createElement(DropdownMenuTrigger, spoofedTrigger, 'Actions'),
          React.createElement(
            DropdownMenuContent,
            null,
            React.createElement(DropdownMenuItem, null, 'Copy')
          )
        )
      );

      assert.doesNotMatch(html, /\bpopovertargetaction\b/i);
      assert.doesNotMatch(html, /spoof-/);
      assert.match(html, /\bdata-testid="kept-default-trigger"/);

      const contentIdMatch = html.match(
        /<div\b[^>]*\bid="(rate-menu-content-[^"]+)"[^>]*\bpopover="auto"/
      );
      assert.ok(
        contentIdMatch?.[1],
        'Expected canonical rate-menu-content-* id on DropdownMenuContent'
      );
      const popoverTargets = Array.from(
        html.matchAll(/\bpopovertarget="([^"]+)"/gi),
        (match) => match[1]
      );
      assert.deepEqual(popoverTargets, [contentIdMatch[1]]);
    });

    it('strips popoverTargetAction, popovertargetaction, and mixed-case variants in asChild trigger SSR output', () => {
      const spoofedAsChildTrigger = {
        asChild: true,
        popoverTargetAction: 'hide',
        popovertargetaction: 'show',
        PopoverTargetAction: 'hide',
        POPOVERTARGETACTION: 'show',
        popoverTarget: 'spoof-camel',
        popovertarget: 'spoof-lower',
        POPOVERTARGET: 'spoof-upper',
        'data-testid': 'kept-as-child-trigger',
      } as unknown as Partial<DropdownMenuTriggerProps>;

      const html = renderToStaticMarkup(
        React.createElement(
          DropdownMenu,
          null,
          React.createElement(
            DropdownMenuTrigger,
            spoofedAsChildTrigger,
            React.createElement(
              'button',
              { type: 'button', id: 'custom-as-child-178' },
              'Open menu'
            )
          ),
          React.createElement(
            DropdownMenuContent,
            null,
            React.createElement(DropdownMenuItem, null, 'Rename')
          )
        )
      );

      assert.doesNotMatch(html, /\bpopovertargetaction\b/i);
      assert.doesNotMatch(html, /spoof-/);
      assert.match(html, /\bid="custom-as-child-178"/);
      assert.match(html, /\bdata-testid="kept-as-child-trigger"/);

      const contentIdMatch = html.match(
        /<div\b[^>]*\bid="(rate-menu-content-[^"]+)"[^>]*\bpopover="auto"/
      );
      assert.ok(
        contentIdMatch?.[1],
        'Expected canonical rate-menu-content-* id on DropdownMenuContent'
      );
      const popoverTargets = Array.from(
        html.matchAll(/\bpopovertarget="([^"]+)"/gi),
        (match) => match[1]
      );
      assert.deepEqual(popoverTargets, [contentIdMatch[1]]);
    });
  });
});
