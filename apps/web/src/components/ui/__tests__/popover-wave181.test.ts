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
  closePopoverElement,
  invokePopoverToggleHandler,
  mergeElementRefs,
  omitControlledPopoverContentProps,
  omitControlledPopoverProps,
  omitControlledPopoverTriggerProps,
  reportPopoverConsumerError,
  type PopoverAlign,
  type PopoverContentProps,
  type PopoverProps,
  type PopoverTriggerProps,
} from '../popover';

const HERE = dirname(fileURLToPath(import.meta.url));
const POPOVER_PATH = join(HERE, '..', 'popover.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

// Compile-time guards: PopoverTriggerProps and PopoverContentProps omit
// managed attributes while preserving React 19 ref forwarding.
type AssertTrue<T extends true> = T;
type _TriggerNoPopoverTarget = AssertTrue<
  'popoverTarget' extends keyof PopoverTriggerProps ? false : true
>;
type _TriggerNoPopoverTargetAction = AssertTrue<
  'popoverTargetAction' extends keyof PopoverTriggerProps ? false : true
>;
type _TriggerNoAriaExpanded = AssertTrue<
  'aria-expanded' extends keyof PopoverTriggerProps ? false : true
>;
type _TriggerNoAriaHasPopup = AssertTrue<
  'aria-haspopup' extends keyof PopoverTriggerProps ? false : true
>;
type _TriggerHasRef = AssertTrue<
  'ref' extends keyof PopoverTriggerProps ? true : false
>;
type _ContentNoId = AssertTrue<
  'id' extends keyof PopoverContentProps ? false : true
>;
type _ContentNoPopover = AssertTrue<
  'popover' extends keyof PopoverContentProps ? false : true
>;
type _ContentHasRef = AssertTrue<
  'ref' extends keyof PopoverContentProps ? true : false
>;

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
  readonly window?: PropertyDescriptor | 'delete';
  readonly CSS?: PropertyDescriptor | 'delete';
}

function withGlobalDescriptors(
  overrides: GlobalDescriptorOverrides,
  fn: () => void
): void {
  const saved = new Map<string, PropertyDescriptor | undefined>();

  for (const key of ['reportError', 'console', 'window', 'CSS'] as const) {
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

function createMockToggleElement(options?: {
  readonly contains?: (node: Node | null) => boolean;
  readonly matches?: (selector: string) => boolean;
  readonly hidePopover?: () => void;
}) {
  const style = {
    left: '',
    top: '',
    removeProperty(prop: string) {
      if (prop === 'left') this.left = '';
      if (prop === 'top') this.top = '';
      return '';
    },
  };
  const dataset: Record<string, string | undefined> = {};
  const listeners = new Map<string, Set<EventListener>>();

  return {
    style,
    dataset,
    offsetWidth: 200,
    offsetHeight: 120,
    getBoundingClientRect: () => ({
      top: 0,
      bottom: 120,
      left: 0,
      right: 200,
      width: 200,
      height: 120,
    }),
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
  };
}

describe('Popover Wave 181 hardening (DOS/Rate#5809)', () => {
  describe('static source hygiene and prop precedence guards', () => {
    it('contains zero em-dashes, en-dashes, HTML dash entities, hardcoded hex colors, or 10-point strings', () => {
      const tenScaleRe = new RegExp(`/${'10'}`);
      for (const filePath of [POPOVER_PATH, TEST_PATH]) {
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

      const popoverSrc = readFileSync(POPOVER_PATH, 'utf8');
      const popoverCode = stripComments(popoverSrc);
      assert.doesNotMatch(
        popoverCode,
        /#[0-9a-f]{3,8}/i,
        'popover.tsx must contain zero hardcoded hex colors'
      );
      assert.match(
        popoverCode,
        /FORBIDDEN_POPOVER_PROP_KEYS\s*=\s*new Set<string>\(\[[\s\S]*?'__proto__'[\s\S]*?'constructor'[\s\S]*?'prototype'[\s\S]*?\]\)/,
        'popover.tsx must strip __proto__, constructor, and prototype keys'
      );
      assert.doesNotMatch(
        popoverCode,
        /Object\.defineProperty\(next,\s*key,/,
        'popover.tsx must strip __proto__ instead of forwarding it via Object.defineProperty'
      );
    });

    it('spreads sanitized props before all managed attributes in Popover, PopoverTrigger, and PopoverContent', () => {
      const popoverSrc = readFileSync(POPOVER_PATH, 'utf8');

      // Popover
      const popoverFnStart = popoverSrc.indexOf('function Popover(');
      assert.ok(popoverFnStart !== -1);
      const triggerFnStart = popoverSrc.indexOf('function PopoverTrigger(');
      assert.ok(triggerFnStart > popoverFnStart);
      const popoverBody = popoverSrc.slice(popoverFnStart, triggerFnStart);
      assert.match(popoverBody, /omitControlledPopoverProps\(/);
      const popoverSpreadIdx = popoverBody.indexOf('{...safeProps}');
      assert.ok(popoverSpreadIdx !== -1);
      for (const token of [
        'data-slot="popover"',
        "className={cn('relative inline-block', className)}",
      ]) {
        assert.ok(
          popoverBody.indexOf(token) > popoverSpreadIdx,
          `Popover must place ${token} after {...safeProps}`
        );
      }

      // PopoverTrigger (<Slot> and <button> branches)
      const contentFnStart = popoverSrc.indexOf('function PopoverContent(');
      assert.ok(contentFnStart > triggerFnStart);
      const triggerBody = popoverSrc.slice(triggerFnStart, contentFnStart);
      assert.match(triggerBody, /omitControlledPopoverTriggerProps\(/);

      const slotMatch = triggerBody.match(/<Slot\b[\s\S]*?\{children\}/);
      assert.ok(slotMatch, 'PopoverTrigger must render <Slot> for asChild');
      const slotSpreadIdx = slotMatch[0].indexOf('{...safeProps}');
      assert.ok(slotSpreadIdx !== -1);
      for (const token of [
        'ref={mergedRef}',
        'data-slot="popover-trigger"',
        'popoverTarget={contentId}',
        'aria-expanded={open}',
        'className={className}',
      ]) {
        assert.ok(
          slotMatch[0].indexOf(token) > slotSpreadIdx,
          `PopoverTrigger <Slot> must place ${token} after {...safeProps}`
        );
      }

      const buttonMatch = triggerBody.match(/<button\b[\s\S]*?\{children\}/);
      assert.ok(buttonMatch, 'PopoverTrigger must render <button>');
      const buttonSpreadIdx = buttonMatch[0].indexOf('{...safeProps}');
      assert.ok(buttonSpreadIdx !== -1);
      for (const token of [
        'ref={mergedRef as React.RefCallback<HTMLButtonElement>}',
        'data-slot="popover-trigger"',
        'type={resolvedType}',
        'popoverTarget={contentId}',
        'aria-expanded={open}',
        'className={cn(',
      ]) {
        assert.ok(
          buttonMatch[0].indexOf(token) > buttonSpreadIdx,
          `PopoverTrigger <button> must place ${token} after {...safeProps}`
        );
      }

      // PopoverContent
      const contentBody = popoverSrc.slice(contentFnStart);
      assert.match(contentBody, /omitControlledPopoverContentProps\(/);
      const divMatch = contentBody.match(/<div\b[\s\S]*?\{children\}/);
      assert.ok(divMatch, 'PopoverContent must render <div>');
      const divSpreadIdx = divMatch[0].indexOf('{...safeProps}');
      assert.ok(divSpreadIdx !== -1);
      for (const token of [
        'ref={mergedRef}',
        'id={contentId}',
        'popover="auto"',
        'data-slot="popover-content"',
        'data-align={resolvedAlign}',
        'className={cn(styles.panel, className)}',
        'invokePopoverToggleHandler(onToggle, event)',
      ]) {
        assert.ok(
          divMatch[0].indexOf(token) > divSpreadIdx,
          `PopoverContent <div> must place ${token} after {...safeProps}`
        );
      }
    });
  });

  describe('prop sanitization helpers (omitControlledPopover*Props)', () => {
    it('omitControlledPopoverProps strips data-slot and prototype keys without mutating caller input', () => {
      const input = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","id":"ok-wrap","data-testid":"wrap-tid"}'
      ) as Record<string, unknown>;

      const sanitized = omitControlledPopoverProps(input);
      assert.notEqual(sanitized, input);
      assert.deepEqual(sanitized, {
        id: 'ok-wrap',
        'data-testid': 'wrap-tid',
      });
      assert.equal(Object.getPrototypeOf(sanitized), Object.prototype);
      assert.equal((sanitized as { polluted?: unknown }).polluted, undefined);
      for (const stripped of [
        'data-slot',
        '__proto__',
        'constructor',
        'prototype',
      ]) {
        assert.equal(Object.hasOwn(sanitized, stripped), false);
      }

      // Caller input remains untouched.
      assert.equal(input['data-slot'], 'spoof');
      assert.equal(Object.hasOwn(input, '__proto__'), true);
      assert.deepEqual(input['__proto__'], { polluted: true });
      assert.equal(input.constructor, 'x');
      assert.equal(input.prototype, 'y');
    });

    it('omitControlledPopoverTriggerProps strips controlled trigger attributes (including case variants) and prototype keys', () => {
      const onClick = () => {};
      const input = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","DATA-SLOT":"spoof2","popoverTarget":"evil-1","popovertarget":"evil-2","POPOVERTARGET":"evil-3","popoverTargetAction":"hide","popovertargetaction":"show","PopoverTargetAction":"toggle","aria-expanded":"true","ARIA-EXPANDED":"true","aria-haspopup":"menu","ARIA-HASPOPUP":"dialog","id":"trigger-id","data-testid":"trigger-tid","aria-label":"More options"}'
      ) as Record<string, unknown>;
      input.onClick = onClick;

      const sanitized = omitControlledPopoverTriggerProps(input);
      assert.notEqual(sanitized, input);
      assert.deepEqual(sanitized, {
        id: 'trigger-id',
        'data-testid': 'trigger-tid',
        'aria-label': 'More options',
        onClick,
      });
      assert.equal(Object.getPrototypeOf(sanitized), Object.prototype);
      assert.equal((sanitized as { polluted?: unknown }).polluted, undefined);

      // Caller input remains untouched.
      assert.equal(input.popoverTarget, 'evil-1');
      assert.equal(input.popovertargetaction, 'show');
      assert.equal(input['aria-haspopup'], 'menu');
      assert.equal(Object.hasOwn(input, '__proto__'), true);
    });

    it('omitControlledPopoverContentProps strips id, popover, data-slot, data-align, and prototype keys', () => {
      const input = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","id":"evil-id","ID":"evil-id-upper","popover":"manual","POPOVER":"hint","data-slot":"spoof","data-align":"end","DATA-ALIGN":"end","data-testid":"content-tid","role":"region","aria-label":"Details"}'
      ) as Record<string, unknown>;

      const sanitized = omitControlledPopoverContentProps(input);
      assert.notEqual(sanitized, input);
      assert.deepEqual(sanitized, {
        'data-testid': 'content-tid',
        role: 'region',
        'aria-label': 'Details',
      });
      assert.equal(Object.getPrototypeOf(sanitized), Object.prototype);
      assert.equal((sanitized as { polluted?: unknown }).polluted, undefined);

      // Caller input remains untouched.
      assert.equal(input.id, 'evil-id');
      assert.equal(input.popover, 'manual');
      assert.equal(input['data-align'], 'end');
      assert.equal(Object.hasOwn(input, '__proto__'), true);
    });

    it('strips falsy and undefined values for every guarded key individually', () => {
      assert.deepEqual(
        omitControlledPopoverProps({ 'data-slot': '', id: 'a' }),
        { id: 'a' }
      );
      assert.deepEqual(
        omitControlledPopoverTriggerProps({
          'data-slot': undefined,
          popoverTarget: '',
          popovertarget: false,
          popoverTargetAction: null,
          popovertargetaction: undefined,
          'aria-expanded': false,
          'aria-haspopup': '',
          id: 'b',
        }),
        { id: 'b' }
      );
      assert.deepEqual(
        omitControlledPopoverContentProps({
          id: '',
          popover: undefined,
          'data-slot': false,
          'data-align': null,
          'data-testid': 'c',
        }),
        { 'data-testid': 'c' }
      );
    });

    it('guards null, undefined, primitives, functions, arrays, null-prototype objects, revoked Proxies, and throwing getters', () => {
      for (const helper of [
        omitControlledPopoverProps,
        omitControlledPopoverTriggerProps,
        omitControlledPopoverContentProps,
      ] as const) {
        assert.deepEqual(helper(null), {});
        assert.deepEqual(helper(undefined), {});
        assert.deepEqual(
          helper('not-an-object' as unknown as Record<string, unknown>),
          {}
        );
        assert.deepEqual(helper(42 as unknown as Record<string, unknown>), {});
        assert.deepEqual(
          helper((() => {}) as unknown as Record<string, unknown>),
          {}
        );
        assert.deepEqual(
          helper(['a'] as unknown as Record<string, unknown>),
          {}
        );
        assert.deepEqual(
          helper(
            makeRevokedProxy({
              id: 'revoked',
              popover: 'manual',
              popoverTarget: 'evil',
              'data-slot': 'spoof',
            })
          ),
          {}
        );
      }

      // Skipped keys must never have their getters invoked; throwing sibling getters are skipped safely.
      const invoked: string[] = [];
      const hostileTrigger = Object.create(null) as Record<string, unknown>;
      hostileTrigger['data-testid'] = 'safe-trigger';

      for (const skippedKey of [
        'data-slot',
        'popoverTarget',
        'popovertarget',
        'popoverTargetAction',
        'popovertargetaction',
        'aria-expanded',
        'aria-haspopup',
        '__proto__',
        'constructor',
        'prototype',
      ]) {
        Object.defineProperty(hostileTrigger, skippedKey, {
          enumerable: true,
          get() {
            invoked.push(skippedKey);
            throw new Error(`must not read skipped key: ${skippedKey}`);
          },
        });
      }
      Object.defineProperty(hostileTrigger, 'explosiveSibling', {
        enumerable: true,
        get() {
          throw new Error('throwing sibling getter');
        },
      });

      const sanitizedTrigger =
        omitControlledPopoverTriggerProps(hostileTrigger);
      assert.deepEqual(sanitizedTrigger, { 'data-testid': 'safe-trigger' });
      assert.equal(Object.getPrototypeOf(sanitizedTrigger), Object.prototype);
      assert.deepEqual(invoked, []);

      // Throwing getter on PopoverContent skipped keys must not execute either.
      const invokedContent: string[] = [];
      const hostileContent = Object.create(null) as Record<string, unknown>;
      hostileContent['data-testid'] = 'safe-content';
      for (const skippedKey of [
        'id',
        'popover',
        'data-slot',
        'data-align',
        '__proto__',
        'constructor',
        'prototype',
      ]) {
        Object.defineProperty(hostileContent, skippedKey, {
          enumerable: true,
          get() {
            invokedContent.push(skippedKey);
            throw new Error(`must not read skipped key: ${skippedKey}`);
          },
        });
      }
      Object.defineProperty(hostileContent, 'boom', {
        enumerable: true,
        get() {
          throw new Error('sibling boom');
        },
      });
      const sanitizedContent =
        omitControlledPopoverContentProps(hostileContent);
      assert.deepEqual(sanitizedContent, { 'data-testid': 'safe-content' });
      assert.deepEqual(invokedContent, []);
    });
  });

  describe('SSR markup precedence and runtime type/align normalization', () => {
    it('enforces managed attribute precedence and strips prototype keys across Popover, PopoverTrigger, and PopoverContent', () => {
      const spoofRoot = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof-root","data-testid":"kept-root"}'
      ) as Partial<PopoverProps>;
      const spoofTrigger = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof-trigger","popoverTarget":"evil-target","popovertarget":"evil-target-lower","popoverTargetAction":"hide","popovertargetaction":"show","aria-expanded":"true","aria-haspopup":"menu","data-testid":"kept-trigger"}'
      ) as Partial<PopoverTriggerProps>;
      const spoofContent = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","id":"evil-content-id","popover":"manual","data-slot":"spoof-content","data-align":"end","data-testid":"kept-content"}'
      ) as Partial<PopoverContentProps>;

      const html = renderToStaticMarkup(
        React.createElement(
          Popover,
          spoofRoot,
          React.createElement(PopoverTrigger, spoofTrigger, 'Info'),
          React.createElement(
            PopoverContent,
            spoofContent,
            React.createElement('p', null, 'Body')
          )
        )
      );

      assert.match(html, /\bdata-slot="popover"/);
      assert.match(html, /\bdata-slot="popover-trigger"/);
      assert.match(html, /\bdata-slot="popover-content"/);
      assert.match(html, /\bdata-testid="kept-root"/);
      assert.match(html, /\bdata-testid="kept-trigger"/);
      assert.match(html, /\bdata-testid="kept-content"/);
      assert.match(html, /\btype="button"/);
      assert.match(html, /\bpopover="auto"/);
      assert.match(html, /\bdata-align="start"/);
      assert.match(html, /\baria-expanded="false"/);
      assert.doesNotMatch(html, /\bdata-slot="spoof-/);
      assert.doesNotMatch(html, /\bpopovertargetaction=/i);
      assert.doesNotMatch(html, /\baria-haspopup=/i);
      assert.doesNotMatch(html, /evil-/);
      assert.doesNotMatch(html, /\bpopover="manual"/);
      assert.doesNotMatch(html, /\bconstructor=/i);
      assert.doesNotMatch(html, /\bprototype=/i);
      assert.doesNotMatch(html, /polluted/);

      const contentIdMatch = html.match(
        /<div\b[^>]*\bid="(rate-popover-[^"]+)"[^>]*\bpopover="auto"/
      );
      assert.ok(contentIdMatch?.[1]);
      const targets = Array.from(
        html.matchAll(/\bpopovertarget="([^"]+)"/gi),
        (match) => match[1]
      );
      assert.deepEqual(targets, [contentIdMatch[1]]);
    });

    it('enforces managed attribute precedence on PopoverTrigger asChild (<Slot>)', () => {
      const spoofAsChildTrigger = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof-slot","popoverTarget":"evil-slot","popovertarget":"evil-slot-lower","popoverTargetAction":"hide","popovertargetaction":"show","aria-expanded":"true","aria-haspopup":"menu","data-testid":"kept-slot"}'
      ) as Partial<PopoverTriggerProps>;

      const html = renderToStaticMarkup(
        React.createElement(
          Popover,
          null,
          React.createElement(
            PopoverTrigger,
            { ...spoofAsChildTrigger, asChild: true },
            React.createElement(
              'button',
              { type: 'button', id: 'custom-slot-trigger' },
              'Open'
            )
          ),
          React.createElement(PopoverContent, null, 'Panel')
        )
      );

      assert.match(html, /\bid="custom-slot-trigger"/);
      assert.match(html, /\bdata-slot="popover-trigger"/);
      assert.match(html, /\bdata-testid="kept-slot"/);
      assert.match(html, /\baria-expanded="false"/);
      assert.doesNotMatch(html, /\bdata-slot="spoof-/);
      assert.doesNotMatch(html, /\bpopovertargetaction=/i);
      assert.doesNotMatch(html, /\baria-haspopup=/i);
      assert.doesNotMatch(html, /evil-/);
      assert.doesNotMatch(html, /\bconstructor=/i);
      assert.doesNotMatch(html, /\bprototype=/i);
      assert.doesNotMatch(html, /polluted/);

      const contentIdMatch = html.match(
        /<div\b[^>]*\bid="(rate-popover-[^"]+)"[^>]*\bpopover="auto"/
      );
      assert.ok(contentIdMatch?.[1]);
      assert.match(
        html,
        new RegExp(`\\bpopovertarget="${contentIdMatch[1]}"`, 'i')
      );
    });

    it('normalizes PopoverTrigger runtime type to button for invalid values and preserves valid button types', () => {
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
            Popover,
            null,
            React.createElement(
              PopoverTrigger,
              { type: badType as React.ComponentProps<'button'>['type'] },
              'Open'
            ),
            React.createElement(PopoverContent, null, 'Body')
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
        ['  reset  ', 'reset'],
      ] as const) {
        const html = renderToStaticMarkup(
          React.createElement(
            Popover,
            null,
            React.createElement(
              PopoverTrigger,
              { type: rawType as React.ComponentProps<'button'>['type'] },
              'Open'
            ),
            React.createElement(PopoverContent, null, 'Body')
          )
        );
        assert.match(html, new RegExp(`\\btype="${expected}"`));
      }
    });

    it('normalizes PopoverContent runtime align to start for invalid values and preserves start/end', () => {
      const invalidAligns: unknown[] = [
        undefined,
        null,
        '',
        '   ',
        123,
        true,
        {},
        [],
        'center',
        'left',
        'right',
        'toString',
        '__proto__',
      ];

      for (const badAlign of invalidAligns) {
        const html = renderToStaticMarkup(
          React.createElement(
            Popover,
            null,
            React.createElement(PopoverTrigger, null, 'Open'),
            React.createElement(
              PopoverContent,
              { align: badAlign as PopoverAlign },
              'Body'
            )
          )
        );
        assert.match(
          html,
          /\bdata-align="start"/,
          `Expected align=${String(badAlign)} to normalize to data-align="start"`
        );
      }

      for (const [rawAlign, expected] of [
        ['start', 'start'],
        ['end', 'end'],
        ['  start  ', 'start'],
        ['  end  ', 'end'],
      ] as const) {
        const html = renderToStaticMarkup(
          React.createElement(
            Popover,
            null,
            React.createElement(PopoverTrigger, null, 'Open'),
            React.createElement(
              PopoverContent,
              { align: rawAlign as PopoverAlign },
              'Body'
            )
          )
        );
        assert.match(html, new RegExp(`\\bdata-align="${expected}"`));
      }
    });
  });

  describe('error reporting, invokePopoverToggleHandler, and setOpen throw isolation', () => {
    it('reportPopoverConsumerError uses globalThis.reportError with console.error fallback and double-throw isolation', () => {
      const boom = new Error('popover consumer error');

      // Primary: globalThis.reportError with globalThis receiver; console.error not called.
      const reported: Array<{ self: unknown; err: unknown }> = [];
      const consoleCalls: unknown[] = [];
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
          reportPopoverConsumerError(boom);
        }
      );
      assert.equal(reported.length, 1);
      assert.equal(reported[0]?.self, globalThis);
      assert.equal(reported[0]?.err, boom);
      assert.equal(consoleCalls.length, 0);

      // Fallback: console.error when reportError is missing, non-function, throws, or getter throws.
      for (const reportSpec of [
        'delete' as const,
        { configurable: true, writable: true, value: 'not-a-fn' },
        {
          configurable: true,
          writable: true,
          value() {
            throw new Error('reportError failed');
          },
        },
        {
          configurable: true,
          get() {
            throw new Error('reportError getter denied');
          },
        },
      ]) {
        const fallbackCalls: Array<{ self: unknown; err: unknown }> = [];
        const mockConsole = {
          error(this: unknown, err: unknown) {
            fallbackCalls.push({ self: this, err });
          },
        };
        withGlobalDescriptors(
          {
            reportError: reportSpec,
            console: {
              configurable: true,
              writable: true,
              value: mockConsole,
            },
          },
          () => {
            assert.doesNotThrow(() => reportPopoverConsumerError(boom));
          }
        );
        assert.equal(fallbackCalls.length, 1);
        assert.equal(fallbackCalls[0]?.self, mockConsole);
        assert.equal(fallbackCalls[0]?.err, boom);
      }

      // Double-throw and hostile/missing console never throw.
      let reportAttempts = 0;
      let consoleAttempts = 0;
      withGlobalDescriptors(
        {
          reportError: {
            configurable: true,
            writable: true,
            value() {
              reportAttempts += 1;
              throw new Error('reportError boom');
            },
          },
          console: {
            configurable: true,
            writable: true,
            value: Object.freeze({
              error() {
                consoleAttempts += 1;
                throw new Error('console.error boom');
              },
            }),
          },
        },
        () => {
          assert.doesNotThrow(() => reportPopoverConsumerError(boom));
        }
      );
      assert.equal(reportAttempts, 1);
      assert.equal(consoleAttempts, 1);

      const hostileConsole = {};
      Object.defineProperty(hostileConsole, 'error', {
        get() {
          throw new Error('console.error getter denied');
        },
      });
      for (const consoleSpec of [
        'delete' as const,
        { configurable: true, writable: true, value: null },
        { configurable: true, writable: true, value: 42 },
        { configurable: true, writable: true, value: Object.freeze({}) },
        { configurable: true, writable: true, value: hostileConsole },
        {
          configurable: true,
          get() {
            throw new Error('console getter denied');
          },
        },
      ]) {
        withGlobalDescriptors(
          { reportError: 'delete', console: consoleSpec },
          () => {
            assert.doesNotThrow(() => reportPopoverConsumerError(boom));
          }
        );
      }
    });

    it('invokePopoverToggleHandler isolates throwing and non-function consumer onToggle callbacks', () => {
      const seenEvents: unknown[] = [];
      const mockEvent = { newState: 'open' };
      assert.equal(
        invokePopoverToggleHandler((ev: unknown) => {
          seenEvents.push(ev);
        }, mockEvent),
        true
      );
      assert.deepEqual(seenEvents, [mockEvent]);

      // Non-function values return false without throwing or reporting.
      const unexpectedReports: unknown[] = [];
      withGlobalDescriptors(
        {
          reportError: {
            configurable: true,
            writable: true,
            value(err: unknown) {
              unexpectedReports.push(err);
            },
          },
        },
        () => {
          for (const bad of [undefined, null, 'fn', 42, {}, []]) {
            assert.equal(invokePopoverToggleHandler(bad, mockEvent), false);
          }
        }
      );
      assert.deepEqual(unexpectedReports, []);

      // Throwing callback is reported via reportError.
      const boom = new Error('onToggle crashed');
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
          assert.equal(
            invokePopoverToggleHandler(() => {
              throw boom;
            }, mockEvent),
            false
          );
        }
      );
      assert.deepEqual(reported, [boom]);

      // Revoked function proxy is caught and reported via console.error fallback.
      const { proxy: revokedFn, revoke } = Proxy.revocable(() => {}, {});
      revoke();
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
          assert.equal(invokePopoverToggleHandler(revokedFn, mockEvent), false);
        }
      );
      assert.equal(logged.length, 1);
      assert.ok(logged[0] instanceof TypeError);
    });

    it('bindPopoverContentToggle reports setOpen throws while still completing fallback positioning, cleanup, and trigger focus restoration', () => {
      const openErr = new Error('setOpen(true) boom');
      const closeErr = new Error('setOpen(false) boom');
      const reported: unknown[] = [];

      const innerButton = { tagName: 'BUTTON' } as unknown as Element;
      const bodyEl = { tagName: 'BODY' } as unknown as HTMLElement;
      let focusCount = 0;
      const trigger = {
        isConnected: true,
        getBoundingClientRect: () => ({
          top: 60,
          bottom: 96,
          left: 100,
          right: 220,
          width: 120,
          height: 36,
        }),
        focus() {
          focusCount += 1;
        },
      } as unknown as HTMLElement;

      const content = createMockToggleElement({
        contains: (node) => node === (innerButton as unknown as Node),
      });

      withGlobalDescriptors(
        {
          window: {
            configurable: true,
            writable: true,
            value: { innerWidth: 1000, innerHeight: 700 },
          },
          CSS: {
            configurable: true,
            writable: true,
            value: { supports: () => false },
          },
          reportError: {
            configurable: true,
            writable: true,
            value(err: unknown) {
              reported.push(err);
            },
          },
        },
        () => {
          const cleanup = bindPopoverContentToggle({
            content: content as unknown as HTMLElement,
            triggerRef: { current: trigger },
            align: 'invalid-runtime' as PopoverAlign,
            setOpen(next) {
              throw next ? openErr : closeErr;
            },
            doc: { activeElement: innerButton, body: bodyEl },
          });

          // Open toggle: reports error AND positions fallback with normalized 'start' align.
          assert.doesNotThrow(() =>
            content.dispatchToggle({ newState: 'open' })
          );
          assert.deepEqual(reported, [openErr]);
          assert.equal(content.dataset.positioned, 'true');
          assert.equal(content.style.left, '100px');
          assert.equal(content.style.top, '102px');

          // Close toggle: reports error AND clears fallback AND restores trigger focus.
          assert.doesNotThrow(() =>
            content.dispatchToggle({ newState: 'closed' })
          );
          assert.deepEqual(reported, [openErr, closeErr]);
          assert.equal(content.dataset.positioned, undefined);
          assert.equal(content.style.left, '');
          assert.equal(content.style.top, '');
          assert.equal(focusCount, 1);

          cleanup();
        }
      );

      // Console fallback + double-throw still completes fallback positioning and cleanup.
      const logged: unknown[] = [];
      let focusCountFallback = 0;
      const trigger2 = {
        isConnected: true,
        getBoundingClientRect: () => ({
          top: 60,
          bottom: 96,
          left: 100,
          right: 220,
          width: 120,
          height: 36,
        }),
        focus() {
          focusCountFallback += 1;
        },
      } as unknown as HTMLElement;
      const content2 = createMockToggleElement({
        contains: (node) => node === (innerButton as unknown as Node),
      });

      withGlobalDescriptors(
        {
          window: {
            configurable: true,
            writable: true,
            value: { innerWidth: 1000, innerHeight: 700 },
          },
          CSS: {
            configurable: true,
            writable: true,
            value: { supports: () => false },
          },
          reportError: 'delete',
          console: {
            configurable: true,
            writable: true,
            value: {
              error(err: unknown) {
                logged.push(err);
                throw new Error('console.error boom');
              },
            },
          },
        },
        () => {
          const cleanup = bindPopoverContentToggle({
            content: content2 as unknown as HTMLElement,
            triggerRef: { current: trigger2 },
            align: 'start',
            setOpen() {
              throw closeErr;
            },
            doc: { activeElement: innerButton, body: bodyEl },
          });

          content2.dispatchToggle({ newState: 'open' });
          assert.equal(content2.dataset.positioned, 'true');
          content2.dispatchToggle({ newState: 'closed' });
          assert.equal(content2.dataset.positioned, undefined);
          assert.equal(focusCountFallback, 1);
          assert.deepEqual(logged, [closeErr, closeErr]);
          cleanup();
        }
      );
    });

    it('closePopoverElement reports setOpen throws while still clearing fallback position and restoring trigger focus', () => {
      const stateErr = new Error('closePopover setOpen boom');
      const reported: unknown[] = [];
      let focusCount = 0;

      const content = createMockToggleElement();
      content.dataset.positioned = 'true';
      content.style.left = '80px';
      content.style.top = '120px';

      const trigger = {
        isConnected: true,
        focus() {
          focusCount += 1;
        },
      } as unknown as HTMLElement;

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
            closePopoverElement({
              content: content as unknown as HTMLElement,
              trigger,
              setOpen() {
                throw stateErr;
              },
              restoreFocus: true,
            });
          });
        }
      );

      assert.deepEqual(reported, [stateErr]);
      assert.equal(content.dataset.positioned, undefined);
      assert.equal(content.style.left, '');
      assert.equal(content.style.top, '');
      assert.equal(focusCount, 1);

      // Console fallback when reportError is unavailable.
      const logged: unknown[] = [];
      let focusCount2 = 0;
      const content2 = createMockToggleElement();
      content2.dataset.positioned = 'true';
      content2.style.left = '40px';

      withGlobalDescriptors(
        {
          reportError: 'delete',
          console: {
            configurable: true,
            writable: true,
            value: {
              error(err: unknown) {
                logged.push(err);
                throw new Error('console.error boom');
              },
            },
          },
        },
        () => {
          assert.doesNotThrow(() => {
            closePopoverElement({
              content: content2 as unknown as HTMLElement,
              trigger: {
                isConnected: true,
                focus() {
                  focusCount2 += 1;
                },
              } as unknown as HTMLElement,
              setOpen() {
                throw stateErr;
              },
              restoreFocus: true,
            });
          });
        }
      );

      assert.deepEqual(logged, [stateErr]);
      assert.equal(content2.dataset.positioned, undefined);
      assert.equal(content2.style.left, '');
      assert.equal(focusCount2, 1);
    });
  });

  describe('mergeElementRefs React 19 cleanup safety', () => {
    it('collects React 19 callback ref cleanups and detaches sibling object and non-cleanup callback refs on cleanup', () => {
      const internalRef: React.MutableRefObject<HTMLDivElement | null> = {
        current: null,
      };
      const siblingObjRef: React.MutableRefObject<HTMLDivElement | null> = {
        current: null,
      };
      const legacyNodes: Array<HTMLDivElement | null> = [];
      const cleanupCalls: string[] = [];

      const cleanupRefA: React.RefCallback<HTMLDivElement> = () => () => {
        cleanupCalls.push('A');
      };
      const cleanupRefB: React.RefCallback<HTMLDivElement> = () => () => {
        cleanupCalls.push('B');
      };
      const legacyCallbackRef: React.RefCallback<HTMLDivElement> = (node) => {
        legacyNodes.push(node);
      };

      const merged = mergeElementRefs<HTMLDivElement>(
        internalRef,
        cleanupRefA,
        siblingObjRef,
        legacyCallbackRef,
        cleanupRefB
      );

      const node = { tagName: 'DIV' } as unknown as HTMLDivElement;
      const cleanup = merged(node);
      assert.equal(internalRef.current, node);
      assert.equal(siblingObjRef.current, node);
      assert.deepEqual(legacyNodes, [node]);
      assert.equal(typeof cleanup, 'function');

      (cleanup as () => void)();
      assert.equal(internalRef.current, null);
      assert.equal(siblingObjRef.current, null);
      assert.deepEqual(legacyNodes, [node, null]);
      assert.deepEqual(cleanupCalls, ['A', 'B']);

      // Returned cleanup is idempotent.
      (cleanup as () => void)();
      assert.deepEqual(cleanupCalls, ['A', 'B']);
      assert.deepEqual(legacyNodes, [node, null]);
    });

    it('returns undefined when no callback ref returns a cleanup or when called with null', () => {
      const objRef: React.MutableRefObject<HTMLElement | null> = {
        current: null,
      };
      const legacyRef: React.RefCallback<HTMLElement> = () => {};
      const node = { tagName: 'BUTTON' } as unknown as HTMLElement;

      const mergedNoCleanup = mergeElementRefs<HTMLElement>(objRef, legacyRef);
      assert.equal(mergedNoCleanup(node), undefined);
      assert.equal(objRef.current, node);
      assert.equal(mergedNoCleanup(null), undefined);
      assert.equal(objRef.current, null);

      const mergedDetachReturn = mergeElementRefs<HTMLElement>(objRef, (() =>
        () => {}) as unknown as React.Ref<HTMLElement>);
      assert.equal(mergedDetachReturn(null), undefined);
    });

    it('isolates throwing refs, throwing cleanups, frozen, read-only, getter-only, throwing-setter, non-extensible, and revoked refs', () => {
      const internalRef: React.MutableRefObject<HTMLElement | null> = {
        current: null,
      };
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
      const nonExtensibleRef = Object.preventExtensions({});
      const revokedRef = makeRevokedProxy({ current: null });

      let survivingCleanups = 0;
      const throwingAttachRef: React.RefCallback<HTMLElement> = () => {
        throw new Error('attach boom');
      };
      const throwingCleanupRef: React.RefCallback<HTMLElement> = () => () => {
        throw new Error('cleanup boom');
      };
      const goodCleanupRef: React.RefCallback<HTMLElement> = () => () => {
        survivingCleanups += 1;
      };
      const throwingOnDetachLegacyRef: React.RefCallback<HTMLElement> = (
        el
      ) => {
        if (el === null) {
          throw new Error('detach boom');
        }
      };

      const merged = mergeElementRefs<HTMLElement>(
        undefined,
        null,
        'primitive' as unknown as React.Ref<HTMLElement>,
        42 as unknown as React.Ref<HTMLElement>,
        [] as unknown as React.Ref<HTMLElement>,
        frozenRef as unknown as React.Ref<HTMLElement>,
        nonWritableRef as unknown as React.Ref<HTMLElement>,
        getterOnlyRef as unknown as React.Ref<HTMLElement>,
        throwingSetterRef as unknown as React.Ref<HTMLElement>,
        nonExtensibleRef as unknown as React.Ref<HTMLElement>,
        revokedRef as unknown as React.Ref<HTMLElement>,
        throwingAttachRef,
        internalRef,
        throwingCleanupRef,
        throwingOnDetachLegacyRef,
        goodCleanupRef
      );

      const node = { tagName: 'BUTTON' } as unknown as HTMLElement;
      let cleanup: unknown;
      assert.doesNotThrow(() => {
        cleanup = merged(node);
      });
      assert.equal(internalRef.current, node);
      assert.equal(frozenRef.current, null);
      assert.equal(typeof cleanup, 'function');

      assert.doesNotThrow(() => {
        (cleanup as () => void)();
      });
      assert.equal(internalRef.current, null);
      assert.equal(survivingCleanups, 1);
    });
  });
});
