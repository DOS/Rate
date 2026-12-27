import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { VariantProps } from 'class-variance-authority';

import {
  Select,
  omitControlledSelectProps,
  resolveSelectSize,
  selectVariants,
  type SelectProps,
  type SelectSize,
} from '../select';

const HERE = dirname(fileURLToPath(import.meta.url));
const SELECT_PATH = join(HERE, '..', 'select.tsx');
const SELECT_CSS_PATH = join(HERE, '..', 'select.module.css');
const TEST_PATH = fileURLToPath(import.meta.url);

// Compile-time guards: SelectSize, VariantProps<typeof selectVariants>, and SelectProps.
type AssertTrue<T extends true> = T;
type _SelectSizeUnion = AssertTrue<
  SelectSize extends 'sm' | 'default'
    ? 'sm' | 'default' extends SelectSize
      ? true
      : false
    : false
>;
type _SelectVariantSize = VariantProps<typeof selectVariants>['size'];
type _HasSmVariant = AssertTrue<'sm' extends _SelectVariantSize ? true : false>;
type _HasDefaultVariant = AssertTrue<
  'default' extends _SelectVariantSize ? true : false
>;
type _SelectPropsUsesSelectSize = AssertTrue<
  Exclude<SelectProps['size'], undefined> extends SelectSize ? true : false
>;
type _HasCallerRef = AssertTrue<'ref' extends keyof SelectProps ? true : false>;

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

describe('Select Wave 176 hardening (DOS/Rate#5736)', () => {
  describe('static source guards, RSC compatibility, and hygiene invariants', () => {
    it('contains zero em-dashes, en-dashes, HTML dash entities, hardcoded hex colors, or 10-point rating strings', () => {
      const tenScaleRe = new RegExp(`/${'10'}`);
      for (const filePath of [SELECT_PATH, SELECT_CSS_PATH, TEST_PATH]) {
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

      const selectCode = stripComments(readFileSync(SELECT_PATH, 'utf8'));
      assert.doesNotMatch(
        selectCode,
        /#[0-9a-f]{3,8}/i,
        'select.tsx must contain zero hardcoded hex colors'
      );

      const cssCode = stripComments(readFileSync(SELECT_CSS_PATH, 'utf8'));
      assert.doesNotMatch(
        cssCode,
        /#[0-9a-f]{3,8}/i,
        'select.module.css must contain zero hardcoded hex colors'
      );
    });

    it('keeps select.tsx strictly RSC-compatible with no use client directive and no React hooks', () => {
      const selectSrc = readFileSync(SELECT_PATH, 'utf8');
      assert.doesNotMatch(
        selectSrc,
        /['"]use client['"]/,
        'select.tsx must not include a use client directive'
      );
      assert.doesNotMatch(
        selectSrc,
        /\bReact\.use[A-Z]\w*|\buse(?:State|Effect|LayoutEffect|Ref|Memo|Callback|Context|Reducer|Id|Transition|DeferredValue|SyncExternalStore|InsertionEffect|ImperativeHandle)\s*\(/,
        'select.tsx must not call React hooks so RSC callers render cleanly'
      );
    });

    it('places sanitized spread props before managed attributes and uses Object.hasOwn allowlist', () => {
      const selectSrc = readFileSync(SELECT_PATH, 'utf8');
      assert.match(selectSrc, /Object\.hasOwn\(SELECT_SIZE_ALLOWLIST,/);
      assert.match(selectSrc, /FORBIDDEN_SELECT_PROP_KEYS/);
      assert.doesNotMatch(selectSrc, /Object\.defineProperty\(next,\s*key,/);

      const selectFnStart = selectSrc.indexOf('function Select(');
      assert.ok(selectFnStart !== -1, 'select.tsx must define function Select');
      const jsxMatch = selectSrc
        .slice(selectFnStart)
        .match(/<select\b[\s\S]*?\/>/);
      assert.ok(jsxMatch, 'Select must render a native <select> element');
      const selectJsx = jsxMatch[0];
      const safeSpreadIdx = selectJsx.indexOf('{...safeProps}');
      assert.ok(safeSpreadIdx !== -1, 'Select must spread {...safeProps}');
      for (const managed of [
        'data-slot="select"',
        'data-size={resolvedSize}',
        'aria-label={resolvedAriaLabel}',
        'aria-labelledby={resolvedAriaLabelledBy}',
        'aria-describedby={resolvedAriaDescribedBy}',
        'className={cn(',
      ]) {
        const idx = selectJsx.indexOf(managed);
        assert.ok(
          idx > safeSpreadIdx,
          `Select <select> must place ${managed} after {...safeProps}`
        );
      }
    });
  });

  describe('resolveSelectSize', () => {
    it('accepts valid SelectSize literals and falls back to default for invalid, non-string, or prototype keys', () => {
      assert.equal(resolveSelectSize('sm'), 'sm');
      assert.equal(resolveSelectSize('default'), 'default');

      const invalidValues: unknown[] = [
        undefined,
        null,
        '',
        '   ',
        'md',
        'lg',
        'invalid',
        'SM',
        'DEFAULT',
        ' sm ',
        ' default ',
        '__proto__',
        'constructor',
        'toString',
        'valueOf',
        'hasOwnProperty',
        'isPrototypeOf',
        'prototype',
        0,
        1,
        123,
        NaN,
        true,
        false,
        {},
        [],
        Symbol('sm'),
        makeRevokedProxy({}),
        {
          toString() {
            throw new Error('must not coerce via toString');
          },
          valueOf() {
            throw new Error('must not coerce via valueOf');
          },
        },
      ];

      for (const candidate of invalidValues) {
        assert.equal(resolveSelectSize(candidate), 'default');
      }
    });
  });

  describe('selectVariants', () => {
    it('returns height/padding/text classes and semantic aria-invalid token for valid sizes', () => {
      const smClasses = selectVariants({ size: 'sm' });
      assert.match(smClasses, /\bh-9\b/);
      assert.ok(smClasses.includes('px-[10px]'));
      assert.ok(smClasses.includes('text-[13px]'));
      assert.ok(
        smClasses.includes('aria-invalid:border-[var(--rate-status-bad-fg)]')
      );

      const defaultClasses = selectVariants({ size: 'default' });
      assert.match(defaultClasses, /\bh-10\b/);
      assert.ok(defaultClasses.includes('px-[12px]'));
      assert.ok(defaultClasses.includes('text-[14px]'));
      assert.ok(
        defaultClasses.includes(
          'aria-invalid:border-[var(--rate-status-bad-fg)]'
        )
      );

      assert.equal(selectVariants(), defaultClasses);
      assert.equal(selectVariants({}), defaultClasses);
      assert.equal(selectVariants({ size: undefined }), defaultClasses);
    });

    it('falls back to default classes without dropping height/padding on null, unknown, prototype, or hostile inputs', () => {
      const defaultClasses = selectVariants({ size: 'default' });

      const badSizes: unknown[] = [
        null,
        '',
        'lg',
        '__proto__',
        'constructor',
        'toString',
        'valueOf',
        'hasOwnProperty',
        0,
        false,
        {},
        [],
      ];

      for (const bad of badSizes) {
        const classes = selectVariants({ size: bad as SelectSize });
        assert.equal(classes, defaultClasses);
        assert.match(classes, /\bh-10\b/);
        assert.ok(classes.includes('px-[12px]'));
      }

      assert.equal(
        selectVariants(null as unknown as Parameters<typeof selectVariants>[0]),
        defaultClasses
      );
      assert.equal(
        selectVariants(
          makeRevokedProxy({}) as unknown as Parameters<
            typeof selectVariants
          >[0]
        ),
        defaultClasses
      );

      const throwingOptions = {};
      Object.defineProperty(throwingOptions, 'size', {
        enumerable: true,
        get() {
          throw new Error('size getter exploded');
        },
      });
      assert.equal(
        selectVariants(throwingOptions as Parameters<typeof selectVariants>[0]),
        defaultClasses
      );
    });

    it('preserves className and class passthrough alongside normalized size', () => {
      const withClassName = selectVariants({
        size: 'sm',
        className: 'custom-select-class',
      });
      assert.match(withClassName, /\bh-9\b/);
      assert.match(withClassName, /\bcustom-select-class\b/);

      const withClass = selectVariants({
        size: null,
        class: 'extra-class-prop',
      });
      assert.match(withClass, /\bh-10\b/);
      assert.match(withClass, /\bextra-class-prop\b/);
    });

    it('never reads polluted Object.prototype keys as size variants', () => {
      const proto = Object.prototype as Record<string, unknown>;
      const pollutedKey = '__wave176_polluted_size__';
      proto[pollutedKey] = 'polluted-variant-class';
      try {
        const classes = selectVariants({ size: pollutedKey as SelectSize });
        assert.equal(classes, selectVariants({ size: 'default' }));
        assert.equal(classes.includes('polluted-variant-class'), false);
      } finally {
        delete proto[pollutedKey];
      }
    });
  });

  describe('omitControlledSelectProps', () => {
    it('strips data-slot and data-size without mutating caller input and preserves safe props', () => {
      const onChange = () => {};
      const input: Record<string, unknown> = {
        id: 'device-select',
        name: 'device',
        'data-testid': 'device-picker',
        'data-slot': 'spoofed-slot',
        'data-size': 'spoofed-size',
        onChange,
      };

      const filtered = omitControlledSelectProps(input);
      assert.notEqual(filtered, input);
      assert.deepEqual(filtered, {
        id: 'device-select',
        name: 'device',
        'data-testid': 'device-picker',
        onChange,
      });
      assert.equal(input['data-slot'], 'spoofed-slot');
      assert.equal(input['data-size'], 'spoofed-size');
    });

    it('handles null, primitives, arrays, null-proto objects, throwing getters, revoked proxies, and own __proto__', () => {
      assert.deepEqual(omitControlledSelectProps(null), {});
      assert.deepEqual(omitControlledSelectProps(undefined), {});
      assert.deepEqual(
        omitControlledSelectProps('nope' as unknown as Record<string, unknown>),
        {}
      );
      assert.deepEqual(
        omitControlledSelectProps(['a', 'b'] as unknown as Record<
          string,
          unknown
        >),
        {}
      );

      const nullProto = Object.create(null) as Record<string, unknown>;
      nullProto.id = 'np-select';
      nullProto['data-slot'] = 'spoof';
      nullProto['data-size'] = 'sm';
      const filteredNullProto = omitControlledSelectProps(nullProto);
      assert.deepEqual(filteredNullProto, { id: 'np-select' });
      assert.equal(Object.getPrototypeOf(filteredNullProto), Object.prototype);

      // Hostile throwing getter WITH controlled keys.
      const hostileWithControlled: Record<string, unknown> = {
        id: 'safe-prop',
        'data-slot': 'spoof',
      };
      Object.defineProperty(hostileWithControlled, 'explosive', {
        enumerable: true,
        get() {
          throw new Error('getter exploded');
        },
      });
      assert.deepEqual(omitControlledSelectProps(hostileWithControlled), {
        id: 'safe-prop',
      });

      // Hostile throwing getter WITHOUT controlled keys.
      const hostileWithoutControlled: Record<string, unknown> = {
        id: 'still-safe',
      };
      Object.defineProperty(hostileWithoutControlled, 'explosive', {
        enumerable: true,
        get() {
          throw new Error('getter exploded without controlled keys');
        },
      });
      assert.deepEqual(omitControlledSelectProps(hostileWithoutControlled), {
        id: 'still-safe',
      });

      const revoked = makeRevokedProxy({ id: 'x', 'data-slot': 'spoof' });
      assert.deepEqual(omitControlledSelectProps(revoked), {});

      const parsedWithProto = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","data-size":"sm","id":"safe"}'
      ) as Record<string, unknown>;
      const sanitized = omitControlledSelectProps(parsedWithProto);
      assert.equal(Object.getPrototypeOf(sanitized), Object.prototype);
      assert.equal((sanitized as { polluted?: unknown }).polluted, undefined);
      assert.equal(Object.hasOwn(sanitized, '__proto__'), false);
      assert.equal(Object.hasOwn(sanitized, 'constructor'), false);
      assert.equal(Object.hasOwn(sanitized, 'prototype'), false);
      assert.deepEqual(sanitized, { id: 'safe' });
      assert.equal(Object.hasOwn(parsedWithProto, '__proto__'), true);
      assert.equal(parsedWithProto.constructor, 'x');
      assert.equal(parsedWithProto.prototype, 'y');
    });
  });

  describe('Select SSR rendering', () => {
    it('prevents caller data-slot and data-size from clobbering managed attributes and sets data-size', () => {
      const extraProps = {
        'data-slot': 'spoofed-slot',
        'data-size': 'lg',
        'data-testid': 'preserved-select',
      } as unknown as Partial<SelectProps>;

      const html = renderToStaticMarkup(
        React.createElement(
          Select,
          {
            size: 'sm',
            defaultValue: 'a',
            ...extraProps,
          },
          React.createElement('option', { value: 'a' }, 'Option A'),
          React.createElement(
            'option',
            { value: 'b', disabled: true },
            'Option B'
          )
        )
      );

      assert.match(html, /^<select\b/);
      assert.match(html, /\bdata-slot="select"/);
      assert.doesNotMatch(html, /\bdata-slot="spoofed-slot"/);
      assert.match(html, /\bdata-size="sm"/);
      assert.doesNotMatch(html, /\bdata-size="lg"/);
      assert.match(html, /\bdata-testid="preserved-select"/);
      assert.match(html, /\bh-9\b/);
      assert.match(html, /Option A/);
      assert.match(html, /Option B/);
    });

    it('falls back to data-size="default" and default height/padding on invalid, null, or prototype size values', () => {
      const baselineHtml = renderToStaticMarkup(
        React.createElement(Select, { size: 'default' })
      );
      assert.match(baselineHtml, /\bdata-size="default"/);
      assert.match(baselineHtml, /\bh-10\b/);

      for (const badSize of [
        null,
        'invalid',
        '__proto__',
        'constructor',
        'toString',
        'valueOf',
      ]) {
        const html = renderToStaticMarkup(
          React.createElement(Select, { size: badSize as SelectSize })
        );
        assert.equal(html, baselineHtml);
      }
    });

    it('does not crash when invoked directly with hostile throwing getters or revoked proxy', () => {
      const hostileProps: Record<string, unknown> = {
        id: 'hostile-select',
        size: 'sm',
        'data-slot': 'spoof',
      };
      Object.defineProperty(hostileProps, 'boom', {
        enumerable: true,
        get() {
          throw new Error('hostile prop getter');
        },
      });
      const el = Select(hostileProps as SelectProps);
      const html = renderToStaticMarkup(el);
      assert.match(html, /\bid="hostile-select"/);
      assert.match(html, /\bdata-slot="select"/);
      assert.match(html, /\bdata-size="sm"/);

      const revokedEl = Select(makeRevokedProxy({}) as unknown as SelectProps);
      const revokedHtml = renderToStaticMarkup(revokedEl);
      assert.match(revokedHtml, /\bdata-slot="select"/);
      assert.match(revokedHtml, /\bdata-size="default"/);
    });

    it('normalizes blank/whitespace-only ARIA attributes to omitted and preserves trimmed valid ARIA attributes', () => {
      const blankAriaHtml = renderToStaticMarkup(
        React.createElement(Select, {
          'aria-label': '   \t\n ',
          'aria-labelledby': '',
          'aria-describedby': '   ',
        })
      );
      assert.doesNotMatch(blankAriaHtml, /\baria-label=/);
      assert.doesNotMatch(blankAriaHtml, /\baria-labelledby=/);
      assert.doesNotMatch(blankAriaHtml, /\baria-describedby=/);

      const validAriaHtml = renderToStaticMarkup(
        React.createElement(Select, {
          'aria-label': '  Sort products  ',
          'aria-labelledby': '  sort-heading  ',
          'aria-describedby': '  sort-help  ',
          'aria-invalid': true,
        })
      );
      assert.match(validAriaHtml, /\baria-label="Sort products"/);
      assert.match(validAriaHtml, /\baria-labelledby="sort-heading"/);
      assert.match(validAriaHtml, /\baria-describedby="sort-help"/);
      assert.match(validAriaHtml, /\baria-invalid="true"/);
      assert.ok(
        validAriaHtml.includes(
          'aria-invalid:border-[var(--rate-status-bad-fg)]'
        )
      );
      assert.ok(validAriaHtml.includes('border-[var(--rate-input-border)]'));
    });
  });

  describe('select.module.css Wave 176 hardening guards', () => {
    it('enforces picker scroll bounds, overscroll containment, disabled cursor, and guarded option hover/focus', () => {
      const cssCode = stripComments(readFileSync(SELECT_CSS_PATH, 'utf8'));

      assert.match(
        cssCode,
        /\.select::picker\(select\)\s*\{[^}]*overscroll-behavior:\s*contain;/,
        'select.module.css must set overscroll-behavior: contain on .select::picker(select)'
      );
      assert.match(
        cssCode,
        /\.select::picker\(select\)\s*\{[^}]*max-block-size:\s*min\(20rem,\s*60dvb\);/,
        'select.module.css must set max-block-size: min(20rem, 60dvb) on .select::picker(select)'
      );
      assert.match(
        cssCode,
        /\.select::picker\(select\)\s*\{[^}]*overflow-y:\s*auto;/,
        'select.module.css must set overflow-y: auto on .select::picker(select)'
      );
      assert.match(
        cssCode,
        /\.select:disabled\s*\{[^}]*cursor:\s*not-allowed;[^}]*opacity:\s*0\.5;/,
        'select.module.css must set cursor: not-allowed and opacity: 0.5 on .select:disabled'
      );
      assert.match(
        cssCode,
        /\.select\s+option:not\(:disabled\):hover,\s*\.select\s+option:not\(:disabled\):focus-visible\s*\{[^}]*background-color:\s*var\(--rate-bg-elevated\);/,
        'select.module.css must scope option hover/focus to :not(:disabled)'
      );
      assert.doesNotMatch(
        cssCode,
        /\.select\s+option:hover\b|\.select\s+option:focus-visible\b/,
        'select.module.css must not leave unguarded option:hover or option:focus-visible rules'
      );
      assert.match(
        cssCode,
        /\.select\s+option:disabled\s*\{[^}]*color:\s*var\(--rate-fg-muted\);[^}]*cursor:\s*not-allowed;[^}]*opacity:\s*0\.6;/,
        'select.module.css must style .select option:disabled with --rate-fg-muted, cursor: not-allowed, and opacity: 0.6'
      );
    });
  });
});
