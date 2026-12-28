import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
} from '@/lib/client-guards';
import {
  CATALOG_UI_ICON_NAMES,
  CatalogUiIcon,
  isCatalogUiIconName,
  resolveSvgDimension as resolveCatalogSvgDimension,
  type CatalogUiIconName,
  type CatalogUiIconProps,
} from '../CatalogUiIcon';
import {
  ROUTE_UI_ICON_NAMES,
  RouteUiIcon,
  isRouteUiIconName,
  resolveSvgDimension as resolveRouteSvgDimension,
  type RouteUiIconName,
  type RouteUiIconProps,
} from '../RouteUiIcon';

const HERE = dirname(fileURLToPath(import.meta.url));
const CATALOG_UI_ICON_PATH = join(HERE, '..', 'CatalogUiIcon.tsx');
const ROUTE_UI_ICON_PATH = join(HERE, '..', 'RouteUiIcon.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function assertCleanMarkup(html: string, context: string): void {
  assert.equal(
    HAS_LONE_SURROGATE_RE.test(html),
    false,
    `${context}: must not emit lone UTF-16 surrogates`
  );
  assert.equal(
    HAS_CONTROL_CHAR_RE.test(html),
    false,
    `${context}: must not emit ASCII or C1 control characters`
  );
}

describe('CatalogUiIcon and RouteUiIcon Wave 190 hardening (DOS/Rate#5936)', () => {
  describe('static source hygiene, frozen registries, and RSC safety invariants', () => {
    it('keeps CatalogUiIcon.tsx, RouteUiIcon.tsx, and tests RSC-safe, dash-free, and 5-star compliant', () => {
      const tenScaleRe = new RegExp(`/${'10'}`);

      for (const filePath of [
        CATALOG_UI_ICON_PATH,
        ROUTE_UI_ICON_PATH,
        TEST_PATH,
      ]) {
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

      for (const [label, filePath] of [
        ['CatalogUiIcon.tsx', CATALOG_UI_ICON_PATH],
        ['RouteUiIcon.tsx', ROUTE_UI_ICON_PATH],
      ] as const) {
        const src = readFileSync(filePath, 'utf8');
        const code = stripComments(src);
        assert.doesNotMatch(
          code,
          /['"]use client['"]/,
          `${label} must remain 100% RSC-safe without a use client directive`
        );
        assert.doesNotMatch(
          code,
          /\buse(?:State|Effect|LayoutEffect|Memo|Callback|Ref|Reducer|Context)\s*\(/,
          `${label} must not call client React hooks`
        );
        assert.match(
          code,
          /from\s+['"]@\/lib\/client-guards['"]/,
          `${label} must reuse shared @/lib/client-guards helpers`
        );
        assert.match(
          code,
          /Object\.freeze\(\s*Object\.assign\(\s*Object\.create\(null\)/,
          `${label} must freeze null-prototype icon lookup maps`
        );
        assert.match(
          code,
          /Object\.hasOwn\(/,
          `${label} must guard icon map lookups with Object.hasOwn()`
        );
      }

      assert.equal(
        Object.isFrozen(CATALOG_UI_ICON_NAMES),
        true,
        'CATALOG_UI_ICON_NAMES must be frozen'
      );
      assert.equal(
        Object.isFrozen(ROUTE_UI_ICON_NAMES),
        true,
        'ROUTE_UI_ICON_NAMES must be frozen'
      );
      assert.throws(() => {
        (CATALOG_UI_ICON_NAMES as unknown as string[]).push('evil');
      }, TypeError);
      assert.throws(() => {
        (ROUTE_UI_ICON_NAMES as unknown as string[]).push('evil');
      }, TypeError);
    });
  });

  describe('resolveSvgDimension normalization', () => {
    it('accepts valid positive numbers and CSS lengths, caps huge numbers, and falls back cleanly', () => {
      for (const [label, resolveDim] of [
        ['CatalogUiIcon.resolveSvgDimension', resolveCatalogSvgDimension],
        ['RouteUiIcon.resolveSvgDimension', resolveRouteSvgDimension],
      ] as const) {
        assert.equal(resolveDim(undefined, undefined), '1em', label);
        assert.equal(resolveDim(undefined, 24), 24, label);
        assert.equal(resolveDim(20, 14), 20, label);
        assert.equal(resolveDim(14.5, 10), 14.5, label);
        assert.equal(resolveDim(' 18px ', 14), '18px', label);
        assert.equal(resolveDim('1.25rem', undefined), '1.25rem', label);
        assert.equal(resolveDim('.5em', undefined), '.5em', label);
        assert.equal(resolveDim('100%', undefined), '100%', label);

        // Caps huge finite positive numbers safely.
        assert.equal(resolveDim(100_000, 16), 4_096, label);
        assert.equal(resolveDim(Number.MAX_VALUE, 16), 4_096, label);

        // Falls back to valid secondary when primary is invalid.
        assert.equal(resolveDim(Number.NaN, 22), 22, label);
        assert.equal(resolveDim(Number.POSITIVE_INFINITY, 22), 22, label);
        assert.equal(resolveDim(-16, '1.5em'), '1.5em', label);
        assert.equal(resolveDim(-0, 18), 18, label);
        assert.equal(resolveDim(0, 18), 18, label);
        assert.equal(resolveDim('   ', 18), 18, label);
        assert.equal(resolveDim('16px\u0000', '20px'), '20px', label);
        assert.equal(resolveDim('16px\uD800', '20px'), '20px', label);
        assert.equal(resolveDim(Symbol('16'), 20), 20, label);

        // Falls back to '1em' when both primary and fallback are invalid.
        const badValues: unknown[] = [
          0,
          -0,
          -16,
          Number.NaN,
          Number.POSITIVE_INFINITY,
          Number.NEGATIVE_INFINITY,
          '',
          '   ',
          '0',
          '0px',
          '0.0em',
          '.0px',
          '-1em',
          '-16',
          '+16',
          'NaN',
          'Infinity',
          '1e5px',
          '99999px',
          '16px;fill:red',
          'calc(100% - 2px)',
          'url(#evil)',
          '16px\u0000',
          '16px\uD800',
          '16px\uDFFF',
          '1'.repeat(40) + 'px',
          null,
          undefined,
          true,
          Symbol('dim'),
          {},
          [],
          makeRevokedProxy({}),
        ];
        for (const bad of badValues) {
          assert.equal(resolveDim(bad, bad), '1em', `${label}: bad dimension`);
        }
      }
    });
  });

  describe('CatalogUiIcon runtime hardening', () => {
    it('fails closed on prototype, non-string, control-char, lone-surrogate, Symbol, and hostile name inputs', () => {
      for (const name of CATALOG_UI_ICON_NAMES) {
        assert.equal(isCatalogUiIconName(name), true);
        const html = renderToStaticMarkup(
          React.createElement(CatalogUiIcon, { name })
        );
        assert.match(html, /^<svg\b[^>]*viewBox="0 0 16 16"/);
        assert.match(html, /\bwidth="1em"/);
        assert.match(html, /\bheight="1em"/);
        assert.match(html, /\baria-hidden="true"/);
        assert.doesNotMatch(html, /\bfocusable=/);
        assertCleanMarkup(html, `CatalogUiIcon(${name})`);
      }

      const throwingToString = {
        toString() {
          throw new Error('boom:toString');
        },
        [Symbol.toPrimitive]() {
          throw new Error('boom:toPrimitive');
        },
      };

      const invalidNames: unknown[] = [
        '__proto__',
        'constructor',
        'prototype',
        'toString',
        'valueOf',
        'hasOwnProperty',
        '',
        '   ',
        'unknown',
        'x ',
        ' x',
        'x\u0000',
        'x\uD800',
        'x\uDFFF',
        'x'.repeat(80),
        null,
        undefined,
        0,
        123,
        Number.NaN,
        true,
        Symbol('x'),
        throwingToString,
        {},
        [],
        makeRevokedProxy({}),
      ];

      for (const badName of invalidNames) {
        assert.equal(isCatalogUiIconName(badName), false);
        const html = renderToStaticMarkup(
          React.createElement(CatalogUiIcon, {
            name: badName as unknown as CatalogUiIconName,
          })
        );
        assert.equal(html, '');
      }

      // Direct invocation with hostile props containers returns null cleanly.
      assert.equal(CatalogUiIcon(null as unknown as CatalogUiIconProps), null);
      assert.equal(
        CatalogUiIcon(undefined as unknown as CatalogUiIconProps),
        null
      );
      assert.equal(CatalogUiIcon([] as unknown as CatalogUiIconProps), null);
      assert.equal(
        CatalogUiIcon(
          makeRevokedProxy({ name: 'download' }) as CatalogUiIconProps
        ),
        null
      );

      const inheritedName = Object.create({ name: 'download' });
      assert.equal(
        CatalogUiIcon(inheritedName as unknown as CatalogUiIconProps),
        null
      );

      const throwingNameProps = {};
      Object.defineProperty(throwingNameProps, 'name', {
        enumerable: true,
        get() {
          throw new Error('boom:name');
        },
      });
      assert.equal(
        CatalogUiIcon(throwingNameProps as unknown as CatalogUiIconProps),
        null
      );
    });

    it('sanitizes controlled attributes, fixes ARIA labeling, validates focusable, and normalizes dimensions across inline and sprite glyphs', () => {
      for (const sampleName of [
        'download',
        'bell',
        'starFill',
      ] as const satisfies readonly CatalogUiIconName[]) {
        // Decorative default: aria-hidden="true" and compact SVG without forced focusable.
        const decorativeHtml = renderToStaticMarkup(
          React.createElement(CatalogUiIcon, { name: sampleName })
        );
        assert.match(decorativeHtml, /\baria-hidden="true"/);
        assert.doesNotMatch(decorativeHtml, /\bfocusable=/);
        assert.doesNotMatch(decorativeHtml, /\baria-label=/);

        // Explicit valid focusable="false" is preserved; invalid focusable is dropped.
        const explicitFocusableHtml = renderToStaticMarkup(
          React.createElement(CatalogUiIcon, {
            name: sampleName,
            focusable: 'false',
          })
        );
        assert.match(explicitFocusableHtml, /\baria-hidden="true"/);
        assert.match(explicitFocusableHtml, /\bfocusable="false"/);

        // Valid label drops aria-hidden, sanitizing control chars & lone surrogates.
        const labeledHtml = renderToStaticMarkup(
          React.createElement(CatalogUiIcon, {
            name: sampleName,
            'aria-label': '  Download\u0000\n  CSV\uDFFF\uD800  ',
            className: '  icon-cls\u001B\ttext-sm\uD800 ',
            width: Number.NaN,
            height: -16,
            size: 18,
          })
        );
        assert.doesNotMatch(labeledHtml, /\baria-hidden=/);
        assert.doesNotMatch(labeledHtml, /\bfocusable=/);
        assert.match(labeledHtml, /\baria-label="Download CSV"/);
        assert.match(labeledHtml, /\bclass="icon-cls text-sm"/);
        assert.match(labeledHtml, /\bwidth="18"/);
        assert.match(labeledHtml, /\bheight="18"/);
        assertCleanMarkup(labeledHtml, `CatalogUiIcon(${sampleName}, labeled)`);

        // Labeled icon preserves valid explicit focusable="auto" and drops invalid focusable.
        const labeledFocusableHtml = renderToStaticMarkup(
          React.createElement(CatalogUiIcon, {
            name: sampleName,
            'aria-label': 'Info',
            focusable: 'auto',
          })
        );
        assert.match(labeledFocusableHtml, /\bfocusable="auto"/);

        const labeledBadFocusableHtml = renderToStaticMarkup(
          React.createElement(CatalogUiIcon, {
            name: sampleName,
            'aria-label': 'Info',
            focusable: 'invalid' as unknown as boolean,
          })
        );
        assert.doesNotMatch(labeledBadFocusableHtml, /\bfocusable=/);

        // Empty, whitespace-only, control-only, lone-surrogate-only, or non-string labels keep aria-hidden="true".
        for (const emptyLabel of [
          '',
          '   ',
          '\u0000\u0007\uDFFF\uD800',
          '\uD800',
          '\uDFFF',
          42,
          true,
          Symbol('label'),
          {},
          makeRevokedProxy({}),
        ]) {
          const emptyHtml = renderToStaticMarkup(
            React.createElement(CatalogUiIcon, {
              name: sampleName,
              'aria-label': emptyLabel as unknown as string,
              'aria-labelledby': emptyLabel as unknown as string,
            })
          );
          assert.match(emptyHtml, /\baria-hidden="true"/);
          assert.doesNotMatch(emptyHtml, /\baria-label=/);
          assert.doesNotMatch(emptyHtml, /\baria-labelledby=/);
          assertCleanMarkup(
            emptyHtml,
            `CatalogUiIcon(${sampleName}, emptyLbl)`
          );
        }

        // role="img" drops aria-hidden; decorative role keeps aria-hidden="true".
        const roleImgHtml = renderToStaticMarkup(
          React.createElement(CatalogUiIcon, {
            name: sampleName,
            role: '  img\u0000\uD800  ',
          })
        );
        assert.doesNotMatch(roleImgHtml, /\baria-hidden=/);
        assert.match(roleImgHtml, /\brole="img"/);
        assertCleanMarkup(roleImgHtml, `CatalogUiIcon(${sampleName}, roleImg)`);

        const rolePresentationHtml = renderToStaticMarkup(
          React.createElement(CatalogUiIcon, {
            name: sampleName,
            role: 'presentation',
          })
        );
        assert.match(rolePresentationHtml, /\baria-hidden="true"/);

        // Explicit aria-hidden normalization (boolean | 'true' | 'false') and invalid fallback.
        const explicitFalseHtml = renderToStaticMarkup(
          React.createElement(CatalogUiIcon, {
            name: sampleName,
            'aria-hidden': false,
          })
        );
        assert.match(explicitFalseHtml, /\baria-hidden="false"/);
        assert.doesNotMatch(explicitFalseHtml, /\bfocusable=/);

        const explicitFalseStrHtml = renderToStaticMarkup(
          React.createElement(CatalogUiIcon, {
            name: sampleName,
            'aria-hidden': 'false',
          })
        );
        assert.match(explicitFalseStrHtml, /\baria-hidden="false"/);

        const explicitTrueOnLabeledHtml = renderToStaticMarkup(
          React.createElement(CatalogUiIcon, {
            name: sampleName,
            'aria-label': 'Hidden label',
            'aria-hidden': 'true',
          })
        );
        assert.match(explicitTrueOnLabeledHtml, /\baria-hidden="true"/);
        assert.match(explicitTrueOnLabeledHtml, /\baria-label="Hidden label"/);

        const invalidHiddenHtml = renderToStaticMarkup(
          React.createElement(CatalogUiIcon, {
            name: sampleName,
            'aria-hidden': 'yes' as unknown as boolean,
          })
        );
        assert.match(invalidHiddenHtml, /\baria-hidden="true"/);

        // Invalid dimensions fall back to 1em and huge numbers are capped.
        const badDimsHtml = renderToStaticMarkup(
          React.createElement(CatalogUiIcon, {
            name: sampleName,
            width: Number.NaN,
            height: -0,
            size: Number.POSITIVE_INFINITY,
          })
        );
        assert.match(badDimsHtml, /\bwidth="1em"/);
        assert.match(badDimsHtml, /\bheight="1em"/);

        const cappedDimsHtml = renderToStaticMarkup(
          React.createElement(CatalogUiIcon, {
            name: sampleName,
            width: 99_999,
            height: 99_999,
          })
        );
        assert.match(cappedDimsHtml, /\bwidth="4096"/);
        assert.match(cappedDimsHtml, /\bheight="4096"/);
      }
    });

    it('blocks viewBox/children/dangerouslySetInnerHTML/prototype/style/getter/symbol attacks without clobbering controlled attributes', () => {
      for (const sampleName of [
        'infoCircle',
        'shieldCheck',
        'search',
      ] as const satisfies readonly CatalogUiIconName[]) {
        const hostileProps: Record<string, unknown> = {
          name: sampleName,
          viewBox: '0 0 999 999',
          viewbox: '0 0 888 888',
          VIEWBOX: '0 0 777 777',
          dangerouslySetInnerHTML: { __html: '<script>alert(1)</script>' },
          dangerouslysetinnerhtml: { __html: '<img src=x onerror=alert(1)>' },
          class: 'raw-class-bypass',
          classname: 'wrong-case-class',
          className: 'safe-icon',
          stroke: 'url(#evil)',
          fill: 'red',
          strokeWidth: 99,
          STROKE: 'blue',
          toString: 'evil-to-string',
          valueOf: 'evil-value-of',
          hasOwnProperty: 'evil-has-own',
          constructor: 'evil-constructor',
          prototype: 'evil-prototype',
          'data-testid': 'catalog-hardened',
          'data-sym': Symbol('ignored'),
          'data-bad\u0000\uD800': 'nope',
          'data-evil" onclick="x': 'nope',
          style: {
            color: 'red; background-image: url(https://evil.com/x)',
            backgroundImage: 'u\u0000rl(https://evil.com/track)',
            fontFamily: 'expression(alert(1))',
            content: '@import url(https://evil.com/a.css)',
            margin: '1px /* comment */',
            padding: '1px { color: red }',
            ['color:red;background:url(https://evil.com);--a']: '1',
            ['color\u0000\uD800']: 'red',
            '--safe-token': '12px',
            opacity: 0.75,
            marginTop: Number.NaN,
          },
        };
        Object.defineProperty(hostileProps, '__proto__', {
          value: 'evil-proto',
          enumerable: true,
          configurable: true,
        });

        const html = renderToStaticMarkup(
          React.createElement(
            CatalogUiIcon,
            hostileProps as unknown as CatalogUiIconProps,
            React.createElement('script', null, 'alert(1)')
          )
        );
        assert.match(html, /\bviewBox="0 0 16 16"/);
        assert.match(html, /\bstroke="currentColor"/);
        assert.match(html, /\bfill="currentColor"/);
        assert.match(html, /\bstroke-width="0"/);
        assert.match(html, /\bwidth="1em"/);
        assert.match(html, /\bheight="1em"/);
        assert.match(html, /\baria-hidden="true"/);
        assert.match(html, /\bclass="safe-icon"/);
        assert.match(html, /\bdata-testid="catalog-hardened"/);
        assert.match(html, /--safe-token:12px/);
        assert.match(html, /opacity:0\.75/);
        assert.equal(html.includes('999'), false);
        assert.equal(html.includes('888'), false);
        assert.equal(html.includes('777'), false);
        assert.equal(html.includes('<script'), false);
        assert.equal(html.includes('onerror'), false);
        assert.equal(html.includes('raw-class-bypass'), false);
        assert.equal(html.includes('wrong-case-class'), false);
        assert.equal(html.includes('evil-'), false);
        assert.equal(html.includes('evil.com'), false);
        assert.equal(html.includes('expression('), false);
        assert.equal(html.includes('@import'), false);
        assert.equal(html.includes('onclick'), false);
        assert.equal(html.includes('NaN'), false);
        assertCleanMarkup(html, `CatalogUiIcon(${sampleName}, hostile)`);

        // Throwing getters and throwing enumerable Symbol getters on direct invocation.
        const getterStyle: Record<string, unknown> = { opacity: 0.5 };
        Object.defineProperty(getterStyle, 'color', {
          enumerable: true,
          get() {
            throw new Error('boom:style-color');
          },
        });
        Object.defineProperty(getterStyle, Symbol('poisonStyle'), {
          enumerable: true,
          get() {
            throw new Error('boom:style-symbol');
          },
        });

        const getterProps: Record<string, unknown> = {
          name: sampleName,
          'data-ok': 'yes',
          style: getterStyle,
        };
        Object.defineProperty(getterProps, Symbol('poisonProp'), {
          enumerable: true,
          get() {
            throw new Error('boom:prop-symbol');
          },
        });
        for (const badKey of [
          'className',
          'aria-label',
          'aria-labelledby',
          'aria-hidden',
          'width',
          'height',
          'size',
          'role',
          'focusable',
          'id',
          'data-boom',
        ]) {
          Object.defineProperty(getterProps, badKey, {
            enumerable: true,
            get() {
              throw new Error(`boom:${badKey}`);
            },
          });
        }

        const getterHtml = renderToStaticMarkup(
          CatalogUiIcon(getterProps as unknown as CatalogUiIconProps)
        );
        assert.match(getterHtml, /\bviewBox="0 0 16 16"/);
        assert.match(getterHtml, /\bwidth="1em"/);
        assert.match(getterHtml, /\bheight="1em"/);
        assert.match(getterHtml, /\baria-hidden="true"/);
        assert.match(getterHtml, /\bdata-ok="yes"/);
        assert.match(getterHtml, /opacity:0\.5/);
        assertCleanMarkup(getterHtml, `CatalogUiIcon(${sampleName}, getters)`);

        // Ref safety: frozen, revoked Proxy, primitive, array, mutable ref, and callback ref.
        const frozenRef = Object.freeze({ current: null });
        const mutableRef = React.createRef<SVGSVGElement>();
        const callbackRef = () => undefined;
        for (const candidateRef of [
          frozenRef,
          makeRevokedProxy({ current: null }),
          123,
          [],
          mutableRef,
          callbackRef,
        ]) {
          const refHtml = renderToStaticMarkup(
            React.createElement(CatalogUiIcon, {
              name: sampleName,
              ref: candidateRef as React.Ref<SVGSVGElement>,
            })
          );
          assert.match(refHtml, /\bviewBox="0 0 16 16"/);
          assertCleanMarkup(refHtml, `CatalogUiIcon(${sampleName}, ref)`);
        }
      }
    });
  });

  describe('RouteUiIcon runtime hardening', () => {
    it('fails closed on prototype, non-string, control-char, lone-surrogate, Symbol, and hostile name inputs', () => {
      for (const name of ROUTE_UI_ICON_NAMES) {
        assert.equal(isRouteUiIconName(name), true);
        const html = renderToStaticMarkup(
          React.createElement(RouteUiIcon, { name })
        );
        assert.match(html, /^<svg\b[^>]*viewBox="0 0 16 16"/);
        assert.match(html, /\bwidth="1em"/);
        assert.match(html, /\bheight="1em"/);
        assert.match(html, /\baria-hidden="true"/);
        assert.doesNotMatch(html, /\bfocusable=/);
        assertCleanMarkup(html, `RouteUiIcon(${name})`);
      }

      const throwingToString = {
        toString() {
          throw new Error('boom:toString');
        },
        [Symbol.toPrimitive]() {
          throw new Error('boom:toPrimitive');
        },
      };

      const invalidNames: unknown[] = [
        '__proto__',
        'constructor',
        'prototype',
        'toString',
        'valueOf',
        'hasOwnProperty',
        '',
        '   ',
        'unknown',
        'globe ',
        ' globe',
        'globe\u0000',
        'globe\uD800',
        'globe\uDFFF',
        'g'.repeat(80),
        null,
        undefined,
        0,
        123,
        Number.NaN,
        true,
        Symbol('globe'),
        throwingToString,
        {},
        [],
        makeRevokedProxy({}),
      ];

      for (const badName of invalidNames) {
        assert.equal(isRouteUiIconName(badName), false);
        const html = renderToStaticMarkup(
          React.createElement(RouteUiIcon, {
            name: badName as unknown as RouteUiIconName,
          })
        );
        assert.equal(html, '');
      }

      // Direct invocation with hostile props containers returns null cleanly.
      assert.equal(RouteUiIcon(null as unknown as RouteUiIconProps), null);
      assert.equal(RouteUiIcon(undefined as unknown as RouteUiIconProps), null);
      assert.equal(RouteUiIcon([] as unknown as RouteUiIconProps), null);
      assert.equal(
        RouteUiIcon(
          makeRevokedProxy({ name: 'shieldLock' }) as RouteUiIconProps
        ),
        null
      );

      const inheritedName = Object.create({ name: 'shieldLock' });
      assert.equal(
        RouteUiIcon(inheritedName as unknown as RouteUiIconProps),
        null
      );

      const throwingNameProps = {};
      Object.defineProperty(throwingNameProps, 'name', {
        enumerable: true,
        get() {
          throw new Error('boom:name');
        },
      });
      assert.equal(
        RouteUiIcon(throwingNameProps as unknown as RouteUiIconProps),
        null
      );
    });

    it('fixes empty/whitespace ARIA labeling regression, sanitizes controlled attributes, validates focusable, and normalizes dimensions', () => {
      for (const sampleName of [
        'shieldLock',
        'arrowRight',
        'building',
      ] as const satisfies readonly RouteUiIconName[]) {
        // Decorative default: aria-hidden="true" and compact SVG without forced focusable.
        const decorativeHtml = renderToStaticMarkup(
          React.createElement(RouteUiIcon, { name: sampleName })
        );
        assert.match(decorativeHtml, /\baria-hidden="true"/);
        assert.doesNotMatch(decorativeHtml, /\bfocusable=/);

        // Explicit valid focusable="false" is preserved; invalid focusable is dropped.
        const explicitFocusableHtml = renderToStaticMarkup(
          React.createElement(RouteUiIcon, {
            name: sampleName,
            focusable: 'false',
          })
        );
        assert.match(explicitFocusableHtml, /\bfocusable="false"/);

        const invalidFocusableHtml = renderToStaticMarkup(
          React.createElement(RouteUiIcon, {
            name: sampleName,
            focusable: 'invalid' as unknown as boolean,
          })
        );
        assert.doesNotMatch(invalidFocusableHtml, /\bfocusable=/);

        // Regression fix: empty, whitespace-only, control-only, lone-surrogate-only, or non-string labels MUST NOT drop aria-hidden.
        for (const emptyLabel of [
          '',
          '   ',
          '\t\n ',
          '\u0000\u0007\uDFFF\uD800',
          '\uD800',
          '\uDFFF',
          42,
          true,
          Symbol('label'),
          {},
          makeRevokedProxy({}),
        ]) {
          const emptyHtml = renderToStaticMarkup(
            React.createElement(RouteUiIcon, {
              name: sampleName,
              'aria-label': emptyLabel as unknown as string,
              'aria-labelledby': emptyLabel as unknown as string,
            })
          );
          assert.match(
            emptyHtml,
            /\baria-hidden="true"/,
            `RouteUiIcon(${sampleName}) must keep aria-hidden="true" for empty/invalid labels`
          );
          assert.doesNotMatch(emptyHtml, /\baria-label=/);
          assert.doesNotMatch(emptyHtml, /\baria-labelledby=/);
          assertCleanMarkup(emptyHtml, `RouteUiIcon(${sampleName}, emptyLbl)`);
        }

        // Valid label drops aria-hidden and sanitizes control chars / lone surrogates.
        const labeledHtml = renderToStaticMarkup(
          React.createElement(RouteUiIcon, {
            name: sampleName,
            'aria-label': '  Security\u0000\n  shield\uDFFF\uD800  ',
            className: '  route-ic\u001B\tshrink-0\uD800 ',
            width: -16,
            height: Number.NaN,
            size: '1.25rem',
          })
        );
        assert.doesNotMatch(labeledHtml, /\baria-hidden=/);
        assert.doesNotMatch(labeledHtml, /\bfocusable=/);
        assert.match(labeledHtml, /\baria-label="Security shield"/);
        assert.match(labeledHtml, /\bclass="route-ic shrink-0"/);
        assert.match(labeledHtml, /\bwidth="1\.25rem"/);
        assert.match(labeledHtml, /\bheight="1\.25rem"/);
        assertCleanMarkup(labeledHtml, `RouteUiIcon(${sampleName}, labeled)`);

        // Valid aria-labelledby drops aria-hidden and sanitizes control chars / lone surrogates.
        const labelledByHtml = renderToStaticMarkup(
          React.createElement(RouteUiIcon, {
            name: sampleName,
            'aria-labelledby': '  heading-1\u0000  heading-2\uD800 ',
          })
        );
        assert.doesNotMatch(labelledByHtml, /\baria-hidden=/);
        assert.match(labelledByHtml, /\baria-labelledby="heading-1 heading-2"/);
        assertCleanMarkup(
          labelledByHtml,
          `RouteUiIcon(${sampleName}, labelledBy)`
        );

        // Explicit aria-hidden overrides and invalid fallback.
        const explicitFalseHtml = renderToStaticMarkup(
          React.createElement(RouteUiIcon, {
            name: sampleName,
            'aria-hidden': 'false',
          })
        );
        assert.match(explicitFalseHtml, /\baria-hidden="false"/);
        assert.doesNotMatch(explicitFalseHtml, /\bfocusable=/);

        const explicitTrueOnLabeledHtml = renderToStaticMarkup(
          React.createElement(RouteUiIcon, {
            name: sampleName,
            'aria-label': 'Status',
            'aria-hidden': true,
          })
        );
        assert.match(explicitTrueOnLabeledHtml, /\baria-hidden="true"/);

        const invalidHiddenLabeledHtml = renderToStaticMarkup(
          React.createElement(RouteUiIcon, {
            name: sampleName,
            'aria-label': 'Status',
            'aria-hidden': 1 as unknown as boolean,
          })
        );
        assert.doesNotMatch(invalidHiddenLabeledHtml, /\baria-hidden=/);

        // Invalid dimensions fall back to 1em and huge numbers are capped.
        const badDimsHtml = renderToStaticMarkup(
          React.createElement(RouteUiIcon, {
            name: sampleName,
            width: Number.NEGATIVE_INFINITY,
            height: '0px',
            size: -0,
          })
        );
        assert.match(badDimsHtml, /\bwidth="1em"/);
        assert.match(badDimsHtml, /\bheight="1em"/);

        const cappedDimsHtml = renderToStaticMarkup(
          React.createElement(RouteUiIcon, {
            name: sampleName,
            size: 1_000_000,
          })
        );
        assert.match(cappedDimsHtml, /\bwidth="4096"/);
        assert.match(cappedDimsHtml, /\bheight="4096"/);
      }
    });

    it('blocks viewBox/children/dangerouslySetInnerHTML/prototype/style/getter/symbol attacks without clobbering controlled attributes', () => {
      for (const sampleName of [
        'lockFill',
        'codeSlash',
        'starFill',
      ] as const satisfies readonly RouteUiIconName[]) {
        const hostileProps: Record<string, unknown> = {
          name: sampleName,
          viewBox: '0 0 999 999',
          viewbox: '0 0 888 888',
          VIEWBOX: '0 0 777 777',
          dangerouslySetInnerHTML: { __html: '<script>alert(1)</script>' },
          dangerouslysetinnerhtml: { __html: '<img src=x onerror=alert(1)>' },
          class: 'raw-class-bypass',
          classname: 'wrong-case-class',
          className: 'safe-route-icon',
          stroke: 'url(#evil)',
          fill: 'red',
          strokeWidth: Number.NaN,
          toString: 'evil-to-string',
          valueOf: 'evil-value-of',
          hasOwnProperty: 'evil-has-own',
          constructor: 'evil-constructor',
          prototype: 'evil-prototype',
          'data-testid': 'route-hardened',
          'data-sym': Symbol('ignored'),
          'data-bad\u0000\uD800': 'nope',
          'data-evil" onclick="x': 'nope',
          style: {
            color: 'red; background-image: url(https://evil.com/x)',
            backgroundImage: 'u\u0000rl(https://evil.com/track)',
            fontFamily: 'expression(alert(1))',
            content: '@import url(https://evil.com/a.css)',
            margin: '1px /* comment */',
            padding: '1px { color: red }',
            ['color:red;background:url(https://evil.com);--a']: '1',
            ['color\u0000\uD800']: 'red',
            '--safe-route': '8px',
            opacity: 0.9,
            marginLeft: Number.POSITIVE_INFINITY,
          },
        };
        Object.defineProperty(hostileProps, '__proto__', {
          value: 'evil-proto',
          enumerable: true,
          configurable: true,
        });

        const html = renderToStaticMarkup(
          React.createElement(
            RouteUiIcon,
            hostileProps as unknown as RouteUiIconProps,
            React.createElement('script', null, 'alert(1)')
          )
        );
        assert.match(html, /\bviewBox="0 0 16 16"/);
        assert.match(html, /\bstroke="currentColor"/);
        assert.match(html, /\bfill="currentColor"/);
        assert.match(html, /\bstroke-width="0"/);
        assert.match(html, /\bwidth="1em"/);
        assert.match(html, /\bheight="1em"/);
        assert.match(html, /\baria-hidden="true"/);
        assert.match(html, /\bclass="safe-route-icon"/);
        assert.match(html, /\bdata-testid="route-hardened"/);
        assert.match(html, /--safe-route:8px/);
        assert.match(html, /opacity:0\.9/);
        assert.equal(html.includes('999'), false);
        assert.equal(html.includes('888'), false);
        assert.equal(html.includes('777'), false);
        assert.equal(html.includes('<script'), false);
        assert.equal(html.includes('onerror'), false);
        assert.equal(html.includes('raw-class-bypass'), false);
        assert.equal(html.includes('wrong-case-class'), false);
        assert.equal(html.includes('evil-'), false);
        assert.equal(html.includes('evil.com'), false);
        assert.equal(html.includes('expression('), false);
        assert.equal(html.includes('@import'), false);
        assert.equal(html.includes('onclick'), false);
        assert.equal(html.includes('NaN'), false);
        assert.equal(html.includes('Infinity'), false);
        assertCleanMarkup(html, `RouteUiIcon(${sampleName}, hostile)`);

        // Inherited prototype props on direct invocation are ignored.
        const proto = {
          viewBox: '0 0 500 500',
          dangerouslySetInnerHTML: { __html: '<b>injected</b>' },
          'data-inherited': 'nope',
        };
        const delegated = Object.assign(Object.create(proto) as object, {
          name: sampleName,
          className: 'own-route-cls',
        });
        const delegatedHtml = renderToStaticMarkup(
          RouteUiIcon(delegated as unknown as RouteUiIconProps)
        );
        assert.match(delegatedHtml, /\bviewBox="0 0 16 16"/);
        assert.equal(delegatedHtml.includes('injected'), false);
        assert.equal(delegatedHtml.includes('data-inherited'), false);
        assert.match(delegatedHtml, /\bclass="own-route-cls"/);

        // Throwing getters and throwing enumerable Symbol getters on direct invocation.
        const getterStyle: Record<string, unknown> = { opacity: 0.6 };
        Object.defineProperty(getterStyle, 'color', {
          enumerable: true,
          get() {
            throw new Error('boom:style-color');
          },
        });
        Object.defineProperty(getterStyle, Symbol('poisonStyle'), {
          enumerable: true,
          get() {
            throw new Error('boom:style-symbol');
          },
        });

        const getterProps: Record<string, unknown> = {
          name: sampleName,
          'data-ok': 'yes',
          style: getterStyle,
        };
        Object.defineProperty(getterProps, Symbol('poisonProp'), {
          enumerable: true,
          get() {
            throw new Error('boom:prop-symbol');
          },
        });
        for (const badKey of [
          'className',
          'aria-label',
          'aria-labelledby',
          'aria-hidden',
          'width',
          'height',
          'size',
          'role',
          'focusable',
          'id',
          'data-boom',
        ]) {
          Object.defineProperty(getterProps, badKey, {
            enumerable: true,
            get() {
              throw new Error(`boom:${badKey}`);
            },
          });
        }

        const getterHtml = renderToStaticMarkup(
          RouteUiIcon(getterProps as unknown as RouteUiIconProps)
        );
        assert.match(getterHtml, /\bviewBox="0 0 16 16"/);
        assert.match(getterHtml, /\bwidth="1em"/);
        assert.match(getterHtml, /\bheight="1em"/);
        assert.match(getterHtml, /\baria-hidden="true"/);
        assert.match(getterHtml, /\bdata-ok="yes"/);
        assert.match(getterHtml, /opacity:0\.6/);
        assertCleanMarkup(getterHtml, `RouteUiIcon(${sampleName}, getters)`);

        // fill-rule="evenodd" preserved on inline lockFill icon.
        if (sampleName === 'lockFill') {
          assert.match(html, /\bfill-rule="evenodd"/);
        }
      }
    });
  });
});
