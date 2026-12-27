import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  Select,
  omitControlledSelectProps,
  selectVariants,
  type SelectProps,
} from '../select';

const HERE = dirname(fileURLToPath(import.meta.url));
const SELECT_PATH = join(HERE, '..', 'select.tsx');
const SELECT_CSS_PATH = join(HERE, '..', 'select.module.css');
const WAVE176_TEST_PATH = join(HERE, 'select-wave176.test.ts');
const SELF_PATH = fileURLToPath(import.meta.url);
const TAILWIND_CSS_PATH = join(
  HERE,
  '..',
  '..',
  '..',
  'app/style/tailwind.css'
);
const BOOTSTRAP_SCSS_PATH = join(
  HERE,
  '..',
  '..',
  '..',
  'app/style/scss/bootstrap.scss'
);

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

function extractLayerComponentsBlock(css: string): {
  readonly inside: string;
  readonly outside: string;
} {
  const start = css.indexOf('@layer components');
  assert.ok(start !== -1, 'select.module.css must declare @layer components');
  const openBrace = css.indexOf('{', start);
  assert.ok(openBrace !== -1, '@layer components must have an opening brace');

  let depth = 0;
  let end = -1;
  for (let i = openBrace; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  assert.ok(end > openBrace, '@layer components block must be balanced');

  return {
    inside: css.slice(openBrace + 1, end),
    outside: `${css.slice(0, start)}${css.slice(end + 1)}`.trim(),
  };
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

describe('Select Wave 179 hardening (DOS/Rate#5782)', () => {
  describe('static source hygiene and RSC invariants', () => {
    it('keeps select.tsx, select.module.css, and tests free of em/en-dashes, hex literals, 10-point strings, and client directives', () => {
      const tenScaleRe = new RegExp(`/${'10'}`);
      for (const filePath of [
        SELECT_PATH,
        SELECT_CSS_PATH,
        WAVE176_TEST_PATH,
        SELF_PATH,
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

      const selectSrc = readFileSync(SELECT_PATH, 'utf8');
      const selectCode = stripComments(selectSrc);
      const cssCode = stripComments(readFileSync(SELECT_CSS_PATH, 'utf8'));

      assert.doesNotMatch(
        selectCode,
        /#[0-9a-f]{3,8}/i,
        'select.tsx must contain zero hardcoded hex colors'
      );
      assert.doesNotMatch(
        cssCode,
        /#[0-9a-f]{3,8}/i,
        'select.module.css must contain zero hardcoded hex colors'
      );
      assert.doesNotMatch(
        selectSrc,
        /['"]use client['"]/,
        'select.tsx must stay strictly RSC-compatible without a use client directive'
      );
      assert.doesNotMatch(
        selectSrc,
        /\bReact\.use[A-Z]\w*|\buse(?:State|Effect|LayoutEffect|Ref|Memo|Callback|Context|Reducer|Id|Transition|DeferredValue|SyncExternalStore|InsertionEffect|ImperativeHandle)\s*\(/,
        'select.tsx must not invoke React hooks'
      );
      assert.match(
        selectCode,
        /FORBIDDEN_SELECT_PROP_KEYS\s*=\s*new Set<string>\(\[[\s\S]*?'__proto__'[\s\S]*?'constructor'[\s\S]*?'prototype'[\s\S]*?\]\)/,
        'select.tsx must declare FORBIDDEN_SELECT_PROP_KEYS for __proto__, constructor, and prototype'
      );
      assert.doesNotMatch(
        selectCode,
        /Object\.defineProperty\(next,\s*key,/,
        'select.tsx must strip __proto__ instead of forwarding it via Object.defineProperty'
      );
    });
  });

  describe('omitControlledSelectProps prototype-pollution stripping', () => {
    it('drops own __proto__, constructor, and prototype keys without mutating caller input', () => {
      const parsed = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","id":"ok"}'
      ) as Record<string, unknown>;

      const sanitized = omitControlledSelectProps(parsed);
      assert.deepEqual(sanitized, { id: 'ok' });
      assert.equal(Object.getPrototypeOf(sanitized), Object.prototype);
      assert.equal((sanitized as { polluted?: unknown }).polluted, undefined);
      assert.equal(Object.hasOwn(sanitized, '__proto__'), false);
      assert.equal(Object.hasOwn(sanitized, 'constructor'), false);
      assert.equal(Object.hasOwn(sanitized, 'prototype'), false);

      // Caller input must remain untouched.
      assert.equal(Object.hasOwn(parsed, '__proto__'), true);
      assert.deepEqual(parsed['__proto__'], { polluted: true });
      assert.equal(parsed.constructor, 'x');
      assert.equal(parsed.prototype, 'y');
      assert.equal(parsed.id, 'ok');
    });

    it('drops forbidden and controlled keys on null-prototype objects without invoking skipped getters', () => {
      const invoked: string[] = [];
      const hostile = Object.create(null) as Record<string, unknown>;
      hostile.id = 'safe-select';

      for (const skippedKey of [
        '__proto__',
        'constructor',
        'prototype',
        'data-slot',
        'data-size',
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

      const sanitized = omitControlledSelectProps(hostile);
      assert.deepEqual(sanitized, { id: 'safe-select' });
      assert.equal(Object.getPrototypeOf(sanitized), Object.prototype);
      assert.deepEqual(
        invoked,
        [],
        'skipped forbidden and controlled keys must be filtered before reading props[key]'
      );
      assert.equal(Object.hasOwn(sanitized, '__proto__'), false);
      assert.equal(Object.hasOwn(sanitized, 'constructor'), false);
      assert.equal(Object.hasOwn(sanitized, 'prototype'), false);

      const revoked = makeRevokedProxy({
        __proto__: { polluted: true },
        constructor: 'x',
        prototype: 'y',
        id: 'ok',
      });
      assert.deepEqual(omitControlledSelectProps(revoked), {});
    });

    it('renders Select cleanly when invoked directly with parsed JSON containing prototype keys', () => {
      const raw = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","data-size":"xl","size":"sm","id":"ok","aria-label":"Sort offers"}'
      ) as SelectProps;

      const html = renderToStaticMarkup(Select(raw));
      assert.match(html, /^<select\b/);
      assert.match(html, /\bid="ok"/);
      assert.match(html, /\bdata-slot="select"/);
      assert.match(html, /\bdata-size="sm"/);
      assert.match(html, /\baria-label="Sort offers"/);
      assert.doesNotMatch(html, /\bconstructor=/);
      assert.doesNotMatch(html, /\bprototype=/);
      assert.doesNotMatch(html, /polluted/);
    });
  });

  describe('layered CSS cascade and SSR HTML budget preservation', () => {
    it('wraps all select.module.css rules strictly inside @layer components with zero !important overrides', () => {
      const cssCode = stripComments(readFileSync(SELECT_CSS_PATH, 'utf8'));
      const { inside, outside } = extractLayerComponentsBlock(cssCode);

      assert.equal(
        outside,
        '',
        'select.module.css must keep all rules inside @layer components so Tailwind @layer utilities win cleanly'
      );
      assert.doesNotMatch(
        cssCode,
        /!important\b/i,
        'select.module.css must not use !important inside @layer components (would invert cascade priority over @layer utilities)'
      );

      // Verify required base and progressive base-select rules stay inside @layer components.
      assert.match(inside, /appearance:\s*base-select;/);
      assert.match(
        inside,
        /\.select\s*\{[^}]*cursor:\s*pointer;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/
      );
      assert.match(
        inside,
        /\.select:disabled\s*\{[^}]*cursor:\s*not-allowed;[^}]*opacity:\s*0\.5;/
      );
      assert.match(
        inside,
        /\.select\s+selectedcontent\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/
      );
      assert.match(
        inside,
        /\.select::picker\(select\)\s*\{[^}]*max-block-size:\s*min\(20rem,\s*60dvb\);[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;/
      );
      assert.match(inside, /\.select::picker-icon\s*\{/);
      assert.match(
        inside,
        /\.select\s+option:not\(:disabled\):hover,\s*\.select\s+option:not\(:disabled\):focus-visible\s*\{/
      );
      assert.match(inside, /\.select\s+option:disabled\s*\{/);
      assert.match(inside, /\.select\s+option:checked\s*\{/);
      assert.match(inside, /\.select\s+option::checkmark\s*\{/);
    });

    it('orders @layer components below @layer utilities and above @layer bootstrap-reboot in global stylesheets', () => {
      const layerOrderRe =
        /@layer\s+theme,\s*bootstrap-reboot,\s*components,\s*utilities;/;
      for (const [label, filePath] of [
        ['tailwind.css', TAILWIND_CSS_PATH],
        ['bootstrap.scss', BOOTSTRAP_SCSS_PATH],
      ] as const) {
        const src = stripComments(readFileSync(filePath, 'utf8'));
        assert.match(
          src,
          layerOrderRe,
          `${label} must declare @layer theme, bootstrap-reboot, components, utilities;`
        );
      }
    });

    it('preserves consumer Tailwind utility overrides without bloating default Select SSR class strings', () => {
      const defaultClasses = selectVariants({ size: 'default' });
      const smClasses = selectVariants({ size: 'sm' });
      for (const classes of [defaultClasses, smClasses]) {
        assert.doesNotMatch(
          classes,
          /\bdisabled:(?:opacity|cursor)-/,
          'selectVariants must keep default disabled styles in @layer components select.module.css instead of bloating SSR class strings'
        );
      }

      const defaultHtml = renderToStaticMarkup(
        React.createElement(Select, {
          size: 'sm',
          'aria-label': 'Sort offers',
        })
      );
      assert.doesNotMatch(defaultHtml, /\bdisabled:(?:opacity|cursor)-/);

      const overriddenHtml = renderToStaticMarkup(
        React.createElement(Select, {
          disabled: true,
          className: 'cursor-default disabled:cursor-wait disabled:opacity-75',
          'aria-label': 'Disabled sort',
        })
      );
      assert.match(overriddenHtml, /\bdisabled=""/);
      assert.match(overriddenHtml, /\bcursor-default\b/);
      assert.match(overriddenHtml, /\bdisabled:cursor-wait\b/);
      assert.match(overriddenHtml, /\bdisabled:opacity-75\b/);
    });
  });
});
