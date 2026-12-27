import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  Button,
  buttonVariants,
  omitControlledButtonProps,
  resolveButtonAsChild,
  resolveButtonSize,
  resolveButtonType,
  resolveButtonVariant,
  resolveButtonWrap,
  sanitizeButtonRef,
  type ButtonProps,
  type ButtonSize,
  type ButtonType,
  type ButtonVariant,
} from '../button';

const HERE = dirname(fileURLToPath(import.meta.url));
const BUTTON_PATH = join(HERE, '..', 'button.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

// Compile-time type guards: React 19 ref forwarding, variant props, asChild,
// and standard button element props remain intact on ButtonProps.
type AssertTrue<T extends true> = T;
type _ButtonHasRef = AssertTrue<'ref' extends keyof ButtonProps ? true : false>;
type _ButtonHasType = AssertTrue<
  'type' extends keyof ButtonProps ? true : false
>;
type _ButtonHasVariant = AssertTrue<
  'variant' extends keyof ButtonProps ? true : false
>;
type _ButtonHasSize = AssertTrue<
  'size' extends keyof ButtonProps ? true : false
>;
type _ButtonHasWrap = AssertTrue<
  'wrap' extends keyof ButtonProps ? true : false
>;
type _ButtonHasAsChild = AssertTrue<
  'asChild' extends keyof ButtonProps ? true : false
>;
type _ButtonVariantExact = AssertTrue<
  ButtonVariant extends
    | 'primary'
    | 'secondary'
    | 'outline-primary'
    | 'outline-success'
    | 'outline'
    | 'ghost'
    | 'success'
    | 'warning'
    ? true
    : false
>;
type _ButtonSizeExact = AssertTrue<
  ButtonSize extends 'sm' | 'default' | 'icon' ? true : false
>;
type _ButtonTypeExact = AssertTrue<
  ButtonType extends 'button' | 'submit' | 'reset' ? true : false
>;

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

describe('Button Wave 183 hardening (DOS/Rate#5835)', () => {
  describe('static source hygiene, RSC invariants, and prop precedence', () => {
    it('keeps button.tsx and tests free of em/en-dashes, hex literals, 10-point strings, client directives, and hooks', () => {
      const tenScaleRe = new RegExp(`/${'10'}`);
      for (const filePath of [BUTTON_PATH, TEST_PATH]) {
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

      const buttonSrc = readFileSync(BUTTON_PATH, 'utf8');
      const buttonCode = stripComments(buttonSrc);

      assert.doesNotMatch(
        buttonCode,
        /#[0-9a-f]{3,8}/i,
        'button.tsx must contain zero hardcoded hex colors'
      );
      assert.doesNotMatch(
        buttonSrc,
        /['"]use client['"]/,
        'button.tsx must stay strictly server-compatible without a use client directive'
      );
      assert.doesNotMatch(
        buttonSrc,
        /\bReact\.use[A-Z]\w*|\buse(?:State|Effect|LayoutEffect|Ref|Memo|Callback|Context|Reducer|Id|Transition|DeferredValue|SyncExternalStore|InsertionEffect|ImperativeHandle)\s*\(/,
        'button.tsx must not invoke React hooks'
      );
      assert.match(
        buttonCode,
        /FORBIDDEN_BUTTON_PROP_KEYS\s*=\s*new Set<string>\(\[[\s\S]*?'__proto__'[\s\S]*?'constructor'[\s\S]*?'prototype'[\s\S]*?\]\)/,
        'button.tsx must declare FORBIDDEN_BUTTON_PROP_KEYS for __proto__, constructor, and prototype'
      );
      assert.doesNotMatch(
        buttonCode,
        /Object\.defineProperty\(next,\s*key,/,
        'button.tsx must strip __proto__ instead of forwarding it via Object.defineProperty'
      );
      assert.ok(
        buttonSrc.includes('rounded-[var(--rate-radius-btn)]'),
        'button.tsx must preserve var(--rate-radius-btn)'
      );
      assert.ok(
        buttonSrc.includes('ref={ref}'),
        'button.tsx must preserve ref={ref} forwarding on native <button>'
      );
    });

    it('sanitizes and destructures all controlled props before spreading safeProps while preserving SSR attribute order', () => {
      const buttonSrc = readFileSync(BUTTON_PATH, 'utf8');
      const fnStart = buttonSrc.indexOf('function Button(');
      assert.ok(fnStart !== -1, 'button.tsx must define function Button(');
      const body = buttonSrc.slice(fnStart);

      assert.match(
        body,
        /omitControlledButtonProps\(/,
        'Button must sanitize incoming props via omitControlledButtonProps'
      );
      for (const destructured of [
        'className,',
        'variant,',
        'size,',
        'wrap,',
        'asChild,',
        'type,',
        'ref: callerRef,',
        '...safeProps',
      ]) {
        assert.ok(
          body.includes(destructured),
          `Button must destructure ${destructured} from sanitized props`
        );
      }

      const slotStart = body.indexOf('<Slot');
      const slotEnd = body.indexOf('/>', slotStart);
      assert.ok(
        slotStart !== -1 && slotEnd !== -1,
        'Button must render <Slot>'
      );
      const slotJsx = body.slice(slotStart, slotEnd);
      const slotSpreadIdx = slotJsx.indexOf('{...safeProps}');
      assert.ok(slotSpreadIdx !== -1, '<Slot> must spread {...safeProps}');
      for (const token of [
        'ref={ref as React.Ref<HTMLElement> | undefined}',
        'data-slot="button"',
        'type: slotType',
        'className={resolvedClassName}',
      ]) {
        const idx = slotJsx.indexOf(token);
        assert.ok(
          idx !== -1 && idx < slotSpreadIdx,
          `<Slot> must emit ${token} before {...safeProps} to preserve byte-identical SSR attribute order`
        );
      }

      const nativeStart = body.indexOf('<button');
      const nativeEnd = body.indexOf('/>', nativeStart);
      assert.ok(
        nativeStart !== -1 && nativeEnd !== -1,
        'Button must render <button>'
      );
      const nativeJsx = body.slice(nativeStart, nativeEnd);
      const nativeSpreadIdx = nativeJsx.indexOf('{...safeProps}');
      assert.ok(nativeSpreadIdx !== -1, '<button> must spread {...safeProps}');
      for (const token of [
        'ref={ref}',
        'data-slot="button"',
        'type={buttonType}',
        'className={resolvedClassName}',
      ]) {
        const idx = nativeJsx.indexOf(token);
        assert.ok(
          idx !== -1 && idx < nativeSpreadIdx,
          `<button> must emit ${token} before {...safeProps} to preserve byte-identical SSR attribute order`
        );
      }
    });
  });

  describe('prototype pollution, controlled attribute stripping, and throwing getters', () => {
    it('strips own __proto__, constructor, prototype, data-slot (case-insensitive), and non-canonical TYPE without mutating caller input', () => {
      const parsed = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","DATA-SLOT":"SPOOF","Data-Slot":"Spoof","TYPE":"submit","Type":"reset","tYpE":"submit","type":"reset","id":"kept-id","data-testid":"kept-testid","aria-label":"Save"}'
      ) as Record<string, unknown>;

      const safe = omitControlledButtonProps(parsed);
      assert.equal(Object.getPrototypeOf(safe), Object.prototype);
      assert.equal((safe as { polluted?: unknown }).polluted, undefined);
      for (const stripped of [
        '__proto__',
        'constructor',
        'prototype',
        'data-slot',
        'DATA-SLOT',
        'Data-Slot',
        'TYPE',
        'Type',
        'tYpE',
      ]) {
        assert.equal(
          Object.hasOwn(safe, stripped),
          false,
          `omitControlledButtonProps must strip ${stripped}`
        );
      }
      assert.equal(safe.type, 'reset');
      assert.equal(safe.id, 'kept-id');
      assert.equal(safe['data-testid'], 'kept-testid');
      assert.equal(safe['aria-label'], 'Save');

      // Caller input must remain untouched.
      assert.equal(Object.hasOwn(parsed, '__proto__'), true);
      assert.deepEqual(parsed['__proto__'], { polluted: true });
      assert.equal(parsed.constructor, 'x');
      assert.equal(parsed.prototype, 'y');
      assert.equal(parsed['data-slot'], 'spoof');
      assert.equal(parsed.TYPE, 'submit');
    });

    it('filters skipped keys before invoking getters and tolerates throwing getters, arrays, primitives, and revoked proxies', () => {
      const invoked: string[] = [];
      const hostile = Object.create(null) as Record<string, unknown>;
      hostile.id = 'safe-btn';

      for (const skippedKey of [
        '__proto__',
        'constructor',
        'prototype',
        'data-slot',
        'DATA-SLOT',
        'Data-Slot',
        'TYPE',
        'Type',
      ]) {
        Object.defineProperty(hostile, skippedKey, {
          enumerable: true,
          get() {
            invoked.push(skippedKey);
            throw new Error(`must not read skipped key: ${skippedKey}`);
          },
        });
      }

      for (const throwingKey of [
        'explosiveSibling',
        'variant',
        'size',
        'wrap',
        'asChild',
        'type',
        'ref',
        'className',
      ]) {
        Object.defineProperty(hostile, throwingKey, {
          enumerable: true,
          get() {
            throw new Error(`throwing getter on ${throwingKey}`);
          },
        });
      }

      const sanitized = omitControlledButtonProps(hostile);
      assert.deepEqual(sanitized, { id: 'safe-btn' });
      assert.equal(Object.getPrototypeOf(sanitized), Object.prototype);
      assert.deepEqual(
        invoked,
        [],
        'skipped prototype, controlled, and non-canonical keys must be filtered before reading props[key]'
      );

      // Direct Button invocation with throwing getters renders safe default button.
      const hostileHtml = renderToStaticMarkup(
        Button(hostile as unknown as ButtonProps)
      );
      assert.match(hostileHtml, /^<button\b/);
      assert.match(hostileHtml, /\bid="safe-btn"/);
      assert.match(hostileHtml, /\bdata-slot="button"/);
      assert.match(hostileHtml, /\btype="button"/);
      assert.match(hostileHtml, /\bbg-brand\b/);
      assert.match(hostileHtml, /\bh-10\b/);

      const revoked = makeRevokedProxy({ id: 'ok', type: 'submit' });
      assert.deepEqual(omitControlledButtonProps(null), {});
      assert.deepEqual(omitControlledButtonProps(undefined), {});
      assert.deepEqual(
        omitControlledButtonProps([] as unknown as Record<string, unknown>),
        {}
      );
      assert.deepEqual(
        omitControlledButtonProps('bad' as unknown as Record<string, unknown>),
        {}
      );
      assert.deepEqual(omitControlledButtonProps(revoked), {});

      for (const badProps of [null, undefined, [], 'bad', 42, revoked]) {
        const html = renderToStaticMarkup(
          Button(badProps as unknown as ButtonProps)
        );
        assert.match(html, /^<button\b[^>]*data-slot="button"/);
        assert.match(html, /\btype="button"/);
        assert.match(html, /\bbg-brand\b/);
        assert.match(html, /\bh-10\b/);
      }
    });

    it('prevents data-slot overwrites and TYPE leaks during SSR on both native button and asChild Slot', () => {
      const nativeHtml = renderToStaticMarkup(
        Button(
          JSON.parse(
            '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","DATA-SLOT":"SPOOF","TYPE":"submit","id":"b-1","children":"Save"}'
          ) as ButtonProps
        )
      );
      assert.match(nativeHtml, /^<button\b/);
      assert.match(nativeHtml, /\bid="b-1"/);
      assert.match(nativeHtml, /\bdata-slot="button"/);
      assert.match(nativeHtml, /\btype="button"/);
      assert.doesNotMatch(
        nativeHtml,
        /spoof|SPOOF|polluted|constructor=|prototype=|\bTYPE=/
      );

      const hostileSlotProps = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","DATA-SLOT":"SPOOF","TYPE":"submit","asChild":true,"id":"a-1"}'
      ) as Record<string, unknown>;
      hostileSlotProps.children = React.createElement(
        'a',
        { href: '#details' },
        'Details'
      );

      const slotHtml = renderToStaticMarkup(
        Button(hostileSlotProps as unknown as ButtonProps)
      );
      assert.match(slotHtml, /^<a\b/);
      assert.match(slotHtml, /\bid="a-1"/);
      assert.match(slotHtml, /\bhref="#details"/);
      assert.match(slotHtml, /\bdata-slot="button"/);
      assert.doesNotMatch(
        slotHtml,
        /spoof|SPOOF|polluted|constructor=|prototype=|\btype=|\bTYPE=/
      );
    });
  });

  describe('runtime type normalization (native button vs asChild Slot)', () => {
    it('normalizes native button type strictly to button | submit | reset and defaults invalid values to button', () => {
      assert.equal(resolveButtonType(undefined), 'button');
      assert.equal(resolveButtonType('button'), 'button');
      assert.equal(resolveButtonType('submit'), 'submit');
      assert.equal(resolveButtonType('reset'), 'reset');
      assert.equal(resolveButtonType('  submit  '), 'submit');
      assert.equal(resolveButtonType('  reset\t'), 'reset');
      assert.equal(resolveButtonType('\nbutton '), 'button');
      // Non-boolean asChild argument must not suppress native button default.
      assert.equal(
        resolveButtonType('invalid', 'true' as unknown as boolean),
        'button'
      );

      const invalidTypes: unknown[] = [
        '',
        '   ',
        'SUBMIT',
        'Button',
        'Reset',
        'menu',
        'checkbox',
        '__proto__',
        'toString',
        null,
        123,
        true,
        false,
        {},
        [],
      ];

      for (const invalidType of invalidTypes) {
        assert.equal(
          resolveButtonType(invalidType, false),
          'button',
          `Native button invalid type ${String(invalidType)} must fall back to button`
        );

        const html = renderToStaticMarkup(
          React.createElement(
            Button,
            { type: invalidType as ButtonProps['type'] },
            'Click'
          )
        );
        assert.match(html, /^<button\b/);
        assert.match(html, /\btype="button"/);
      }

      for (const validType of ['button', 'submit', 'reset'] as const) {
        const html = renderToStaticMarkup(
          React.createElement(Button, { type: validType }, 'Action')
        );
        assert.match(html, new RegExp(`\\btype="${validType}"`));
      }
    });

    it('omits invalid or missing type on asChild Slot while forwarding valid type values', () => {
      assert.equal(resolveButtonType(undefined, true), undefined);
      assert.equal(resolveButtonType('button', true), 'button');
      assert.equal(resolveButtonType('submit', true), 'submit');
      assert.equal(resolveButtonType('reset', true), 'reset');
      assert.equal(resolveButtonType('  submit  ', true), 'submit');

      for (const invalidType of [
        '',
        '   ',
        'SUBMIT',
        'Button',
        'menu',
        '__proto__',
        null,
        123,
        true,
        {},
        [],
      ]) {
        assert.equal(
          resolveButtonType(invalidType, true),
          undefined,
          `asChild invalid type ${String(invalidType)} must resolve to undefined`
        );

        const anchorHtml = renderToStaticMarkup(
          React.createElement(
            Button,
            { asChild: true, type: invalidType as ButtonProps['type'] },
            React.createElement('a', { href: '#specs' }, 'Specs')
          )
        );
        assert.match(anchorHtml, /^<a\b/);
        assert.match(anchorHtml, /\bdata-slot="button"/);
        assert.doesNotMatch(anchorHtml, /\btype=/);

        // Omitting invalid parent type must preserve child's own valid type.
        const childSubmitHtml = renderToStaticMarkup(
          React.createElement(
            Button,
            { asChild: true, type: invalidType as ButtonProps['type'] },
            React.createElement('button', { type: 'submit' }, 'Submit')
          )
        );
        assert.match(childSubmitHtml, /^<button\b/);
        assert.match(childSubmitHtml, /\btype="submit"/);
      }

      const validSlotTypeHtml = renderToStaticMarkup(
        React.createElement(
          Button,
          { asChild: true, type: '  submit ' as ButtonProps['type'] },
          React.createElement('button', null, 'Submit')
        )
      );
      assert.match(validSlotTypeHtml, /^<button\b/);
      assert.match(validSlotTypeHtml, /\btype="submit"/);
    });
  });

  describe('variant, size, and wrap own-key allowlist validation', () => {
    it('falls back to defaults for prototype keys and invalid values while preserving compoundVariant sizing classes', () => {
      const defaultClasses = buttonVariants({
        variant: 'primary',
        size: 'default',
        wrap: false,
      });
      assert.match(defaultClasses, /\bbg-brand\b/);
      assert.match(defaultClasses, /\btext-brand-fg\b/);
      assert.match(defaultClasses, /(?:^|\s)px-\[16px\](?:\s|$)/);
      assert.match(defaultClasses, /\bh-10\b/);

      const hostileKeys: unknown[] = [
        'toString',
        'constructor',
        'valueOf',
        '__proto__',
        'hasOwnProperty',
        'isPrototypeOf',
        'prototype',
        'unknown-variant',
        '',
        null,
        undefined,
        123,
        true,
        false,
        {},
        [],
      ];

      for (const bad of hostileKeys) {
        assert.equal(resolveButtonVariant(bad), 'primary');
        assert.equal(resolveButtonSize(bad), 'default');
        if (bad !== true) {
          assert.equal(resolveButtonWrap(bad), false);
        }

        const classes = buttonVariants({
          variant: bad as ButtonProps['variant'],
          size: bad as ButtonProps['size'],
          wrap: (bad === true ? 'true' : bad) as ButtonProps['wrap'],
        });
        assert.equal(
          classes,
          defaultClasses,
          `buttonVariants must fall back to default classes for ${String(bad)}`
        );

        const html = renderToStaticMarkup(
          React.createElement(
            Button,
            {
              variant: bad as ButtonProps['variant'],
              size: bad as ButtonProps['size'],
              wrap: (bad === true ? 'true' : bad) as ButtonProps['wrap'],
            },
            'Fallback'
          )
        );
        assert.match(html, /\bbg-brand\b/);
        assert.match(html, /\btext-brand-fg\b/);
        assert.match(html, /(?:^|\s|")px-\[16px\](?:\s|")/);
        assert.match(html, /\bh-10\b/);
        assert.match(html, /rounded-\[var\(--rate-radius-btn\)\]/);
      }

      // Prototype key on wrap must still activate size='sm' + wrap=false compoundVariant ('h-9').
      for (const badWrap of ['toString', 'constructor', 'valueOf', 'true', 1]) {
        const smClasses = buttonVariants({
          variant: 'outline',
          size: 'sm',
          wrap: badWrap as unknown as boolean,
        });
        assert.match(smClasses, /\bbg-surface\b/);
        assert.match(smClasses, /\bpx-3\.5\b/);
        assert.match(smClasses, /(?:^|\s)h-9(?:\s|$)/);
        assert.doesNotMatch(smClasses, /\bmin-h-9\b/);
        assert.doesNotMatch(smClasses, /\bwhitespace-normal\b/);
      }

      // Valid wrap: true preserves compoundVariant min-h-9 / min-h-10.
      assert.match(buttonVariants({ size: 'sm', wrap: true }), /\bmin-h-9\b/);
      assert.match(
        buttonVariants({ size: 'default', wrap: true }),
        /\bmin-h-10\b/
      );
      assert.equal(resolveButtonWrap(true), true);
      assert.equal(resolveButtonWrap(false), false);
      assert.equal(resolveButtonWrap(new Boolean(true)), false);
    });

    it('guards buttonVariants against throwing getters, revoked proxies, arrays, primitives, and inherited prototype keys', () => {
      const defaultClasses = buttonVariants();

      assert.equal(
        buttonVariants(null as unknown as Parameters<typeof buttonVariants>[0]),
        defaultClasses
      );
      assert.equal(
        buttonVariants(
          undefined as unknown as Parameters<typeof buttonVariants>[0]
        ),
        defaultClasses
      );
      assert.equal(
        buttonVariants([] as unknown as Parameters<typeof buttonVariants>[0]),
        defaultClasses
      );
      assert.equal(
        buttonVariants(
          'bad' as unknown as Parameters<typeof buttonVariants>[0]
        ),
        defaultClasses
      );
      assert.equal(
        buttonVariants(
          makeRevokedProxy({ variant: 'outline' }) as unknown as Parameters<
            typeof buttonVariants
          >[0]
        ),
        defaultClasses
      );

      // Inherited properties must not override defaults.
      const inherited = Object.create({
        variant: 'ghost',
        size: 'icon',
        wrap: true,
      }) as Parameters<typeof buttonVariants>[0];
      assert.equal(buttonVariants(inherited), defaultClasses);

      // Throwing getters on individual keys fall back to defaults without dropping sibling valid keys.
      const throwingVariant = { size: 'sm' as const };
      Object.defineProperty(throwingVariant, 'variant', {
        enumerable: true,
        get() {
          throw new Error('boom');
        },
      });
      const smPrimary = buttonVariants({ variant: 'primary', size: 'sm' });
      assert.equal(
        buttonVariants(throwingVariant as Parameters<typeof buttonVariants>[0]),
        smPrimary
      );

      // Explicit className and class options still work on valid inputs.
      assert.match(
        buttonVariants({ variant: 'outline', className: 'extra-cls' }),
        /\bextra-cls\b/
      );
      assert.match(
        buttonVariants({ variant: 'outline', class: 'extra-c' }),
        /\bextra-c\b/
      );
    });
  });

  describe('strict asChild === true normalization', () => {
    it('switches to Slot only when asChild is strictly true and renders native button otherwise', () => {
      assert.equal(resolveButtonAsChild(true), true);
      assert.equal(resolveButtonAsChild(false), false);
      assert.equal(resolveButtonAsChild(undefined), false);

      for (const nonTrue of [
        false,
        undefined,
        null,
        'true',
        'false',
        '1',
        '',
        1,
        0,
        {},
        [],
        new Boolean(true),
      ]) {
        assert.equal(
          resolveButtonAsChild(nonTrue),
          false,
          `asChild must treat ${String(nonTrue)} as false`
        );

        // Text child would crash <Slot>, proving strict boolean check keeps native <button>.
        const html = renderToStaticMarkup(
          React.createElement(
            Button,
            { asChild: nonTrue as boolean },
            'Plain text'
          )
        );
        assert.match(html, /^<button\b/);
        assert.match(html, /\bdata-slot="button"/);
        assert.match(html, /\btype="button"/);
        assert.match(html, />Plain text<\/button>$/);
      }

      const slotHtml = renderToStaticMarkup(
        React.createElement(
          Button,
          { asChild: true },
          React.createElement('a', { href: '/deals' }, 'Deals')
        )
      );
      assert.match(slotHtml, /^<a\b/);
      assert.match(slotHtml, /\bhref="\/deals"/);
      assert.match(slotHtml, /\bdata-slot="button"/);
      assert.doesNotMatch(slotHtml, /\btype=/);
    });
  });

  describe('ref sanitization on native button and asChild Slot', () => {
    it('preserves valid callback refs and writable ref objects with identical references', () => {
      const callbackRef: React.RefCallback<HTMLButtonElement> = () => () => {};
      const createRefObj = React.createRef<HTMLButtonElement>();
      const mutableObjRef: React.MutableRefObject<HTMLButtonElement | null> = {
        current: null,
      };
      const undefinedCurrentRef: {
        current: HTMLButtonElement | null | undefined;
      } = { current: undefined };
      const nullProtoRef = Object.create(null) as {
        current: HTMLButtonElement | null;
      };
      nullProtoRef.current = null;
      const accessorRef = {};
      let stored: HTMLButtonElement | null = null;
      Object.defineProperty(accessorRef, 'current', {
        get() {
          return stored;
        },
        set(next: HTMLButtonElement | null) {
          stored = next;
        },
      });
      const inheritedWritableProto = {
        current: null as HTMLButtonElement | null,
      };
      const inheritedWritableRef = Object.create(inheritedWritableProto);
      const inheritedSetterProto = {};
      Object.defineProperty(inheritedSetterProto, 'current', {
        set(next: HTMLButtonElement | null) {
          stored = next;
        },
      });
      const inheritedSetterRef = Object.preventExtensions(
        Object.create(inheritedSetterProto)
      );

      for (const validRef of [
        callbackRef,
        createRefObj,
        mutableObjRef,
        undefinedCurrentRef,
        nullProtoRef,
        accessorRef,
        inheritedWritableRef,
        inheritedSetterRef,
      ]) {
        assert.equal(
          sanitizeButtonRef(validRef),
          validRef,
          'valid ref must pass through with identical reference'
        );

        const nativeEl = Button({
          ref: validRef as React.Ref<HTMLButtonElement>,
          children: 'Save',
        });
        assert.equal(
          (nativeEl.props as { ref?: unknown }).ref,
          validRef,
          'Button must forward valid ref unchanged on native <button>'
        );

        const slotEl = Button({
          asChild: true,
          ref: validRef as React.Ref<HTMLButtonElement>,
          children: React.createElement('a', { href: '#save' }, 'Save'),
        });
        assert.equal(
          (slotEl.props as { ref?: unknown }).ref,
          validRef,
          'Button must forward valid ref unchanged on <Slot>'
        );
      }
    });

    it('drops frozen, read-only, getter-only, non-extensible, non-ref, primitive, array, and hostile proxy refs', () => {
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
      const emptyAccessorRef = {};
      Object.defineProperty(emptyAccessorRef, 'current', {
        get: undefined,
        set: undefined,
      });
      const inheritedNonWritable = Object.create(nonWritableRef);
      const inheritedGetterOnly = Object.create(getterOnlyRef);
      const inheritedEmptyAccessor = Object.create(emptyAccessorRef);
      const nonExtensibleInheritedData = Object.preventExtensions(
        Object.create({ current: null })
      );
      const throwingProxy = new Proxy(
        {},
        {
          getOwnPropertyDescriptor() {
            throw new Error('trap boom');
          },
          isExtensible() {
            throw new Error('trap boom');
          },
          getPrototypeOf() {
            throw new Error('trap boom');
          },
        }
      );

      const invalidRefs: unknown[] = [
        null,
        undefined,
        'legacy-string-ref',
        42,
        true,
        Symbol('ref'),
        [],
        {},
        { foo: 'bar' },
        new Date(),
        frozenRef,
        Object.seal({}),
        Object.preventExtensions({}),
        nonWritableRef,
        getterOnlyRef,
        emptyAccessorRef,
        inheritedNonWritable,
        inheritedGetterOnly,
        inheritedEmptyAccessor,
        nonExtensibleInheritedData,
        makeRevokedProxy({ current: null }),
        throwingProxy,
      ];

      for (const badRef of invalidRefs) {
        assert.equal(
          sanitizeButtonRef(badRef),
          undefined,
          'malformed or frozen ref must be sanitized to undefined'
        );

        const nativeEl = Button({
          ref: badRef as React.Ref<HTMLButtonElement>,
          children: 'Safe button',
        });
        assert.equal(
          (nativeEl.props as { ref?: unknown }).ref,
          undefined,
          'Button must not pass malformed or frozen ref to <button>'
        );
        assert.match(
          renderToStaticMarkup(nativeEl),
          /^<button\b[^>]*data-slot="button"/
        );

        const slotEl = Button({
          asChild: true,
          ref: badRef as React.Ref<HTMLButtonElement>,
          children: React.createElement('a', { href: '#safe' }, 'Safe link'),
        });
        assert.equal(
          (slotEl.props as { ref?: unknown }).ref,
          undefined,
          'Button must not pass malformed or frozen ref to <Slot>'
        );
        assert.match(
          renderToStaticMarkup(slotEl),
          /^<a\b[^>]*data-slot="button"/
        );
      }
    });
  });

  describe('0-byte SSR HTML preservation on valid inputs', () => {
    it('emits identical compact HTML and classes for valid native and asChild Button renders', () => {
      const defaultBtnHtml = renderToStaticMarkup(
        React.createElement(Button, null, 'Buy now')
      );
      assert.equal(
        defaultBtnHtml,
        '<button data-slot="button" type="button" class="rounded-[var(--rate-radius-btn)] bg-brand text-brand-fg hover:bg-brand-hover hover:text-brand-fg px-[16px] text-[14px] leading-tight h-10">Buy now</button>'
      );

      const withAttrsBtnHtml = renderToStaticMarkup(
        React.createElement(
          Button,
          {
            type: 'submit',
            disabled: true,
            ...({ 'data-testid': 'cta-submit' } as Record<string, string>),
          },
          'Submit'
        )
      );
      assert.equal(
        withAttrsBtnHtml,
        '<button data-slot="button" type="submit" class="rounded-[var(--rate-radius-btn)] bg-brand text-brand-fg hover:bg-brand-hover hover:text-brand-fg px-[16px] text-[14px] leading-tight h-10" disabled="" data-testid="cta-submit">Submit</button>'
      );

      const outlineSmAnchorHtml = renderToStaticMarkup(
        React.createElement(
          Button,
          { variant: 'outline', size: 'sm', asChild: true },
          React.createElement('a', { href: '#offers' }, 'Compare offers')
        )
      );
      assert.equal(
        outlineSmAnchorHtml,
        '<a href="#offers" data-slot="button" class="rounded-[var(--rate-radius-btn)] bg-surface text-fg-primary border-border-strong hover:bg-elevated hover:text-fg-primary px-3.5 text-[13px] leading-tight h-9">Compare offers</a>'
      );
    });
  });
});
