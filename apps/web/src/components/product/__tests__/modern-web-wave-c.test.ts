import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as sass from 'sass';
import ProductDetailJumpBar, {
  JUMP_BAR_CLEARANCE_CSS_VAR,
  computeJumpScrollTop,
  computeJumpTabHorizontalScroll,
  focusJumpTarget,
  resolveActiveJumpSection,
  resolveJumpScrollBehavior,
  sanitizeJumpBarItems,
} from '../ProductDetailJumpBar';
import MobileQuickDock, {
  MOBILE_DOCK_OFFSET_CSS_VAR,
  formatMobileDockAriaLabel,
  hasActiveOpenDialog,
  resolveActiveDockItem,
  resolveMobileDockColumns,
  shouldHideMobileQuickDock,
} from '../MobileQuickDock';
import { resolveActiveCompareToggleItem } from '../../compare/CompareQuickToggle';

const here = dirname(fileURLToPath(import.meta.url));
const productDir = join(here, '..');
const webSrcDir = join(here, '..', '..', '..');
const webRoot = join(webSrcDir, '..');

const deletedJumpBarCssPath = join(
  productDir,
  'ProductDetailJumpBar.module.css'
);
const jumpBarTsxPath = join(productDir, 'ProductDetailJumpBar.tsx');
const deletedDockCssPath = join(productDir, 'MobileQuickDock.module.css');
const dockTsxPath = join(productDir, 'MobileQuickDock.tsx');
const productPartialPath = join(webSrcDir, 'app/style/scss/_product.scss');
const pdvPagePath = join(webSrcDir, 'app/[locale]/smartphones/[slug]/page.tsx');
const homePagePath = join(webSrcDir, 'app/[locale]/page.tsx');
const pageShellPath = join(webSrcDir, 'app/[locale]/components/page-shell.tsx');
const styleScssPath = join(webSrcDir, 'app/style/scss/style.scss');

const SAMPLE_DOCK_LABELS = {
  dockAria: 'Quick product actions',
  compare: 'Compare',
  compared: 'Compared',
  compareLimit: 'Tray full',
  watchPrice: 'Watch price',
  watchingPrice: 'Watching',
  askAi: 'Ask Rate AI',
} as const;

const SAMPLE_ITEM = {
  slug: 'iphone-16-pro-max-256gb',
  name: 'iPhone 16 Pro Max 256GB',
  brand: 'Apple',
  thumbnail: 'https://cdn.rate.vn/phones/iphone-16-pm.webp',
  min_price: 29_990_000,
  currency: 'VND' as const,
  categoryPath: '/smartphones',
};

describe('Wave C: PDP Sticky Jump Bar (DOS/Rate#4225)', () => {
  it('sanitizes jump items, deduplicates IDs, and blocks unsafe keys', () => {
    const cleaned = sanitizeJumpBarItems([
      { id: '#specs-section', label: 'Specs' },
      { id: 'specs-section', label: 'Duplicate' },
      { id: '__proto__', label: 'Blocked' },
      { id: 'bad id!', label: 'Invalid' },
      { id: 'jreviews-section', label: '  Reviews (12)  ' },
      { id: 'offers-table', label: '' },
    ]);
    assert.deepEqual(cleaned, [
      { id: 'specs-section', label: 'Specs' },
      { id: 'jreviews-section', label: 'Reviews (12)' },
    ]);
  });

  it('resolves active section across intersecting, scrolled-past, and top-of-page states', () => {
    const order = [
      'specs-section',
      'jreviews-section',
      'pdv-price-history',
      'offers-table',
    ];

    // Prefers intersecting section closest to the reading threshold.
    assert.equal(
      resolveActiveJumpSection(
        [
          { id: 'specs-section', isIntersecting: true, top: -220 },
          { id: 'jreviews-section', isIntersecting: true, top: 132 },
          { id: 'pdv-price-history', isIntersecting: false, top: 920 },
        ],
        order,
        'specs-section',
        140
      ),
      'jreviews-section'
    );

    // Falls back to the last passed section when inside a long gap between observer bands.
    assert.equal(
      resolveActiveJumpSection(
        [
          { id: 'specs-section', isIntersecting: false, top: -900 },
          { id: 'jreviews-section', isIntersecting: false, top: -180 },
          { id: 'pdv-price-history', isIntersecting: false, top: 640 },
        ],
        order,
        'specs-section',
        140
      ),
      'jreviews-section'
    );

    // Keeps current active ID when all sections remain below the threshold.
    assert.equal(
      resolveActiveJumpSection(
        [{ id: 'specs-section', isIntersecting: false, top: 420 }],
        order,
        'specs-section',
        140
      ),
      'specs-section'
    );

    assert.equal(resolveActiveJumpSection([], [], null), null);
  });

  it('computes clamped jump scroll targets, reduced-motion scroll behavior, and horizontal tab centering', () => {
    assert.equal(computeJumpScrollTop(520, 300, 136), 684);
    assert.equal(computeJumpScrollTop(40, 20, 136), 0);
    assert.equal(resolveJumpScrollBehavior(true), 'auto');
    assert.equal(resolveJumpScrollBehavior(false), 'smooth');
    // Already visible tab returns null.
    assert.equal(computeJumpTabHorizontalScroll(40, 90, 0, 320), null);
    // Off-screen right tab centers cleanly inside nav container.
    assert.equal(computeJumpTabHorizontalScroll(340, 100, 0, 320), 230);
  });

  it('renders accessible SSR markup with aria-current="location" and preserves CSS contracts', () => {
    const html = renderToStaticMarkup(
      React.createElement(ProductDetailJumpBar, {
        ariaLabel: 'Jump to a section',
        testId: 'pdv-jump-nav',
        items: [
          { id: 'specs-section', label: 'Specs' },
          { id: 'jreviews-section', label: 'Reviews (12)' },
          { id: 'pdv-price-history', label: 'Price history' },
          { id: 'offers-table', label: 'Where to buy (3)' },
        ],
      })
    );

    assert.match(html, /<nav\b[^>]*data-testid="pdv-jump-nav"/);
    assert.match(html, /aria-label="Jump to a section"/);
    assert.match(html, /href="#specs-section"[^>]*aria-current="location"/);
    assert.match(html, /href="#jreviews-section"/);
    assert.match(html, /href="#pdv-price-history"/);
    assert.match(html, /href="#offers-table"/);

    // Renders nothing when no valid sections exist.
    const emptyHtml = renderToStaticMarkup(
      React.createElement(ProductDetailJumpBar, {
        ariaLabel: 'Jump to a section',
        items: [],
      })
    );
    assert.equal(emptyHtml, '');

    assert.equal(
      existsSync(deletedJumpBarCssPath),
      false,
      'ProductDetailJumpBar.module.css must stay deleted to keep PDP under the 36 KB Production CSS budget (DOS/Rate#4230)'
    );

    const productScss = readFileSync(productPartialPath, 'utf8');
    const jumpTsx = readFileSync(jumpBarTsxPath, 'utf8');
    assert.match(html, /\bsticky\b/);
    assert.match(html, /\bh-\[36px\]/);
    assert.match(html, /\brounded-\[6px\]/);
    assert.match(html, /text-transform:none/);
    assert.match(html, /motion-reduce:transition-none/);
    assert.match(productScss, /@container\s+scroll-state\(stuck:\s*top\)/);
    assert.match(productScss, /top:\s*var\(--rate-pdv-jump-top,\s*74px\)/);
    assert.match(productScss, /top:\s*var\(--rate-pdv-jump-top,\s*68px\)/);
    assert.doesNotMatch(jumpTsx, /\b100vw\b/);
    assert.doesNotMatch(jumpTsx, /color-mix\(\s*in\s+oklch\b/i);
  });
});

describe('Wave C: Mobile Thumb-Zone Quick Dock (DOS/Rate#4225)', () => {
  it('yields cleanly whenever Ask Rate AI, Cmd+K, or any native <dialog open> is active', () => {
    assert.equal(
      shouldHideMobileQuickDock({
        assistantOpen: false,
        commandPaletteOpen: false,
        hasOpenModalDialog: false,
      }),
      false
    );
    assert.equal(
      shouldHideMobileQuickDock({
        assistantOpen: true,
        commandPaletteOpen: false,
        hasOpenModalDialog: false,
      }),
      true
    );
    assert.equal(
      shouldHideMobileQuickDock({
        assistantOpen: false,
        commandPaletteOpen: true,
        hasOpenModalDialog: false,
      }),
      true
    );
    assert.equal(
      shouldHideMobileQuickDock({
        assistantOpen: false,
        commandPaletteOpen: false,
        hasOpenModalDialog: true,
      }),
      true
    );

    assert.equal(hasActiveOpenDialog(null), false);
    assert.equal(
      hasActiveOpenDialog({
        querySelector: (selector: string) =>
          selector === 'dialog[open]' ? ({} as Element) : null,
      }),
      true
    );
    assert.equal(hasActiveOpenDialog({ querySelector: () => null }), false);
  });

  it('formats WCAG 2.5.3 label-in-name aria-labels and adapts column count per entity capability', () => {
    assert.equal(
      formatMobileDockAriaLabel('Compare', 'iPhone 16 Pro Max'),
      'Compare: iPhone 16 Pro Max'
    );
    assert.equal(formatMobileDockAriaLabel('Watch price', ''), 'Watch price');
    assert.equal(
      resolveMobileDockColumns({ showWatchPrice: true, showAskAi: true }),
      3
    );
    assert.equal(
      resolveMobileDockColumns({ showWatchPrice: false, showAskAi: true }),
      2
    );
    assert.equal(
      resolveMobileDockColumns({ showWatchPrice: true, showAskAi: false }),
      2
    );
    assert.equal(
      resolveMobileDockColumns({ showWatchPrice: false, showAskAi: false }),
      1
    );
    assert.equal(MOBILE_DOCK_OFFSET_CSS_VAR, '--rate-mobile-dock-offset');
  });

  it('renders accessible SSR dock controls with safe-area styling and respects assistant feature flag', () => {
    const prevFlag = process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
    try {
      process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED = 'true';
      const fullHtml = renderToStaticMarkup(
        React.createElement(MobileQuickDock, {
          item: SAMPLE_ITEM,
          showWatchPrice: true,
          labels: SAMPLE_DOCK_LABELS,
        })
      );
      assert.match(fullHtml, /role="region"/);
      assert.match(fullHtml, /data-testid="pdv-mobile-quick-dock"/);
      assert.match(fullHtml, /data-testid="mobile-dock-compare"/);
      assert.match(fullHtml, /data-testid="mobile-dock-watch"/);
      assert.match(fullHtml, /data-testid="mobile-dock-ask-ai"/);
      assert.match(fullHtml, /aria-controls="rate-assistant-sidebar"/);
      assert.match(fullHtml, /--rate-dock-cols:3/);
      // Ask AI CTA sits on bg-brand with white text-brand-fg, so it must use
      // the unboxed single-color starFill symbol instead of boxed rate-icon-star.
      const askAiBtnMatch = fullHtml.match(
        /<button[^>]*data-testid="mobile-dock-ask-ai"[^>]*>[\s\S]*?<\/button>/
      );
      assert.ok(askAiBtnMatch, 'mobile-dock-ask-ai button must render');
      assert.ok(
        askAiBtnMatch[0].includes(
          'href="/img/icons.svg?v=4#rate-icon-starFill"'
        ),
        'mobile-dock-ask-ai must use unboxed starFill sprite symbol'
      );
      assert.equal(
        askAiBtnMatch[0].includes('#rate-icon-star"'),
        false,
        'mobile-dock-ask-ai must not use boxed rate-icon-star tile'
      );
      // One row only (DOS/Rate#6924): AI deal hunt lives in the price strip.
      assert.equal(fullHtml.includes('ai-deal-hunt'), false);
      assert.equal(fullHtml.match(/min-h-\[44px\]/g)?.length, 3);
      // Never collides with hero .rate-chip-btn selector counts.
      assert.equal(fullHtml.includes('rate-chip-btn'), false);

      delete process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
      const noAiHtml = renderToStaticMarkup(
        React.createElement(MobileQuickDock, {
          item: SAMPLE_ITEM,
          showWatchPrice: false,
          labels: SAMPLE_DOCK_LABELS,
        })
      );
      assert.match(noAiHtml, /data-testid="mobile-dock-compare"/);
      assert.equal(noAiHtml.includes('mobile-dock-watch'), false);
      assert.equal(noAiHtml.includes('mobile-dock-ask-ai'), false);
      assert.match(noAiHtml, /--rate-dock-cols:1/);
    } finally {
      if (prevFlag === undefined) {
        delete process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED;
      } else {
        process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED = prevFlag;
      }
    }

    assert.equal(
      existsSync(deletedDockCssPath),
      false,
      'MobileQuickDock.module.css must stay deleted to keep PDP under the 36 KB Production CSS budget (DOS/Rate#4230)'
    );

    const dockTsx = readFileSync(dockTsxPath, 'utf8');
    assert.match(dockTsx, /env\(safe-area-inset-bottom,\s*0px\)/);
    assert.match(dockTsx, /\bmd:hidden\b/);
    assert.match(dockTsx, /\bmin-h-\[44px\]/);
    assert.match(dockTsx, /motion-reduce:transition-none/);
    assert.doesNotMatch(dockTsx, /\b100vw\b/);
    assert.doesNotMatch(dockTsx, /color-mix\(\s*in\s+oklch\b/i);
  });
});

describe('Wave C: Homepage 0 B JS budget, CSS budget, PDP adoption, and i18n parity', () => {
  it('keeps Wave C components off homepage and shared PageShell, and keeps style.scss <= 22,500 B', () => {
    const homeSrc = readFileSync(homePagePath, 'utf8');
    const shellSrc = readFileSync(pageShellPath, 'utf8');
    for (const symbol of [
      'ProductDetailJumpBar',
      'MobileQuickDock',
      'InfoTip',
    ]) {
      assert.equal(
        homeSrc.includes(symbol),
        false,
        `Homepage must not import ${symbol}`
      );
      assert.equal(
        shellSrc.includes(symbol),
        false,
        `PageShell must not import ${symbol}`
      );
    }

    const compiledStyleCss = sass.compile(styleScssPath, {
      style: 'compressed',
    }).css;
    const styleBytes = Buffer.byteLength(compiledStyleCss, 'utf8');
    assert.ok(
      styleBytes <= 22_500,
      `Compiled style.scss (${styleBytes} B) must stay <= 22,500 B`
    );

    const pdvSrc = readFileSync(pdvPagePath, 'utf8');
    for (const marker of [
      // Renders pdv-ai-deal-hunt-btn (ItemSizePriceStrip does for lazy sizes).
      '<ProductShareAuditButton',
      'ProductDetailJumpBar',
      'MobileQuickDock',
      'testId="pdv-bayesian-info"',
      'testId="pdv-verified-price-info"',
    ]) {
      assert.ok(
        pdvSrc.includes(marker),
        `ProductDetailView must wire ${marker}`
      );
    }
    assert.equal(
      pdvSrc.includes('testId="pdv-score-filter-info"'),
      false,
      'ProductDetailView must remove redundant per-row pdv-score-filter-info InfoTip (DOS/Rate#4857)'
    );
    assert.equal(
      pdvSrc.includes('testId="pdv-expert-score-info"'),
      false,
      'ProductDetailView must remove redundant per-row pdv-expert-score-info InfoTip (DOS/Rate#4857)'
    );

    // Zero em/en-dashes in all new Wave C source files.
    for (const filePath of [jumpBarTsxPath, dockTsxPath]) {
      const content = readFileSync(filePath, 'utf8');
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(content),
        false,
        `${filePath} must not contain em/en-dashes`
      );
    }
  });

  it('maintains complete vi/en i18n parity with zero /10 strings and zero em/en-dashes', () => {
    const waveCKeys = [
      'jumpNavPlaceDetails',
      'expertScoreInfoLabel',
      'expertScoreInfo',
      'automatedBenchmarkInfoLabel',
      'automatedBenchmarkInfo',
      'bayesianConfidenceInfoLabel',
      'bayesianConfidenceInfo',
      'bayesianConfidenceInfoWithPct',
      'verifiedPriceInfoLabel',
      'verifiedPriceInfo',
      'mobileDockAria',
      'mobileDockCompare',
      'mobileDockCompared',
      'mobileDockCompareLimit',
      'mobileDockWatch',
      'mobileDockWatched',
      'mobileDockAskAi',
    ] as const;

    const catalogs = {
      vi: JSON.parse(
        readFileSync(join(webRoot, 'locales/vi.json'), 'utf8')
      ) as {
        productDetail: Record<string, string>;
      },
      en: JSON.parse(
        readFileSync(join(webRoot, 'locales/en.json'), 'utf8')
      ) as {
        productDetail: Record<string, string>;
      },
    };

    for (const key of waveCKeys) {
      const viVal = catalogs.vi.productDetail[key];
      const enVal = catalogs.en.productDetail[key];
      assert.ok(viVal && viVal.trim().length > 0, `vi.productDetail.${key}`);
      assert.ok(enVal && enVal.trim().length > 0, `en.productDetail.${key}`);
      for (const [loc, val] of [
        ['vi', viVal],
        ['en', enVal],
      ] as const) {
        assert.equal(
          /[\u2013\u2014]|&[mn]dash;/i.test(val),
          false,
          `${loc}.productDetail.${key} must not contain em/en-dashes`
        );
        assert.equal(
          /\/\s*10\b|thang\s+10|10[- ]point|out\s+of\s+10|10bod/i.test(val),
          false,
          `${loc}.productDetail.${key} must obey 5-star UI rule`
        );
      }
    }

    // Automated benchmark explanation must accurately reflect structured
    // category scoring models rather than claiming hardware/lab testing.
    assert.doesNotMatch(
      catalogs.en.productDetail.automatedBenchmarkInfo!,
      /hardware and lab benchmarks/i
    );
  });

  it('tracks selected variants in MobileQuickDock, keeps z-index below navbar drawer, and aligns Watch Price with hero', () => {
    const baseItem = {
      slug: 'iphone-16-pro-max-256gb',
      name: 'iPhone 16 Pro Max 256GB',
      brand: 'Apple',
      thumbnail: '/img/256.jpg',
      min_price: 28_990_000,
      currency: 'VND' as const,
      categoryPath: '/smartphones',
    };
    const variant512 = {
      ...baseItem,
      slug: 'iphone-16-pro-max-512gb',
      name: 'iPhone 16 Pro Max 512GB',
      min_price: 34_990_000,
    };

    const picked = resolveActiveDockItem(
      baseItem,
      { '256gb': baseItem, '512gb': variant512 },
      '512gb'
    );
    assert.equal(picked.slug, 'iphone-16-pro-max-512gb');
    assert.equal(picked.min_price, 34_990_000);
    assert.deepEqual(
      resolveActiveCompareToggleItem(
        baseItem,
        { '256gb': baseItem, '512gb': variant512 },
        '512gb'
      ),
      picked
    );
    assert.equal(
      resolveActiveDockItem(baseItem, { '256gb': baseItem }, 'unknown').slug,
      baseItem.slug
    );
    assert.equal(
      resolveActiveCompareToggleItem(baseItem, { '256gb': baseItem }, 'unknown')
        .slug,
      baseItem.slug
    );

    // Dock must stay below navbar stacking context (z-index: 1030) and never
    // attach a subtree childList MutationObserver to document.body.
    const dockTsx = readFileSync(dockTsxPath, 'utf8');
    const zMatch = dockTsx.match(/zIndex:\s*(\d+)/);
    assert.ok(zMatch, 'MobileQuickDock must declare explicit zIndex');
    assert.ok(
      Number(zMatch[1]) < 1030,
      `MobileQuickDock zIndex (${zMatch[1]}) must be < 1030 so mobile nav drawer paints above it`
    );
    assert.doesNotMatch(dockTsx, /\bchildList\s*:\s*true\b/);

    // PDV page must pass hero-aligned showWatchPrice={showHeroWatchlist},
    // shared variantItems to both Hero CompareQuickToggle and MobileQuickDock,
    // and distinct automatedBenchmarkInfo hover tooltip copy.
    const pageSrc = readFileSync(pdvPagePath, 'utf8');
    assert.match(pageSrc, /showWatchPrice=\{showHeroWatchlist\}/);
    assert.match(pageSrc, /variantItems:/);
    assert.match(
      pageSrc,
      /<CompareQuickToggle[\s\S]*?\{\.\.\.quickActionVariantProps\}/
    );
    assert.match(
      pageSrc,
      /<MobileQuickDock[\s\S]*?\{\.\.\.quickActionVariantProps\}/
    );
    assert.match(pageSrc, /automatedBenchmarkInfo/);

    // Lazy size panels must preserve the verified-price InfoTip and client keys.
    const lazyPanelSrc = readFileSync(
      join(productDir, 'item/ItemLazySizePanel.tsx'),
      'utf8'
    );
    const clientMsgSrc = readFileSync(
      join(productDir, 'ProductDetailClientMessages.tsx'),
      'utf8'
    );
    assert.match(lazyPanelSrc, /pdv-verified-price-info/);
    assert.match(clientMsgSrc, /'verifiedPriceInfo'/);
    assert.match(clientMsgSrc, /'verifiedPriceInfoLabel'/);
  });

  it('moves keyboard focus cleanly to jumped-to sections and relies on global scroll-padding-top clearance', () => {
    let focusedOpts: FocusOptions | undefined;
    let setTabIndexValue: string | null = null;
    const fakeTarget = {
      tabIndex: -1,
      getAttribute: () => null,
      setAttribute: (name: string, val: string) => {
        if (name === 'tabindex') setTabIndexValue = val;
      },
      focus: (opts?: FocusOptions) => {
        focusedOpts = opts;
      },
    } as unknown as HTMLElement;

    assert.equal(focusJumpTarget(fakeTarget), true);
    assert.equal(setTabIndexValue, '-1');
    assert.deepEqual(focusedOpts, { preventScroll: true });
    assert.equal(focusJumpTarget(null), false);

    assert.equal(JUMP_BAR_CLEARANCE_CSS_VAR, '--rate-pdv-jump-clearance');
    const productScss = readFileSync(
      join(webSrcDir, 'app/style/scss/_product.scss'),
      'utf8'
    );
    assert.match(productScss, /:root:has\(\[data-slot='pdv-jump-shell'\]\)/);
    assert.match(productScss, /--rate-pdv-jump-clearance:\s*3\.875rem;/);
    // Avoid doubling clearance by summing with html { scroll-padding-top } (#6949).
    assert.doesNotMatch(productScss, /scroll-margin-top:/);
    const customScss = readFileSync(
      join(webSrcDir, 'app/style/scss/_custom.scss'),
      'utf8'
    );
    assert.match(
      customScss,
      /scroll-padding-top:\s*calc\(5rem \+ var\(--rate-pdv-jump-clearance,\s*0px\)\)/
    );
  });
});
