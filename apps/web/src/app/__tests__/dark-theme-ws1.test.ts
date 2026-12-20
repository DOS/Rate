import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as sass from 'sass';
import GlobalError, {
  GLOBAL_ERROR_STYLES,
  readStoredGlobalErrorTheme,
  syncGlobalErrorTheme,
} from '@/app/global-error';
import {
  THEME_ATTRIBUTE,
  THEME_COLOR_DARK,
  THEME_COLOR_LIGHT,
  THEME_INIT_SCRIPT,
  THEME_INIT_SCRIPT_HASH,
  THEME_STORAGE_KEY,
  THEME_VIEWPORT_COLORS,
} from '@/lib/theme';

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, '..');
const webSrcDir = join(appDir, '..');
const scssDir = join(appDir, 'style/scss');

const localeLayoutPath = join(appDir, '[locale]/layout.tsx');
const rootNotFoundPath = join(appDir, 'not-found.tsx');
const globalErrorPath = join(appDir, 'global-error.tsx');
const themeLibPath = join(webSrcDir, 'lib/theme.ts');
const customScssPath = join(scssDir, '_custom.scss');
const themeScssPath = join(scssDir, '_theme.scss');
const styleScssPath = join(scssDir, 'style.scss');

function extractBlock(source: string, header: string): string {
  const start = source.indexOf(header);
  assert.notEqual(start, -1, `missing block header: ${header}`);
  const open = source.indexOf('{', start);
  assert.notEqual(open, -1, `missing opening brace for: ${header}`);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  assert.fail(`unclosed block for: ${header}`);
}

function extractCustomPropertyNames(block: string): string[] {
  return [...block.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)]
    .map((m) => m[1] ?? '')
    .filter(Boolean)
    .sort();
}

function withGlobals<T>(
  overrides: Partial<Record<'window' | 'document', unknown>>,
  fn: () => T
): T {
  const keys = Object.keys(overrides) as Array<'window' | 'document'>;
  const saved = new Map<
    'window' | 'document',
    PropertyDescriptor | undefined
  >();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      value: overrides[key],
      configurable: true,
      writable: true,
      enumerable: true,
    });
  }
  try {
    return fn();
  } finally {
    for (const key of keys) {
      const prev = saved.get(key);
      if (prev) {
        Object.defineProperty(globalThis, key, prev);
      } else {
        delete (globalThis as Record<string, unknown>)[key];
      }
    }
  }
}

describe('Dark Theme WS1: viewport.themeColor, theme-adaptive global-error, and SCSS token hygiene (DOS/Rate#4489)', () => {
  it('aligns THEME_VIEWPORT_COLORS with light and dark --rate-bg-canvas tokens and exports static viewport in layout.tsx and not-found.tsx', () => {
    const customScss = readFileSync(customScssPath, 'utf8');
    const themeScss = readFileSync(themeScssPath, 'utf8');
    const localeLayoutSrc = readFileSync(localeLayoutPath, 'utf8');
    const rootNotFoundSrc = readFileSync(rootNotFoundPath, 'utf8');

    const rootLightBlock = extractBlock(customScss, "[data-bs-theme='light']");
    const darkMixinBlock = extractBlock(themeScss, '@mixin rate-dark-tokens');
    const lightMixinBlock = extractBlock(themeScss, '@mixin rate-light-tokens');

    const lightCanvasCustom = rootLightBlock.match(
      /--rate-bg-canvas:\s*(#[0-9a-fA-F]{6})\s*;/
    )?.[1];
    const lightCanvasMixin = lightMixinBlock.match(
      /--rate-bg-canvas:\s*(#[0-9a-fA-F]{6})\s*;/
    )?.[1];
    const darkCanvasMixin = darkMixinBlock.match(
      /--rate-bg-canvas:\s*(#[0-9a-fA-F]{6})\s*;/
    )?.[1];

    assert.equal(lightCanvasCustom, '#f8fafc');
    assert.equal(lightCanvasMixin, THEME_COLOR_LIGHT);
    assert.equal(darkCanvasMixin, THEME_COLOR_DARK);
    assert.deepEqual(THEME_VIEWPORT_COLORS, [
      { media: '(prefers-color-scheme: light)', color: '#f8fafc' },
      { media: '(prefers-color-scheme: dark)', color: '#0b0d11' },
    ]);

    for (const [label, src] of [
      ['app/[locale]/layout.tsx', localeLayoutSrc],
      ['app/not-found.tsx', rootNotFoundSrc],
    ] as const) {
      assert.match(
        src,
        /export const viewport:\s*Viewport\s*=\s*\{[\s\S]*?themeColor:\s*THEME_VIEWPORT_COLORS/,
        `${label} must export static viewport.themeColor from THEME_VIEWPORT_COLORS`
      );
      assert.doesNotMatch(
        src,
        /\b(?:generateViewport|cookies\s*\(|headers\s*\()\b/,
        `${label} must stay static and ISR-cacheable without cookie or header reads`
      );
    }

    // CSP hash invariant must remain untouched.
    const expectedHash = `'sha256-${createHash('sha256').update(THEME_INIT_SCRIPT).digest('base64')}'`;
    assert.equal(THEME_INIT_SCRIPT_HASH, expectedHash);
  });

  it('renders GlobalError with light/dark adaptive CSS variables, color-scheme meta, and zero hardcoded dark-only inline styles', () => {
    const globalErrorSrc = readFileSync(globalErrorPath, 'utf8');

    assert.doesNotMatch(
      globalErrorSrc,
      /#0f1113|#16191d|#262b33/i,
      'global-error.tsx must replace hardcoded dark-only hexes with semantic CSS tokens'
    );
    assert.match(
      GLOBAL_ERROR_STYLES,
      /:root\s*\{[\s\S]*?color-scheme:\s*light dark;/,
      'GLOBAL_ERROR_STYLES must declare color-scheme: light dark on :root'
    );
    assert.match(
      GLOBAL_ERROR_STYLES,
      /:root\[data-bs-theme='dark'\]\s*\{[\s\S]*?--ge-bg-canvas:\s*#0b0d11;/,
      'GLOBAL_ERROR_STYLES must switch tokens on :root[data-bs-theme="dark"]'
    );
    assert.match(
      GLOBAL_ERROR_STYLES,
      /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-bs-theme='light'\]\)/,
      'GLOBAL_ERROR_STYLES must switch tokens on prefers-color-scheme: dark unless pinned light'
    );

    const html = renderToStaticMarkup(
      createElement(GlobalError, {
        error: Object.assign(new Error('Boom'), { digest: 'ERR_4489' }),
        reset: () => {},
      })
    );

    assert.ok(
      html.includes('<meta name="color-scheme" content="light dark"/>'),
      'GlobalError must render <meta name="color-scheme" content="light dark">'
    );
    const themeInitScriptTag = `<script>${THEME_INIT_SCRIPT}</script>`;
    const headStart = html.indexOf('<head>');
    const headEnd = html.indexOf('</head>');
    const bodyStart = html.indexOf('<body');
    const styleStart = html.indexOf('<style>');
    const scriptStart = html.indexOf(themeInitScriptTag);
    assert.ok(
      scriptStart !== -1 &&
        headStart !== -1 &&
        headEnd !== -1 &&
        bodyStart !== -1 &&
        styleStart !== -1 &&
        scriptStart > headStart &&
        scriptStart < headEnd &&
        scriptStart < styleStart &&
        scriptStart < bodyStart,
      'GlobalError must render exact THEME_INIT_SCRIPT inside <head> before <style> and <body> paint'
    );
    assert.match(
      globalErrorSrc,
      /useEffect\(\(\)\s*=>\s*\{\s*syncGlobalErrorTheme\(\);\s*\},\s*\[\]\)/,
      'GlobalError must keep useEffect syncGlobalErrorTheme() as client-side fallback'
    );
    assert.ok(
      html.includes(
        `<meta name="theme-color" media="(prefers-color-scheme: light)" content="${THEME_COLOR_LIGHT}"/>`
      ),
      'GlobalError must render light theme-color meta tag'
    );
    assert.ok(
      html.includes(
        `<meta name="theme-color" media="(prefers-color-scheme: dark)" content="${THEME_COLOR_DARK}"/>`
      ),
      'GlobalError must render dark theme-color meta tag'
    );
    assert.ok(
      html.includes('<style>') && html.includes('--ge-bg-canvas'),
      'GlobalError must inline self-contained CSS variable stylesheet'
    );
    assert.ok(
      html.includes('ERR_4489') && html.includes('RATE.VN'),
      'GlobalError must render sanitized digest and brand badge'
    );
  });

  it('syncs GlobalError data-bs-theme safely from localStorage across valid, invalid, and throwing contexts', () => {
    // 1. SSR (no window/document) returns null and never throws
    assert.equal(readStoredGlobalErrorTheme(), null);
    assert.doesNotThrow(() => syncGlobalErrorTheme());

    // 2. Stored dark/light/invalid choices sync documentElement attribute
    const storageMap = new Map<string, string>();
    const attrs = new Map<string, string>();
    const mockWindow = {
      localStorage: {
        getItem(key: string) {
          return storageMap.get(key) ?? null;
        },
      },
    };
    const mockDocument = {
      documentElement: {
        setAttribute(name: string, val: string) {
          attrs.set(name, val);
        },
        removeAttribute(name: string) {
          attrs.delete(name);
        },
      },
    };

    withGlobals({ window: mockWindow, document: mockDocument }, () => {
      storageMap.set(THEME_STORAGE_KEY, 'dark');
      assert.equal(readStoredGlobalErrorTheme(), 'dark');
      syncGlobalErrorTheme();
      assert.equal(attrs.get(THEME_ATTRIBUTE), 'dark');

      storageMap.set(THEME_STORAGE_KEY, 'light');
      assert.equal(readStoredGlobalErrorTheme(), 'light');
      syncGlobalErrorTheme();
      assert.equal(attrs.get(THEME_ATTRIBUTE), 'light');

      // Invalid/system value clears attribute so OS prefers-color-scheme applies
      storageMap.set(THEME_STORAGE_KEY, '__proto__');
      assert.equal(readStoredGlobalErrorTheme(), null);
      syncGlobalErrorTheme();
      assert.equal(attrs.has(THEME_ATTRIBUTE), false);

      storageMap.delete(THEME_STORAGE_KEY);
      attrs.set(THEME_ATTRIBUTE, 'dark');
      syncGlobalErrorTheme();
      assert.equal(attrs.has(THEME_ATTRIBUTE), false);
    });

    // 3. Throwing localStorage and throwing DOM setters never propagate
    withGlobals(
      {
        window: {
          get localStorage() {
            throw new Error('storage blocked');
          },
        },
        document: {
          documentElement: {
            setAttribute() {
              throw new Error('detached');
            },
            removeAttribute() {
              throw new Error('detached');
            },
          },
        },
      },
      () => {
        assert.equal(readStoredGlobalErrorTheme(), null);
        assert.doesNotThrow(() => syncGlobalErrorTheme());
      }
    );
  });

  it('deduplicates .rate-surface-dark tokens via @include rate-dark-tokens, preserves dark/light mixin parity, and removes stale .border override', () => {
    const customScss = readFileSync(customScssPath, 'utf8');
    const themeScss = readFileSync(themeScssPath, 'utf8');

    const surfaceDarkBlock = extractBlock(
      customScss,
      '.rate-surface-dark,\n.rate-scoreboard-dark'
    );
    assert.equal(
      extractCustomPropertyNames(surfaceDarkBlock).length,
      0,
      '_custom.scss .rate-surface-dark must not duplicate raw --rate-* declarations'
    );

    const sharedDarkBlock = extractBlock(
      themeScss,
      ":root[data-bs-theme='dark'],\n.rate-surface-dark,\n.rate-scoreboard-dark"
    );
    assert.match(
      sharedDarkBlock,
      /@include\s+rate-dark-tokens\s*;/,
      '_theme.scss must apply @include rate-dark-tokens to :root[data-bs-theme="dark"], .rate-surface-dark, and .rate-scoreboard-dark'
    );

    const darkMixinTokens = extractCustomPropertyNames(
      extractBlock(themeScss, '@mixin rate-dark-tokens')
    );
    const lightMixinTokens = extractCustomPropertyNames(
      extractBlock(themeScss, '@mixin rate-light-tokens')
    );
    assert.deepEqual(
      lightMixinTokens,
      darkMixinTokens,
      '@mixin rate-light-tokens must reset every custom property defined by @mixin rate-dark-tokens'
    );

    const compiled = sass.compile(styleScssPath, { style: 'compressed' }).css;
    assert.match(
      compiled,
      /:root\[data-bs-theme=dark\],\.rate-surface-dark,\.rate-scoreboard-dark\{[^}]*--rate-bg-canvas:\s*#0b0d11/,
      'compiled style.scss must emit dark canvas token once across :root[data-bs-theme=dark], .rate-surface-dark, and .rate-scoreboard-dark'
    );
    assert.doesNotMatch(
      compiled,
      /:root\[data-bs-theme=dark\]\s+\.border\{/,
      'compiled style.scss must omit stale :root[data-bs-theme=dark] .border !important override'
    );
  });

  it('keeps all touched files free of em-dashes, en-dashes, and HTML dash entities', () => {
    const testSelfPath = fileURLToPath(import.meta.url);
    for (const [label, filePath] of [
      ['lib/theme.ts', themeLibPath],
      ['app/[locale]/layout.tsx', localeLayoutPath],
      ['app/not-found.tsx', rootNotFoundPath],
      ['app/global-error.tsx', globalErrorPath],
      ['scss/_custom.scss', customScssPath],
      ['scss/_theme.scss', themeScssPath],
      ['dark-theme-ws1.test.ts', testSelfPath],
    ] as const) {
      const content = readFileSync(filePath, 'utf8');
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(content),
        false,
        `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
    }
  });
});
