import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  Badge,
  badgeVariants,
  omitControlledBadgeProps,
  resolveBadgeAsChild,
  resolveBadgeVariant,
  sanitizeBadgeRef,
  type BadgeProps,
  type BadgeVariant,
} from '../badge';

const HERE = dirname(fileURLToPath(import.meta.url));
const BADGE_PATH = join(HERE, '..', 'badge.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

// Compile-time type guards: React 19 ref forwarding, variant props, asChild,
// and standard span element props remain intact on BadgeProps.
type AssertTrue<T extends true> = T;
type _BadgeHasRef = AssertTrue<'ref' extends keyof BadgeProps ? true : false>;
type _BadgeHasVariant = AssertTrue<
  'variant' extends keyof BadgeProps ? true : false
>;
type _BadgeHasAsChild = AssertTrue<
  'asChild' extends keyof BadgeProps ? true : false
>;
type _BadgeHasTitle = AssertTrue<
  'title' extends keyof BadgeProps ? true : false
>;
type _BadgeVariantExact = AssertTrue<
  BadgeVariant extends
    | 'default'
    | 'secondary'
    | 'brand'
    | 'info'
    | 'success'
    | 'warning'
    | 'danger'
    | 'outline'
    ? true
    : false
>;

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

describe('Badge Wave 184 hardening (DOS/Rate#5848)', () => {
  describe('static source hygiene, RSC invariants, and prop precedence', () => {
    it('keeps badge.tsx and tests free of em/en-dashes, hex literals, 10-point strings, client directives, and hooks', () => {
      const tenScaleRe = new RegExp(`/${'10'}`);
      for (const filePath of [BADGE_PATH, TEST_PATH]) {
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

      const badgeSrc = readFileSync(BADGE_PATH, 'utf8');
      const badgeCode = stripComments(badgeSrc);

      assert.doesNotMatch(
        badgeCode,
        /#[0-9a-f]{3,8}/i,
        'badge.tsx must contain zero hardcoded hex colors'
      );
      assert.doesNotMatch(
        badgeSrc,
        /['"]use client['"]/,
        'badge.tsx must stay strictly server-compatible without a use client directive'
      );
      assert.doesNotMatch(
        badgeSrc,
        /\bReact\.use[A-Z]\w*|\buse(?:State|Effect|LayoutEffect|Ref|Memo|Callback|Context|Reducer|Id|Transition|DeferredValue|SyncExternalStore|InsertionEffect|ImperativeHandle)\s*\(/,
        'badge.tsx must not invoke React hooks'
      );
      assert.match(
        badgeCode,
        /FORBIDDEN_BADGE_PROP_KEYS\s*=\s*new Set<string>\(\[[\s\S]*?'__proto__'[\s\S]*?'constructor'[\s\S]*?'prototype'[\s\S]*?\]\)/,
        'badge.tsx must declare FORBIDDEN_BADGE_PROP_KEYS for __proto__, constructor, and prototype'
      );
      assert.doesNotMatch(
        badgeCode,
        /Object\.defineProperty\(next,\s*key,/,
        'badge.tsx must strip __proto__ instead of forwarding it via Object.defineProperty'
      );
      assert.ok(
        badgeSrc.includes('rounded-[6px]'),
        'badge.tsx must preserve unified 6px radius'
      );
      assert.ok(
        badgeSrc.includes('ref={ref}'),
        'badge.tsx must preserve ref={ref} forwarding on native <span>'
      );
    });

    it('sanitizes and destructures all controlled props while preserving exact SSR attribute ordering', () => {
      const badgeSrc = readFileSync(BADGE_PATH, 'utf8');
      const fnStart = badgeSrc.indexOf('function Badge(');
      assert.ok(fnStart !== -1, 'badge.tsx must define function Badge(');
      const body = badgeSrc.slice(fnStart);

      assert.match(
        body,
        /omitControlledBadgeProps\(/,
        'Badge must sanitize incoming props via omitControlledBadgeProps'
      );
      for (const destructured of [
        'className,',
        'variant,',
        'asChild,',
        'ref: callerRef,',
        '...safeProps',
      ]) {
        assert.ok(
          body.includes(destructured),
          `Badge must destructure ${destructured} from sanitized props`
        );
      }

      const slotStart = body.indexOf('<Slot');
      const slotEnd = body.indexOf('/>', slotStart);
      assert.ok(slotStart !== -1 && slotEnd !== -1, 'Badge must render <Slot>');
      const slotJsx = body.slice(slotStart, slotEnd);
      const slotRefIdx = slotJsx.indexOf(
        'ref={ref as React.Ref<HTMLElement> | undefined}'
      );
      const slotDataIdx = slotJsx.indexOf('data-slot="badge"');
      const slotSpreadIdx = slotJsx.indexOf('{...safeProps}');
      const slotClassIdx = slotJsx.indexOf('className={resolvedClassName}');
      assert.ok(
        slotRefIdx !== -1 &&
          slotDataIdx > slotRefIdx &&
          slotSpreadIdx > slotDataIdx &&
          slotClassIdx > slotSpreadIdx,
        '<Slot> must preserve exact attribute ordering (ref, data-slot="badge", {...safeProps}, className)'
      );

      const nativeStart = body.indexOf('<span');
      const nativeEnd = body.indexOf('/>', nativeStart);
      assert.ok(
        nativeStart !== -1 && nativeEnd !== -1,
        'Badge must render <span>'
      );
      const nativeJsx = body.slice(nativeStart, nativeEnd);
      const nativeRefIdx = nativeJsx.indexOf('ref={ref}');
      const nativeDataIdx = nativeJsx.indexOf('data-slot="badge"');
      const nativeSpreadIdx = nativeJsx.indexOf('{...safeProps}');
      const nativeClassIdx = nativeJsx.indexOf('className={resolvedClassName}');
      assert.ok(
        nativeRefIdx !== -1 &&
          nativeDataIdx > nativeRefIdx &&
          nativeSpreadIdx > nativeDataIdx &&
          nativeClassIdx > nativeSpreadIdx,
        '<span> must preserve exact attribute ordering (ref, data-slot="badge", {...safeProps}, className)'
      );
    });
  });

  describe('prototype pollution, controlled attribute stripping, and throwing getters', () => {
    it('strips own __proto__, constructor, prototype, and data-slot (case-insensitive) without mutating caller input', () => {
      const parsed = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","DATA-SLOT":"SPOOF","Data-Slot":"Spoof","dAtA-sLoT":"sPoOf","id":"kept-id","data-testid":"kept-testid","aria-label":"Verified"}'
      ) as Record<string, unknown>;

      const safe = omitControlledBadgeProps(parsed);
      assert.equal(Object.getPrototypeOf(safe), Object.prototype);
      assert.equal((safe as { polluted?: unknown }).polluted, undefined);
      for (const stripped of [
        '__proto__',
        'constructor',
        'prototype',
        'data-slot',
        'DATA-SLOT',
        'Data-Slot',
        'dAtA-sLoT',
      ]) {
        assert.equal(
          Object.hasOwn(safe, stripped),
          false,
          `omitControlledBadgeProps must strip ${stripped}`
        );
      }
      assert.equal(safe.id, 'kept-id');
      assert.equal(safe['data-testid'], 'kept-testid');
      assert.equal(safe['aria-label'], 'Verified');

      // Caller input must remain untouched.
      assert.equal(Object.hasOwn(parsed, '__proto__'), true);
      assert.deepEqual(parsed['__proto__'], { polluted: true });
      assert.equal(parsed.constructor, 'x');
      assert.equal(parsed.prototype, 'y');
      assert.equal(parsed['data-slot'], 'spoof');
    });

    it('filters skipped keys before invoking getters and tolerates throwing getters, arrays, primitives, and revoked proxies', () => {
      const invoked: string[] = [];
      const hostile = Object.create(null) as Record<string, unknown>;
      hostile.id = 'safe-badge';

      for (const skippedKey of [
        '__proto__',
        'constructor',
        'prototype',
        'data-slot',
        'DATA-SLOT',
        'Data-Slot',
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
        'asChild',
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

      const sanitized = omitControlledBadgeProps(hostile);
      assert.deepEqual(sanitized, { id: 'safe-badge' });
      assert.equal(Object.getPrototypeOf(sanitized), Object.prototype);
      assert.deepEqual(
        invoked,
        [],
        'skipped prototype and controlled keys must be filtered before reading props[key]'
      );

      // Direct Badge invocation with throwing getters renders safe default span.
      const hostileHtml = renderToStaticMarkup(
        Badge(hostile as unknown as BadgeProps)
      );
      assert.match(hostileHtml, /^<span\b/);
      assert.match(hostileHtml, /\bid="safe-badge"/);
      assert.match(hostileHtml, /\bdata-slot="badge"/);
      assert.match(hostileHtml, /\bbg-elevated\b/);
      assert.match(hostileHtml, /\brounded-\[6px\]/);

      const revoked = makeRevokedProxy({ id: 'ok', variant: 'success' });
      assert.deepEqual(omitControlledBadgeProps(null), {});
      assert.deepEqual(omitControlledBadgeProps(undefined), {});
      assert.deepEqual(
        omitControlledBadgeProps([] as unknown as Record<string, unknown>),
        {}
      );
      assert.deepEqual(
        omitControlledBadgeProps('bad' as unknown as Record<string, unknown>),
        {}
      );
      assert.deepEqual(omitControlledBadgeProps(revoked), {});

      for (const badProps of [null, undefined, [], 'bad', 42, revoked]) {
        const html = renderToStaticMarkup(
          Badge(badProps as unknown as BadgeProps)
        );
        assert.match(html, /^<span\b[^>]*data-slot="badge"/);
        assert.match(html, /\bbg-elevated\b/);
        assert.match(html, /\brounded-\[6px\]/);
      }
    });

    it('prevents data-slot overwrites and prototype leaks during SSR on both native span and asChild Slot', () => {
      const nativeHtml = renderToStaticMarkup(
        Badge(
          JSON.parse(
            '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","DATA-SLOT":"SPOOF","id":"b-1","children":"Verified"}'
          ) as BadgeProps
        )
      );
      assert.match(nativeHtml, /^<span\b/);
      assert.match(nativeHtml, /\bid="b-1"/);
      assert.match(nativeHtml, /\bdata-slot="badge"/);
      assert.doesNotMatch(
        nativeHtml,
        /spoof|SPOOF|polluted|constructor=|prototype=/
      );

      const hostileSlotProps = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","DATA-SLOT":"SPOOF","asChild":true,"id":"a-1"}'
      ) as Record<string, unknown>;
      hostileSlotProps.children = React.createElement(
        'a',
        { href: '#merchant' },
        'Trusted'
      );

      const slotHtml = renderToStaticMarkup(
        Badge(hostileSlotProps as unknown as BadgeProps)
      );
      assert.match(slotHtml, /^<a\b/);
      assert.match(slotHtml, /\bid="a-1"/);
      assert.match(slotHtml, /\bhref="#merchant"/);
      assert.match(slotHtml, /\bdata-slot="badge"/);
      assert.doesNotMatch(
        slotHtml,
        /spoof|SPOOF|polluted|constructor=|prototype=/
      );
    });
  });

  describe('variant own-key allowlist validation', () => {
    it('accepts all valid variants and falls back to default for prototype keys and invalid values', () => {
      const validVariants: BadgeVariant[] = [
        'default',
        'secondary',
        'brand',
        'info',
        'success',
        'warning',
        'danger',
        'outline',
      ];
      for (const variant of validVariants) {
        assert.equal(resolveBadgeVariant(variant), variant);
      }

      const defaultClasses = badgeVariants({ variant: 'default' });
      assert.match(defaultClasses, /\brounded-\[6px\]/);
      assert.match(defaultClasses, /\bbg-elevated\b/);
      assert.match(defaultClasses, /\btext-fg-primary\b/);
      assert.match(defaultClasses, /\bborder-border-strong\b/);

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
        assert.equal(
          resolveBadgeVariant(bad),
          'default',
          `resolveBadgeVariant must fall back to default for ${String(bad)}`
        );

        const classes = badgeVariants({
          variant: bad as BadgeProps['variant'],
        });
        assert.equal(
          classes,
          defaultClasses,
          `badgeVariants must fall back to default classes for ${String(bad)}`
        );

        const html = renderToStaticMarkup(
          React.createElement(
            Badge,
            { variant: bad as BadgeProps['variant'] },
            'Fallback'
          )
        );
        assert.match(html, /^<span\b/);
        assert.match(html, /\bdata-slot="badge"/);
        assert.match(html, /\bbg-elevated\b/);
        assert.match(html, /\btext-fg-primary\b/);
        assert.match(html, /\brounded-\[6px\]/);
      }
    });

    it('guards badgeVariants against throwing getters, revoked proxies, arrays, primitives, and inherited prototype keys', () => {
      const defaultClasses = badgeVariants();

      assert.equal(
        badgeVariants(null as unknown as Parameters<typeof badgeVariants>[0]),
        defaultClasses
      );
      assert.equal(
        badgeVariants(
          undefined as unknown as Parameters<typeof badgeVariants>[0]
        ),
        defaultClasses
      );
      assert.equal(
        badgeVariants([] as unknown as Parameters<typeof badgeVariants>[0]),
        defaultClasses
      );
      assert.equal(
        badgeVariants('bad' as unknown as Parameters<typeof badgeVariants>[0]),
        defaultClasses
      );
      assert.equal(
        badgeVariants(
          makeRevokedProxy({ variant: 'danger' }) as unknown as Parameters<
            typeof badgeVariants
          >[0]
        ),
        defaultClasses
      );

      // Inherited properties must not override defaults.
      const inherited = Object.create({
        variant: 'danger',
        className: 'inherited-cls',
      }) as Parameters<typeof badgeVariants>[0];
      assert.equal(badgeVariants(inherited), defaultClasses);

      // Throwing getter on variant falls back to default without dropping sibling valid className.
      const throwingVariant = { className: 'extra-cls' };
      Object.defineProperty(throwingVariant, 'variant', {
        enumerable: true,
        get() {
          throw new Error('boom');
        },
      });
      assert.equal(
        badgeVariants(throwingVariant as Parameters<typeof badgeVariants>[0]),
        badgeVariants({ variant: 'default', className: 'extra-cls' })
      );

      // Throwing getter on className preserves valid variant.
      const throwingClass = { variant: 'success' as const };
      Object.defineProperty(throwingClass, 'className', {
        enumerable: true,
        get() {
          throw new Error('boom');
        },
      });
      assert.equal(
        badgeVariants(throwingClass as Parameters<typeof badgeVariants>[0]),
        badgeVariants({ variant: 'success' })
      );

      // Explicit className and class options still work on valid inputs.
      assert.match(
        badgeVariants({ variant: 'outline', className: 'extra-cls' }),
        /\bextra-cls\b/
      );
      assert.match(
        badgeVariants({ variant: 'outline', class: 'extra-c' }),
        /\bextra-c\b/
      );
    });
  });

  describe('strict asChild === true normalization', () => {
    it('switches to Slot only when asChild is strictly true and renders native span otherwise', () => {
      assert.equal(resolveBadgeAsChild(true), true);
      assert.equal(resolveBadgeAsChild(false), false);
      assert.equal(resolveBadgeAsChild(undefined), false);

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
          resolveBadgeAsChild(nonTrue),
          false,
          `asChild must treat ${String(nonTrue)} as false`
        );

        // Text child would crash <Slot>, proving strict boolean check keeps native <span>.
        const html = renderToStaticMarkup(
          React.createElement(
            Badge,
            { asChild: nonTrue as boolean },
            'Plain text'
          )
        );
        assert.match(html, /^<span\b/);
        assert.match(html, /\bdata-slot="badge"/);
        assert.match(html, />Plain text<\/span>$/);
      }

      const slotHtml = renderToStaticMarkup(
        React.createElement(
          Badge,
          { asChild: true, variant: 'brand' },
          React.createElement('a', { href: '/deals' }, 'Deals')
        )
      );
      assert.match(slotHtml, /^<a\b/);
      assert.match(slotHtml, /\bhref="\/deals"/);
      assert.match(slotHtml, /\bdata-slot="badge"/);
      assert.match(slotHtml, /\bbg-brand-bg\b/);
    });
  });

  describe('ref sanitization on native span and asChild Slot', () => {
    it('preserves valid callback refs, writable ref objects, and setter-backed frozen refs with identical references', () => {
      const callbackRef: React.RefCallback<HTMLSpanElement> = () => () => {};
      const createRefObj = React.createRef<HTMLSpanElement>();
      const mutableObjRef: React.MutableRefObject<HTMLSpanElement | null> = {
        current: null,
      };
      const undefinedCurrentRef: {
        current: HTMLSpanElement | null | undefined;
      } = { current: undefined };
      const sealedObjRef = Object.seal({
        current: null as HTMLSpanElement | null,
      });
      const nullProtoRef = Object.create(null) as {
        current: HTMLSpanElement | null;
      };
      nullProtoRef.current = null;

      let stored: HTMLSpanElement | null = null;
      const accessorRef = {};
      Object.defineProperty(accessorRef, 'current', {
        get() {
          return stored;
        },
        set(next: HTMLSpanElement | null) {
          stored = next;
        },
      });

      const frozenSetterRef = {};
      Object.defineProperty(frozenSetterRef, 'current', {
        get() {
          return stored;
        },
        set(next: HTMLSpanElement | null) {
          stored = next;
        },
      });
      Object.freeze(frozenSetterRef);

      const inheritedWritableProto = {
        current: null as HTMLSpanElement | null,
      };
      const inheritedWritableRef = Object.create(inheritedWritableProto);

      const inheritedSetterProto = {};
      Object.defineProperty(inheritedSetterProto, 'current', {
        set(next: HTMLSpanElement | null) {
          stored = next;
        },
      });
      const inheritedSetterRef = Object.preventExtensions(
        Object.create(inheritedSetterProto)
      );
      const frozenInheritedSetterRef = Object.freeze(
        Object.create(inheritedSetterProto)
      );

      for (const validRef of [
        callbackRef,
        createRefObj,
        mutableObjRef,
        undefinedCurrentRef,
        sealedObjRef,
        nullProtoRef,
        accessorRef,
        frozenSetterRef,
        inheritedWritableRef,
        inheritedSetterRef,
        frozenInheritedSetterRef,
      ]) {
        assert.equal(
          sanitizeBadgeRef(validRef),
          validRef,
          'valid ref must pass through with identical reference'
        );

        const nativeEl = Badge({
          ref: validRef as React.Ref<HTMLSpanElement>,
          children: 'Trusted',
        });
        assert.equal(
          (nativeEl.props as { ref?: unknown }).ref,
          validRef,
          'Badge must forward valid ref unchanged on native <span>'
        );

        const slotEl = Badge({
          asChild: true,
          ref: validRef as React.Ref<HTMLSpanElement>,
          children: React.createElement('a', { href: '#trust' }, 'Trusted'),
        });
        assert.equal(
          (slotEl.props as { ref?: unknown }).ref,
          validRef,
          'Badge must forward valid ref unchanged on <Slot>'
        );
      }
    });

    it('drops frozen data, read-only, getter-only, non-extensible, non-ref, primitive, array, deep-proto, and hostile proxy refs', () => {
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
      const frozenGetterOnlyRef = Object.freeze(
        Object.defineProperty({}, 'current', {
          get() {
            return null;
          },
        })
      );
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
      const frozenInheritedData = Object.freeze(
        Object.create({ current: null })
      );

      let deepProto: object = { current: null };
      for (let i = 0; i < 40; i += 1) {
        deepProto = Object.create(deepProto);
      }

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
        frozenGetterOnlyRef,
        emptyAccessorRef,
        inheritedNonWritable,
        inheritedGetterOnly,
        inheritedEmptyAccessor,
        nonExtensibleInheritedData,
        frozenInheritedData,
        deepProto,
        makeRevokedProxy({ current: null }),
        throwingProxy,
      ];

      for (const badRef of invalidRefs) {
        assert.equal(
          sanitizeBadgeRef(badRef),
          undefined,
          'malformed or frozen data ref must be sanitized to undefined'
        );

        const nativeEl = Badge({
          ref: badRef as React.Ref<HTMLSpanElement>,
          children: 'Safe badge',
        });
        assert.equal(
          (nativeEl.props as { ref?: unknown }).ref,
          undefined,
          'Badge must not pass malformed or frozen ref to <span>'
        );
        assert.match(
          renderToStaticMarkup(nativeEl),
          /^<span\b[^>]*data-slot="badge"/
        );

        const slotEl = Badge({
          asChild: true,
          ref: badRef as React.Ref<HTMLSpanElement>,
          children: React.createElement('a', { href: '#safe' }, 'Safe link'),
        });
        assert.equal(
          (slotEl.props as { ref?: unknown }).ref,
          undefined,
          'Badge must not pass malformed or frozen ref to <Slot>'
        );
        assert.match(
          renderToStaticMarkup(slotEl),
          /^<a\b[^>]*data-slot="badge"/
        );
      }
    });
  });

  describe('0-byte SSR HTML preservation and exact attribute ordering on valid inputs', () => {
    it('emits identical compact HTML and attribute order for valid native and asChild Badge renders', () => {
      const defaultBadgeHtml = renderToStaticMarkup(
        React.createElement(Badge, null, 'Verified')
      );
      assert.equal(
        defaultBadgeHtml,
        '<span data-slot="badge" class="rounded-[6px] bg-elevated text-fg-primary border-border-strong">Verified</span>'
      );

      const withAttrsBadgeHtml = renderToStaticMarkup(
        React.createElement(
          Badge,
          {
            variant: 'warning',
            id: 'b-warn',
            ...({ 'data-testid': 'badge-warn' } as Record<string, string>),
            className: 'ml-1',
          },
          'Chua du mau'
        )
      );
      assert.equal(
        withAttrsBadgeHtml,
        '<span data-slot="badge" id="b-warn" data-testid="badge-warn" class="rounded-[6px] bg-status-warn-bg text-status-warn-fg border-status-warn-fg/25 ml-1">Chua du mau</span>'
      );

      const successLinkHtml = renderToStaticMarkup(
        React.createElement(
          Badge,
          { variant: 'success', asChild: true, id: 'b-link' },
          React.createElement('a', { href: '/merchants/1' }, 'Tin cay 95%')
        )
      );
      assert.equal(
        successLinkHtml,
        '<a href="/merchants/1" data-slot="badge" id="b-link" class="rounded-[6px] bg-status-good-bg text-status-good-fg border-status-good-fg/25">Tin cay 95%</a>'
      );
    });
  });
});
