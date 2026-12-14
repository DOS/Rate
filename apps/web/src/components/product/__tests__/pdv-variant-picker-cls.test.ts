import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import ItemVariantPicker, {
  type ItemVariantOption,
} from '../item/ItemVariantPicker';
import { ItemVariantPickerFallback } from '../LazyProductSectionLoaders';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const pickerPath = join(
  webSrcDir,
  'components/product/item/ItemVariantPicker.tsx'
);
const loadersPath = join(
  webSrcDir,
  'components/product/LazyProductSectionLoaders.tsx'
);
const pdvPagePath = join(webSrcDir, 'app/[locale]/smartphones/[slug]/page.tsx');
const testFilePath = fileURLToPath(import.meta.url);

const S24_ULTRA_OPTIONS: readonly ItemVariantOption[] = [
  { key: '256gb', label: '256GB', priceLabel: 'Từ 19.990.000 ₫' },
  { key: '512gb', label: '512GB', priceLabel: 'Từ 23.990.000 ₫' },
  { key: '1tb', label: '1TB', priceLabel: 'Từ 28.990.000 ₫' },
];

const SINGLE_OPTION: readonly ItemVariantOption[] = [
  { key: '256gb', label: '256GB', priceLabel: 'Từ 19.990.000 ₫' },
];

const LEGACY_BOOTSTRAP_RE =
  /(?:^|\s)(?:btn(?:-(?:primary|secondary|outline-\w+|sm|lg))?|d-(?:inline-)?(?:flex|grid|block|none)|flex-column|flex-grow-1|flex-shrink-0|justify-content-[\w-]+|align-items-[\w-]+|fw-(?:bold|semibold|medium|normal)|mb-[0-5]|mt-[1-4]|px-[2-4]|py-[45]|gap-[123])(?=\s|$)/;

function extractTagClassTokens(
  html: string,
  tagName: string,
  marker: string
): Set<string> {
  const re = new RegExp(`<${tagName}\\b[^>]*>`, 'g');
  for (const match of html.matchAll(re)) {
    const tag = match[0];
    if (tag.includes(marker)) {
      const cls = /\bclass="([^"]*)"/.exec(tag);
      assert.ok(cls, `<${tagName}> with ${marker} must have a class attribute`);
      return new Set(cls[1]!.split(/\s+/).filter(Boolean));
    }
  }
  assert.fail(`Could not find <${tagName}> containing ${marker} in HTML`);
}

function extractAllClasses(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/\bclass="([^"]*)"/g)) {
    if (m[1]) out.push(m[1]);
  }
  return out;
}

describe('PDV Mobile CLS elimination (DOS/Rate#3966)', () => {
  const pickerSrc = readFileSync(pickerPath, 'utf8');
  const loadersSrc = readFileSync(loadersPath, 'utf8');
  const pdvPageSrc = readFileSync(pdvPagePath, 'utf8');
  const selfSrc = readFileSync(testFilePath, 'utf8');

  it('uses deterministic 2-column mobile grid and nowrap price label for multi-option ItemVariantPicker', () => {
    const html = renderToStaticMarkup(
      React.createElement(ItemVariantPicker, {
        options: S24_ULTRA_OPTIONS,
        defaultKey: '256gb',
        label: 'Dung lượng',
      })
    );

    const groupTokens = extractTagClassTokens(
      html,
      'div',
      'data-testid="pdv-variant-picker"'
    );
    for (const token of [
      'mb-[0px]',
      'grid',
      'grid-cols-2',
      'gap-[6px]',
      'sm:flex',
      'sm:flex-wrap',
    ]) {
      assert.ok(
        groupTokens.has(token),
        `ItemVariantPicker multi-option container must include ${token}`
      );
    }

    assert.ok(html.includes('role="group"'));
    assert.ok(html.includes('aria-label="Dung lượng"'));

    for (const opt of S24_ULTRA_OPTIONS) {
      const btnTokens = extractTagClassTokens(
        html,
        'button',
        `data-variant="${opt.key}"`
      );
      for (const token of [
        'w-full',
        'sm:w-auto',
        'min-w-0',
        'flex-col',
        'items-start',
        'gap-[2px]',
        'px-[12px]',
        'py-[4px]',
        'text-left',
        'min-h-9',
        'text-[13px]',
        'leading-tight',
      ]) {
        assert.ok(
          btnTokens.has(token),
          `ItemVariantPicker button ${opt.key} must include ${token}`
        );
      }
      assert.ok(
        html.includes(
          `aria-pressed="${opt.key === '256gb' ? 'true' : 'false'}" data-variant="${opt.key}"`
        ),
        `ItemVariantPicker button ${opt.key} must preserve aria-pressed state`
      );
    }

    const priceSpanMatches = [
      ...html.matchAll(
        /<span class="([^"]*rate-tabular[^"]*)">([^<]*)<\/span>/g
      ),
    ];
    assert.equal(priceSpanMatches.length, 3);
    for (const match of priceSpanMatches) {
      const tokens = new Set(match[1]!.split(/\s+/).filter(Boolean));
      assert.ok(
        tokens.has('whitespace-nowrap'),
        'Price span must include whitespace-nowrap to prevent font-swap line wrap'
      );
      assert.ok(
        tokens.has('max-w-full'),
        'Price span must include max-w-full to stay inside its grid cell'
      );
    }

    for (const cls of extractAllClasses(html)) {
      assert.doesNotMatch(
        cls,
        LEGACY_BOOTSTRAP_RE,
        `ItemVariantPicker rendered legacy Bootstrap class: ${cls}`
      );
    }
  });

  it('keeps single-option and empty ItemVariantPicker on flex-wrap without forced 2-column grid', () => {
    const singleHtml = renderToStaticMarkup(
      React.createElement(ItemVariantPicker, {
        options: SINGLE_OPTION,
        defaultKey: '256gb',
        label: 'Dung lượng',
      })
    );
    const singleGroup = extractTagClassTokens(
      singleHtml,
      'div',
      'data-testid="pdv-variant-picker"'
    );
    assert.ok(singleGroup.has('flex'));
    assert.ok(singleGroup.has('flex-wrap'));
    assert.ok(!singleGroup.has('grid-cols-2'));

    const singleBtn = extractTagClassTokens(
      singleHtml,
      'button',
      'data-variant="256gb"'
    );
    assert.ok(!singleBtn.has('w-full'));
    assert.ok(singleBtn.has('min-w-0'));

    const emptyHtml = renderToStaticMarkup(
      React.createElement(ItemVariantPicker, {
        options: [],
        defaultKey: '',
        label: 'Dung lượng',
      })
    );
    assert.ok(!emptyHtml.includes('<button'));
  });

  it('renders ItemVariantPickerFallback with 1:1 SSR geometry parity, disabled buttons, and aria-busy="true"', () => {
    const props = {
      options: S24_ULTRA_OPTIONS,
      defaultKey: '512gb',
      label: 'Dung lượng',
    };
    const hydratedHtml = renderToStaticMarkup(
      React.createElement(ItemVariantPicker, props)
    );
    const fallbackHtml = renderToStaticMarkup(
      React.createElement(ItemVariantPickerFallback, props)
    );
    const fallbackSsrHtml = renderToString(
      React.createElement(ItemVariantPickerFallback, props)
    );

    assert.ok(fallbackSsrHtml.includes('data-testid="pdv-variant-picker"'));
    assert.ok(fallbackHtml.includes('aria-busy="true"'));
    assert.ok(fallbackHtml.includes('data-lazy-section="variant-picker"'));
    assert.ok(fallbackHtml.includes('role="group"'));
    assert.ok(fallbackHtml.includes('aria-label="Dung lượng"'));
    assert.ok(fallbackHtml.includes('class="sr-only" aria-live="polite"'));
    assert.ok(fallbackHtml.includes('512GB: Từ 23.990.000 ₫'));

    const hydratedGroup = extractTagClassTokens(
      hydratedHtml,
      'div',
      'data-testid="pdv-variant-picker"'
    );
    const fallbackGroup = extractTagClassTokens(
      fallbackHtml,
      'div',
      'data-testid="pdv-variant-picker"'
    );
    assert.deepEqual(
      [...fallbackGroup].sort(),
      [...hydratedGroup].sort(),
      'Fallback container classes must match hydrated ItemVariantPicker container exactly'
    );

    const geometryTokens = [
      'rounded-[var(--rate-radius-btn)]',
      'text-[13px]',
      'leading-tight',
      'h-auto',
      'max-w-full',
      'whitespace-normal',
      'min-h-9',
      'min-w-0',
      'flex-col',
      'items-start',
      'gap-[2px]',
      'px-[12px]',
      'py-[4px]',
      'text-left',
      'w-full',
      'sm:w-auto',
    ];

    for (const opt of S24_ULTRA_OPTIONS) {
      const active = opt.key === '512gb';
      const hydratedBtn = extractTagClassTokens(
        hydratedHtml,
        'button',
        `data-variant="${opt.key}"`
      );
      const fallbackBtn = extractTagClassTokens(
        fallbackHtml,
        'button',
        `data-variant="${opt.key}"`
      );

      for (const token of geometryTokens) {
        assert.ok(
          hydratedBtn.has(token) && fallbackBtn.has(token),
          `Both hydrated and fallback button ${opt.key} must include geometry token ${token}`
        );
      }

      const expectedToneTokens = active
        ? ['bg-fg-primary', 'text-canvas', 'border-fg-primary']
        : ['bg-surface', 'text-fg-primary', 'border-border-strong'];
      for (const token of expectedToneTokens) {
        assert.ok(
          hydratedBtn.has(token) && fallbackBtn.has(token),
          `Both hydrated and fallback button ${opt.key} must include tone token ${token}`
        );
      }

      // Full non-hover/non-disabled token set parity catches future Button cva drift.
      const stripInteractiveStates = (tokens: Set<string>) =>
        [...tokens]
          .filter(
            (token) =>
              !token.startsWith('hover:') && !token.startsWith('disabled:')
          )
          .sort();
      assert.deepEqual(
        stripInteractiveStates(fallbackBtn),
        stripInteractiveStates(hydratedBtn),
        `Fallback button ${opt.key} non-interactive classes must match hydrated Button 1:1`
      );

      const buttonMatch = new RegExp(
        `<button\\b[^>]*data-variant="${opt.key}"[^>]*>`
      ).exec(fallbackHtml);
      assert.ok(buttonMatch, `Fallback button ${opt.key} must render`);
      assert.ok(
        /\bdisabled(?:=""|\b)/.test(buttonMatch[0]),
        `Fallback button ${opt.key} must be disabled until hydration`
      );
      assert.ok(
        buttonMatch[0].includes('data-slot="button"'),
        `Fallback button ${opt.key} must carry data-slot="button"`
      );
      assert.ok(
        buttonMatch[0].includes(`aria-pressed="${active ? 'true' : 'false'}"`),
        `Fallback button ${opt.key} must preserve aria-pressed=${String(active)}`
      );
    }

    // Single-option fallback must also match hydrated ItemVariantPicker layout 1:1.
    const singleFallbackHtml = renderToStaticMarkup(
      React.createElement(ItemVariantPickerFallback, {
        options: SINGLE_OPTION,
        defaultKey: '256gb',
        label: 'Dung lượng',
      })
    );
    const singleFallbackGroup = extractTagClassTokens(
      singleFallbackHtml,
      'div',
      'data-testid="pdv-variant-picker"'
    );
    assert.ok(singleFallbackGroup.has('flex'));
    assert.ok(singleFallbackGroup.has('flex-wrap'));
    assert.ok(!singleFallbackGroup.has('grid-cols-2'));
    const singleFallbackBtn = extractTagClassTokens(
      singleFallbackHtml,
      'button',
      'data-variant="256gb"'
    );
    assert.ok(!singleFallbackBtn.has('w-full'));
    assert.ok(singleFallbackBtn.has('min-w-0'));

    for (const cls of extractAllClasses(fallbackHtml)) {
      assert.doesNotMatch(
        cls,
        LEGACY_BOOTSTRAP_RE,
        `ItemVariantPickerFallback rendered legacy Bootstrap class: ${cls}`
      );
    }
  });

  it('sanitizes adversarial props in ItemVariantPickerFallback without throwing', () => {
    const sparse: unknown[] = [];
    sparse[0] = { key: '128gb', label: '128GB\u0007', priceLabel: '10M\uD800' };
    sparse[2] = { key: '128gb', label: 'DUP', priceLabel: 'DUP' };
    sparse[3] = {
      key: '256gb',
      label: '256GB',
      priceLabel: '12M',
    };
    const throwingArray = new Proxy([], {
      get() {
        throw new Error('revoked');
      },
    });

    const sparseHtml = renderToStaticMarkup(
      React.createElement(ItemVariantPickerFallback, {
        options: sparse as unknown as readonly ItemVariantOption[],
        defaultKey: '128gb',
        label: 'Size\u0000',
      })
    );
    assert.ok(sparseHtml.includes('data-variant="128gb"'));
    assert.ok(sparseHtml.includes('data-variant="256gb"'));
    assert.ok(!sparseHtml.includes('DUP'));
    assert.ok(!sparseHtml.includes('\u0007'));
    assert.ok(!sparseHtml.includes('\u0000'));
    assert.ok(!sparseHtml.includes('\uD800'));

    const emptyProxyHtml = renderToStaticMarkup(
      React.createElement(ItemVariantPickerFallback, {
        options: throwingArray as unknown as readonly ItemVariantOption[],
        defaultKey: '128gb',
        label: 'Size',
      })
    );
    assert.ok(emptyProxyHtml.includes('data-testid="pdv-variant-picker"'));
    assert.ok(!emptyProxyHtml.includes('<button'));
  });

  it('keeps LazyProductSectionLoaders code-split with zero extra runtime imports and removes min-h-[40px] shell', () => {
    assert.match(
      loadersSrc,
      /const\s+InnerItemVariantPicker\s*=\s*React\.lazy\(\s*\(\)\s*=>\s*import\(['"]@\/components\/product\/item\/ItemVariantPicker['"]\)\s*\)/,
      'InnerItemVariantPicker must stay code-split via React.lazy'
    );
    assert.match(
      loadersSrc,
      /<Suspense\s+fallback=\{<ItemVariantPickerFallback\s+\{\.\.\.props\}\s*\/>\}>/,
      'LazyItemVariantPicker must use ItemVariantPickerFallback as Suspense fallback'
    );
    assert.doesNotMatch(
      loadersSrc,
      /fallback=\{<div\s+aria-busy="true"\s+className="min-h-\[40px\]"\s*\/>\}/,
      'Legacy 40px Suspense fallback shell must be removed'
    );

    const runtimeImports = [
      ...loadersSrc.matchAll(
        /^import\s+(?!type\b)[\s\S]*?\sfrom\s+['"]([^'"]+)['"];/gm
      ),
    ].map((m) => m[1]);
    assert.deepEqual(
      runtimeImports,
      ['react'],
      'LazyProductSectionLoaders.tsx must not add any runtime module imports beyond react'
    );
  });

  it('stabilizes PriceStrip heading height on mobile and preserves pdv-variant-strip in smartphones/[slug]/page.tsx', () => {
    assert.match(
      pdvPageSrc,
      /data-testid="pdv-variant-strip"/,
      'smartphones/[slug]/page.tsx must preserve data-testid="pdv-variant-strip"'
    );
    assert.match(
      pdvPageSrc,
      /<PriceStripLabel\s+className="min-h-\[40px\]\s+leading-\[20px\]\s+sm:min-h-0">[\s\S]*?t\('priceReferenceLabel'/,
      'PriceStripLabel must reserve deterministic 2-line height on mobile (min-h-[40px] leading-[20px] sm:min-h-0) to prevent 412x823 font-swap CLS'
    );
  });

  it('contains zero em-dashes or en-dashes across modified picker/loader files and this test', () => {
    for (const [name, src] of [
      ['ItemVariantPicker.tsx', pickerSrc],
      ['LazyProductSectionLoaders.tsx', loadersSrc],
      ['pdv-variant-picker-cls.test.ts', selfSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]/,
        `${name} must not contain em-dash or en-dash characters`
      );
    }
  });
});
