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
  handleDropdownMenuTriggerKeyDown,
  invokeDropdownMenuItemClick,
  invokeDropdownMenuLinkClick,
  invokeDropdownMenuTriggerKeyDown,
  invokeDropdownMenuTriggerPointerDown,
  openPopoverWithSource,
  type DropdownMenuContentProps,
  type DropdownMenuItemProps,
  type DropdownMenuLinkProps,
  type DropdownMenuProps,
  type DropdownMenuSeparatorProps,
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

describe('DropdownMenu Wave 175 anchor source, prop precedence, and callback isolation (DOS/Rate#5727)', () => {
  describe('openPopoverWithSource and keyboard opening anchor binding', () => {
    it('passes { source: trigger } to content.showPopover on ArrowDown and ArrowUp when trigger is object-like', () => {
      for (const key of ['ArrowDown', 'ArrowUp'] as const) {
        const calls: Array<{ self: unknown; args: unknown[] }> = [];
        let clickCalls = 0;

        const trigger = {
          tagName: 'BUTTON',
          click() {
            clickCalls += 1;
          },
        } as unknown as HTMLElement;

        const content = {
          matches: () => false,
          showPopover(...args: unknown[]) {
            calls.push({ self: this, args });
          },
        } as unknown as HTMLElement;

        const focusOnOpenRef = { current: null as 'first' | 'last' | null };
        const pointerOpenRef = { current: true };
        let prevented = false;

        handleDropdownMenuTriggerKeyDown({
          event: {
            key,
            preventDefault() {
              prevented = true;
            },
          },
          content,
          menu: null,
          trigger,
          focusOnOpenRef,
          pointerOpenRef,
        });

        assert.equal(prevented, true);
        assert.equal(pointerOpenRef.current, false);
        assert.equal(
          focusOnOpenRef.current,
          key === 'ArrowUp' ? 'last' : 'first'
        );
        assert.equal(calls.length, 1);
        assert.equal(calls[0]?.self, content);
        assert.equal(calls[0]?.args.length, 1);
        assert.deepEqual(calls[0]?.args[0], { source: trigger });
        assert.equal(clickCalls, 0);
      }
    });

    it('falls back to zero-arg showPopover() when showPopover({ source }) throws without calling trigger.click()', () => {
      const calls: Array<{ self: unknown; args: unknown[] }> = [];
      let clickCalls = 0;

      const trigger = {
        tagName: 'BUTTON',
        click() {
          clickCalls += 1;
        },
      } as unknown as HTMLElement;

      const content = {
        matches: () => false,
        showPopover(...args: unknown[]) {
          calls.push({ self: this, args });
          if (args.length > 0) {
            throw new TypeError('showPopover options unsupported');
          }
        },
      } as unknown as HTMLElement;

      const focusOnOpenRef = { current: null as 'first' | 'last' | null };
      const pointerOpenRef = { current: true };

      assert.doesNotThrow(() => {
        handleDropdownMenuTriggerKeyDown({
          event: { key: 'ArrowDown', preventDefault() {} },
          content,
          menu: null,
          trigger,
          focusOnOpenRef,
          pointerOpenRef,
        });
      });

      assert.equal(calls.length, 2);
      assert.equal(calls[0]?.self, content);
      assert.deepEqual(calls[0]?.args, [{ source: trigger }]);
      assert.equal(calls[1]?.self, content);
      assert.deepEqual(calls[1]?.args, []);
      assert.equal(clickCalls, 0);
    });

    it('falls back from showPopover({ source }) -> showPopover() -> trigger.click() when both showPopover attempts throw', () => {
      const showCalls: unknown[][] = [];
      const clickSelves: unknown[] = [];

      const trigger = {
        tagName: 'BUTTON',
        click() {
          clickSelves.push(this);
        },
      } as unknown as HTMLElement;

      const content = {
        matches: () => false,
        showPopover(...args: unknown[]) {
          showCalls.push(args);
          throw new Error('showPopover failed');
        },
      } as unknown as HTMLElement;

      const opened = openPopoverWithSource(content, trigger);
      assert.equal(opened, true);
      assert.equal(showCalls.length, 2);
      assert.deepEqual(showCalls[0], [{ source: trigger }]);
      assert.deepEqual(showCalls[1], []);
      assert.deepEqual(clickSelves, [trigger]);
    });

    it('calls zero-arg showPopover() directly when trigger is null or not object-like', () => {
      const nonObjectTriggers: unknown[] = [
        null,
        undefined,
        'trigger',
        123,
        true,
        () => {},
      ];

      for (const nonObjectTrigger of nonObjectTriggers) {
        const calls: Array<{ self: unknown; args: unknown[] }> = [];
        const content = {
          showPopover(...args: unknown[]) {
            calls.push({ self: this, args });
          },
        } as unknown as HTMLElement;

        const opened = openPopoverWithSource(
          content,
          nonObjectTrigger as HTMLElement | null
        );
        assert.equal(opened, true);
        assert.equal(calls.length, 1);
        assert.equal(calls[0]?.self, content);
        assert.deepEqual(calls[0]?.args, []);
      }
    });

    it('isolates missing showPopover, throwing showPopover getter, revoked proxies, and throwing trigger.click()', () => {
      let fallbackClickCount = 0;
      const okTrigger = {
        click() {
          fallbackClickCount += 1;
        },
      } as unknown as HTMLElement;

      // Null content falls back to trigger.click().
      assert.equal(openPopoverWithSource(null, okTrigger), true);
      assert.equal(fallbackClickCount, 1);

      // Content with throwing showPopover getter falls back to trigger.click().
      const throwingGetterContent = {};
      Object.defineProperty(throwingGetterContent, 'showPopover', {
        get() {
          throw new Error('getter denied');
        },
      });
      assert.equal(
        openPopoverWithSource(throwingGetterContent as HTMLElement, okTrigger),
        true
      );
      assert.equal(fallbackClickCount, 2);

      // Revoked content proxy falls back to trigger.click().
      assert.equal(
        openPopoverWithSource(
          makeRevokedProxy({}) as unknown as HTMLElement,
          okTrigger
        ),
        true
      );
      assert.equal(fallbackClickCount, 3);

      // Revoked trigger proxy that causes showPopover({ source }) to throw falls back to zero-arg showPopover().
      const revokedTrigger = makeRevokedProxy({}) as unknown as HTMLElement;
      const calls: unknown[][] = [];
      const inspectingContent = {
        showPopover(...args: unknown[]) {
          calls.push(args);
          const opts = args[0] as
            { source?: Record<string, unknown> } | undefined;
          if (opts?.source) {
            // Accessing property on revoked proxy throws TypeError.
            void opts.source.tagName;
          }
        },
      } as unknown as HTMLElement;
      assert.equal(
        openPopoverWithSource(inspectingContent, revokedTrigger),
        true
      );
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[1], []);

      // Throwing trigger.click() returns false without throwing.
      const throwingTrigger = {
        click() {
          throw new Error('click blocked');
        },
      } as unknown as HTMLElement;
      assert.doesNotThrow(() => {
        assert.equal(openPopoverWithSource(null, throwingTrigger), false);
      });
      assert.doesNotThrow(() => {
        assert.equal(openPopoverWithSource(null, revokedTrigger), false);
      });
    });
  });

  describe('prop spread precedence across DropdownMenu subcomponents', () => {
    it('prevents conflicting structural props in ...props from breaking DropdownMenu wiring in SSR markup', () => {
      const spoofedRoot = {
        'data-slot': 'spoof-root',
        'data-testid': 'kept-root',
      } as unknown as Partial<DropdownMenuProps>;

      const spoofedTrigger = {
        'data-slot': 'spoof-trigger',
        popoverTarget: 'spoof-target',
        popovertarget: 'spoof-lower-target',
        'aria-haspopup': 'listbox',
        'aria-expanded': true,
        'data-testid': 'kept-trigger',
      } as unknown as Partial<DropdownMenuTriggerProps>;

      const spoofedContent = {
        id: 'spoof-content-id',
        popover: 'manual',
        'data-slot': 'spoof-content',
        'data-align': 'spoof-align',
        'data-testid': 'kept-content',
      } as unknown as Partial<DropdownMenuContentProps>;

      const spoofedItem = {
        'data-slot': 'spoof-item',
        'data-testid': 'kept-item',
      } as unknown as Partial<DropdownMenuItemProps>;

      const spoofedLink = {
        'data-slot': 'spoof-link',
        'data-testid': 'kept-link',
      } as unknown as Partial<DropdownMenuLinkProps>;

      const spoofedSeparator = {
        'data-slot': 'spoof-separator',
        'aria-hidden': 'false',
        'data-testid': 'kept-separator',
      } as unknown as Partial<DropdownMenuSeparatorProps>;

      const html = renderToStaticMarkup(
        React.createElement(
          DropdownMenu,
          spoofedRoot,
          React.createElement(
            DropdownMenuTrigger,
            { ...spoofedTrigger, id: 'custom-trigger-175' },
            'Actions'
          ),
          React.createElement(
            DropdownMenuContent,
            { ...spoofedContent, align: 'end' },
            React.createElement(DropdownMenuItem, spoofedItem, 'Copy'),
            React.createElement(DropdownMenuSeparator, spoofedSeparator),
            React.createElement(
              DropdownMenuLink,
              { ...spoofedLink, href: '/export.csv' },
              'Export'
            )
          )
        )
      );

      // No spoofed values survive.
      assert.doesNotMatch(html, /spoof-/);
      assert.doesNotMatch(html, /\bpopover="manual"/);
      assert.doesNotMatch(html, /\baria-haspopup="listbox"/);
      assert.doesNotMatch(html, /\baria-expanded="true"/);

      // Canonical structural wiring is preserved.
      assert.match(html, /\bdata-slot="dropdown-menu"/);
      assert.match(html, /\bdata-slot="dropdown-menu-trigger"/);
      assert.match(html, /\bdata-slot="dropdown-menu-content"/);
      assert.match(html, /\bdata-slot="dropdown-menu-item"/);
      assert.match(html, /\bdata-slot="dropdown-menu-link"/);
      assert.match(html, /\bdata-slot="dropdown-menu-separator"/);
      assert.match(html, /\bpopover="auto"/);
      assert.match(html, /\bdata-align="end"/);
      assert.match(html, /\baria-haspopup="menu"/);
      assert.match(html, /\baria-expanded="false"/);
      assert.match(html, /<button\b[^>]*\bid="custom-trigger-175"/);
      assert.match(html, /<button\b[^>]*\btype="button"/);
      assert.match(html, /<a\b[^>]*\bhref="\/export\.csv"/);
      assert.match(html, /<hr\b[^>]*\baria-hidden="true"/);
      assert.match(html, /\baria-labelledby="custom-trigger-175"/);

      // Trigger popovertarget matches the generated content id exactly once.
      const contentIdMatch = html.match(
        /<div\b[^>]*\bid="(rate-menu-content-[^"]+)"[^>]*\bpopover="auto"/
      );
      assert.ok(
        contentIdMatch?.[1],
        'Expected canonical rate-menu-content-* id on DropdownMenuContent'
      );
      const popoverTargetValues = Array.from(
        html.matchAll(/\bpopovertarget="([^"]+)"/gi),
        (match) => match[1]
      );
      assert.deepEqual(popoverTargetValues, [contentIdMatch[1]]);

      // Non-conflicting consumer props remain intact.
      for (const testId of [
        'kept-root',
        'kept-trigger',
        'kept-content',
        'kept-item',
        'kept-link',
        'kept-separator',
      ]) {
        assert.ok(
          html.includes(`data-testid="${testId}"`),
          `Expected data-testid="${testId}" to be preserved`
        );
      }
    });

    it('preserves structural prop precedence on asChild variants and keeps explicit type and resolvedId behavior', () => {
      const spoofedAsChildTrigger = {
        asChild: true,
        'data-slot': 'spoof-slot',
        popoverTarget: 'spoof-target',
        popovertarget: 'spoof-lower',
        'aria-haspopup': 'dialog',
        'aria-expanded': true,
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
              { type: 'button', id: 'as-child-trigger-175' },
              'Open'
            )
          ),
          React.createElement(
            DropdownMenuContent,
            null,
            React.createElement(
              DropdownMenuItem,
              {
                asChild: true,
                ...({ 'data-slot': 'spoof-item' } as Record<string, string>),
              },
              React.createElement('button', { type: 'submit' }, 'Submit item')
            ),
            React.createElement(
              DropdownMenuItem,
              { type: 'submit' },
              'Explicit submit'
            ),
            React.createElement(
              DropdownMenuLink,
              {
                asChild: true,
                ...({ 'data-slot': 'spoof-link' } as Record<string, string>),
              },
              React.createElement('a', { href: '/as-child' }, 'Child link')
            )
          )
        )
      );

      assert.doesNotMatch(html, /spoof-/);
      assert.match(html, /\bdata-slot="dropdown-menu-trigger"/);
      assert.match(html, /\bdata-slot="dropdown-menu-item"/);
      assert.match(html, /\bdata-slot="dropdown-menu-link"/);
      assert.match(html, /\baria-haspopup="menu"/);
      assert.match(html, /\baria-expanded="false"/);
      assert.match(html, /\bid="as-child-trigger-175"/);
      assert.match(html, /\baria-labelledby="as-child-trigger-175"/);
      assert.match(
        html,
        /<button\b[^>]*\btype="submit"[^>]*>Explicit submit<\/button>/
      );
      assert.match(html, /<a\b[^>]*\bhref="\/as-child"/);
    });

    it('spreads props before managed structural attributes in dropdown-menu.tsx JSX', () => {
      const src = readFileSync(COMPONENT_PATH, 'utf8');

      const checks: Array<{
        fnName: string;
        spreadToken: string;
        managedTokens: string[];
      }> = [
        {
          fnName: 'function DropdownMenu(',
          spreadToken: '{...props}',
          managedTokens: ['data-slot="dropdown-menu"', 'className={cn('],
        },
        {
          fnName: 'function DropdownMenuTrigger(',
          spreadToken: '{...safeProps}',
          managedTokens: [
            'ref={mergedRef',
            'id={resolvedId}',
            'data-slot="dropdown-menu-trigger"',
            'popoverTarget={contentId}',
            'aria-haspopup="menu"',
            'aria-expanded={open}',
            'onPointerDown={handlePointerDown}',
            'onKeyDown={handleKeyDown}',
          ],
        },
        {
          fnName: 'function DropdownMenuContent(',
          spreadToken: '{...props}',
          managedTokens: [
            'ref={mergedRef}',
            'id={contentId}',
            'popover="auto"',
            'data-slot="dropdown-menu-content"',
            'data-align={align}',
            'className={cn(styles.panel',
            'onToggle={onToggle}',
          ],
        },
        {
          fnName: 'function DropdownMenuItem(',
          spreadToken: '{...props}',
          managedTokens: [
            'data-slot="dropdown-menu-item"',
            'className={baseClass}',
            'onClick={handleClick}',
          ],
        },
        {
          fnName: 'function DropdownMenuLink(',
          spreadToken: '{...props}',
          managedTokens: [
            'data-slot="dropdown-menu-link"',
            'className={baseClass}',
            'onClick={handleClick}',
          ],
        },
        {
          fnName: 'function DropdownMenuSeparator(',
          spreadToken: '{...props}',
          managedTokens: [
            'aria-hidden="true"',
            'data-slot="dropdown-menu-separator"',
            'className={cn(styles.separator',
          ],
        },
      ];

      for (const { fnName, spreadToken, managedTokens } of checks) {
        const start = src.indexOf(fnName);
        assert.ok(start !== -1, `dropdown-menu.tsx must define ${fnName}`);
        const nextFn = src.indexOf('\nfunction ', start + fnName.length);
        const body = src.slice(start, nextFn === -1 ? src.length : nextFn);

        // Verify every JSX return block inside the component places the spread before managed props.
        const returnSegments = body.split(/return\s*\(\r?\n/).slice(1);
        assert.ok(
          returnSegments.length > 0,
          `${fnName} must have at least one JSX return`
        );
        for (const segment of returnSegments) {
          const spreadIdx = segment.indexOf(spreadToken);
          assert.ok(
            spreadIdx !== -1,
            `${fnName} return block must spread ${spreadToken}`
          );
          for (const token of managedTokens) {
            const tokenIdx = segment.indexOf(token);
            assert.ok(
              tokenIdx > spreadIdx,
              `${fnName} must place ${token} after ${spreadToken}`
            );
          }
        }
      }
    });
  });

  describe('consumer callback isolation', () => {
    it('isolates throwing onPointerDown on trigger while updating pointer/focus refs', () => {
      const pointerOpenRef = { current: false };
      const focusOnOpenRef = { current: 'first' as 'first' | 'last' | null };
      let called = false;

      assert.doesNotThrow(() => {
        invokeDropdownMenuTriggerPointerDown({
          event: { type: 'pointerdown' },
          onPointerDown() {
            called = true;
            throw new Error('consumer onPointerDown boom');
          },
          focusOnOpenRef,
          pointerOpenRef,
        });
      });

      assert.equal(called, true);
      assert.equal(pointerOpenRef.current, true);
      assert.equal(focusOnOpenRef.current, null);

      // Non-function callback and frozen refs do not throw.
      assert.doesNotThrow(() => {
        invokeDropdownMenuTriggerPointerDown({
          event: { type: 'pointerdown' },
          onPointerDown: 'not-a-fn' as unknown as () => void,
          focusOnOpenRef: Object.freeze({ current: null }) as {
            current: 'first' | 'last' | null;
          },
          pointerOpenRef: Object.freeze({ current: false }) as {
            current: boolean;
          },
        });
      });
    });

    it('isolates throwing onKeyDown on trigger so handleDropdownMenuTriggerKeyDown still runs, while respecting event.defaultPrevented', () => {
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

      // Throwing onKeyDown WITHOUT preventDefault -> menu still opens with { source: trigger }.
      assert.doesNotThrow(() => {
        invokeDropdownMenuTriggerKeyDown({
          event: {
            key: 'ArrowDown',
            defaultPrevented: false,
            preventDefault() {},
          },
          onKeyDown() {
            throw new Error('consumer onKeyDown boom');
          },
          content,
          menu: null,
          trigger,
          focusOnOpenRef,
          pointerOpenRef,
        });
      });

      assert.equal(showCalls.length, 1);
      assert.deepEqual(showCalls[0], [{ source: trigger }]);
      assert.equal(focusOnOpenRef.current, 'first');
      assert.equal(pointerOpenRef.current, false);

      // Throwing onKeyDown AFTER calling preventDefault -> defaultPrevented === true is respected.
      const preventedEvent = {
        key: 'ArrowUp',
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
      };
      const focusRef2 = { current: null as 'first' | 'last' | null };
      const pointerRef2 = { current: true };

      assert.doesNotThrow(() => {
        invokeDropdownMenuTriggerKeyDown({
          event: preventedEvent,
          onKeyDown(ev) {
            ev.preventDefault();
            throw new Error('boom after preventDefault');
          },
          content,
          menu: null,
          trigger,
          focusOnOpenRef: focusRef2,
          pointerOpenRef: pointerRef2,
        });
      });

      assert.equal(showCalls.length, 1);
      assert.equal(focusRef2.current, null);
      assert.equal(pointerRef2.current, true);
    });

    it('isolates throwing onSelect and onClick on DropdownMenuItem while respecting event.defaultPrevented and closeOnSelect', () => {
      // Throwing onSelect still runs onClick and closeMenu(true).
      const order: string[] = [];
      const closeArgs: Array<boolean | undefined> = [];

      assert.doesNotThrow(() => {
        const closed = invokeDropdownMenuItemClick({
          event: { defaultPrevented: false },
          onSelect() {
            order.push('select');
            throw new Error('onSelect failed');
          },
          onClick() {
            order.push('click');
            throw new Error('onClick failed');
          },
          closeOnSelect: true,
          closeMenu(restoreFocus) {
            order.push('close');
            closeArgs.push(restoreFocus);
          },
        });
        assert.equal(closed, true);
      });

      assert.deepEqual(order, ['select', 'click', 'close']);
      assert.deepEqual(closeArgs, [true]);

      // Calling preventDefault() in onSelect before throwing prevents closeMenu.
      const preventedEvent = {
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
      };
      let closeCallsAfterPrevent = 0;
      let clickRanAfterPrevent = false;
      assert.doesNotThrow(() => {
        const closed = invokeDropdownMenuItemClick({
          event: preventedEvent,
          onSelect(ev) {
            ev.preventDefault();
            throw new Error('boom after prevent');
          },
          onClick() {
            clickRanAfterPrevent = true;
          },
          closeOnSelect: true,
          closeMenu() {
            closeCallsAfterPrevent += 1;
          },
        });
        assert.equal(closed, false);
      });
      assert.equal(clickRanAfterPrevent, true);
      assert.equal(closeCallsAfterPrevent, 0);

      // closeOnSelect: false does not close.
      let closeCallsDisabled = 0;
      assert.equal(
        invokeDropdownMenuItemClick({
          event: { defaultPrevented: false },
          closeOnSelect: false,
          closeMenu() {
            closeCallsDisabled += 1;
          },
        }),
        false
      );
      assert.equal(closeCallsDisabled, 0);

      // Throwing defaultPrevented getter, revoked proxy event, and throwing closeMenu never throw.
      const hostileEvent = {};
      Object.defineProperty(hostileEvent, 'defaultPrevented', {
        get() {
          throw new Error('getter boom');
        },
      });
      let hostileCloseCount = 0;
      assert.doesNotThrow(() => {
        assert.equal(
          invokeDropdownMenuItemClick({
            event: hostileEvent,
            closeMenu() {
              hostileCloseCount += 1;
            },
          }),
          true
        );
      });
      assert.equal(hostileCloseCount, 1);

      assert.doesNotThrow(() => {
        assert.equal(
          invokeDropdownMenuItemClick({
            event: makeRevokedProxy({ defaultPrevented: false }),
            closeMenu() {
              throw new Error('closeMenu failed');
            },
          }),
          false
        );
      });
    });

    it('isolates throwing onClick on DropdownMenuLink while respecting event.defaultPrevented and closeOnSelect', () => {
      const closeArgs: Array<boolean | undefined> = [];
      assert.doesNotThrow(() => {
        const closed = invokeDropdownMenuLinkClick({
          event: { defaultPrevented: false },
          onClick() {
            throw new Error('link onClick failed');
          },
          closeOnSelect: true,
          closeMenu(restoreFocus) {
            closeArgs.push(restoreFocus);
          },
        });
        assert.equal(closed, true);
      });
      assert.deepEqual(closeArgs, [false]);

      // Calling preventDefault() before throwing skips closeMenu.
      const preventedEvent = {
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
      };
      let closeCountAfterPrevent = 0;
      assert.doesNotThrow(() => {
        const closed = invokeDropdownMenuLinkClick({
          event: preventedEvent,
          onClick(ev) {
            ev.preventDefault();
            throw new Error('link boom after prevent');
          },
          closeOnSelect: true,
          closeMenu() {
            closeCountAfterPrevent += 1;
          },
        });
        assert.equal(closed, false);
      });
      assert.equal(closeCountAfterPrevent, 0);

      // closeOnSelect: false skips closeMenu.
      assert.equal(
        invokeDropdownMenuLinkClick({
          event: { defaultPrevented: false },
          closeOnSelect: false,
          closeMenu() {
            throw new Error('should not be called');
          },
        }),
        false
      );

      // Non-boolean truthy defaultPrevented does not block closing; throwing closeMenu is isolated.
      let truthyCloseCount = 0;
      assert.equal(
        invokeDropdownMenuLinkClick({
          event: { defaultPrevented: 1 },
          closeMenu() {
            truthyCloseCount += 1;
          },
        }),
        true
      );
      assert.equal(truthyCloseCount, 1);

      assert.doesNotThrow(() => {
        assert.equal(
          invokeDropdownMenuLinkClick({
            event: makeRevokedProxy({ defaultPrevented: false }),
            onClick: 'not-a-fn' as unknown as () => void,
            closeMenu() {
              throw new Error('close failed');
            },
          }),
          false
        );
      });
    });
  });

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
});
