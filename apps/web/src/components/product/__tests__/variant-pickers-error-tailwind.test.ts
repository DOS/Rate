import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import type { ItemSizePanelData } from '../../../lib/item-size-panel';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');

const LOCALES = ['vi', 'en'] as const;
type Locale = (typeof LOCALES)[number];

const TARGET_FILES = [
  'components/product/ProductVariantLinks.tsx',
  'components/product/item/ItemVariantPicker.tsx',
  'components/product/item/ItemLazySizePanel.tsx',
  'app/[locale]/error.tsx',
] as const;

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-variant-pickers-error-tailwind',
};

const LEGACY_BOOTSTRAP_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  [
    'btn / btn-*',
    /(?:^|\s)btn(?:-(?:primary|secondary|success|danger|warning|info|light|dark|outline-\w+|sm|lg))?(?=\s|$)/,
  ],
  [
    'badge / card / alert',
    /(?:^|\s)(?:badge(?:-(?:pill))?|card(?:-(?:body|header|footer))?|alert(?:-(?:light|danger|success|warning|info))?|rate-card)(?=\s|$)/,
  ],
  [
    'container / row / col-*',
    /(?:^|\s)(?:container(?:-fluid)?|row|col-(?:\d+|sm-|md-|lg-|xl-)[\w-]*)(?=\s|$)/,
  ],
  [
    'd-flex / d-block / d-none / d-grid',
    /\bd-(?:inline-)?(?:flex|grid|block|none)\b/,
  ],
  [
    'flex-column / justify-content-* / align-items-* / flex-shrink-0',
    /\b(?:flex-column|flex-grow-1|flex-shrink-0|justify-content-[\w-]+|align-items-[\w-]+)\b/,
  ],
  [
    'bg-light / bg-white / bg-dark / bg-danger / bg-opacity-*',
    /\bbg-(?:light|white|dark|primary|danger|success|warning|opacity-\d+)\b/,
  ],
  [
    'text-dark / text-muted / text-light / text-start / text-decoration-*',
    /\btext-(?:dark|muted|secondary|light|danger|success(?:-emphasis)?|uppercase|start|end|decoration-(?:none|line-through))\b/,
  ],
  [
    'min-vh-100 / rounded-pill / rounded-3 / rounded-4 / shadow-sm / visually-hidden',
    /\b(?:min-vh-100|rounded-(?:circle|pill|3|4)|shadow-sm|visually-hidden)\b/,
  ],
  [
    'Bootstrap spacing / heading / font / border utilities',
    /(?:^|\s)(?:fw-(?:bold|semibold|medium|normal)|h[1-6]|small|lh-sm|ms-(?:auto|[12])|me-[12]|pt-[1-5]|py-[45]|px-[2-4]|p-[2-5]|p-md-5|mb-[0-5]|mt-[1-4]|gap-[123]|border-0|overflow-auto)(?=\s|$)/,
  ],
];

function fullMessages(locale: Locale) {
  return locale === 'en' ? enMessages : viMessages;
}

function clientMessages(locale: Locale) {
  return fullMessages(locale) as unknown as Record<string, unknown>;
}

function extractSourceClassStrings(src: string): string[] {
  const classes: string[] = [];
  for (const m of src.matchAll(/\bclassName\s*=\s*"([^"]*)"/g)) {
    classes.push(m[1] ?? '');
  }
  for (const m of src.matchAll(/\bclassName\s*=\s*\{([^}]*)\}/g)) {
    const expr = m[1] ?? '';
    for (const lit of expr.matchAll(/['"`]([^'"`]+)['"`]/g)) {
      classes.push(lit[1] ?? '');
    }
  }
  return classes;
}

function extractHtmlClasses(html: string): string[] {
  const classes: string[] = [];
  for (const m of html.matchAll(/\bclass="([^"]*)"/g)) {
    classes.push(m[1] ?? '');
  }
  return classes;
}

function assertNoLegacyBootstrap(
  classes: readonly string[],
  contextLabel: string
) {
  for (const cls of classes) {
    for (const [patternLabel, re] of LEGACY_BOOTSTRAP_PATTERNS) {
      assert.doesNotMatch(
        cls,
        re,
        `${contextLabel}: class "${cls}" must not contain legacy Bootstrap pattern: ${patternLabel}`
      );
    }
  }
}

function makeSizePanelData(offerCount: number): ItemSizePanelData {
  return {
    product: {
      id: 'item-1',
      slug: 'iphone-16-256gb',
      name: 'iPhone 16 256GB',
      display_names: {
        vi: 'iPhone 16 256GB',
        en: 'iPhone 16 256GB',
      },
      brand: 'Apple',
      model_key: 'apple:iphone-16:256gb',
      image: null,
    },
    offers: Array.from({ length: offerCount }, (_, i) => ({
      id: `offer-${i}`,
      platform: 'shopee',
      title: `iPhone 16 256GB ${i}`,
      price_current: 21_990_000 + i * 100_000,
      price_original: 24_990_000,
      stock: 5,
      availability: 'in_stock',
      rating_star: 4.9,
      rating_count: 80,
      url: `https://shopee.vn/item-${i}`,
      merchant: {
        id: `m-${i}`,
        name: `Official Store ${i}`,
        platform: 'shopee',
        tier: 'mall',
        trust_score: 96,
      },
    })) as unknown as ItemSizePanelData['offers'],
    priceHistory: {
      currentMinPrice: offerCount > 0 ? 21_990_000 : null,
      lowestEverPrice: offerCount > 0 ? 20_990_000 : null,
      highestEverPrice: offerCount > 0 ? 24_990_000 : null,
      medianPrice: offerCount > 0 ? 22_090_000 : null,
      points: [],
      byOffer: {},
    } as unknown as ItemSizePanelData['priceHistory'],
    radarSignal: null as unknown as ItemSizePanelData['radarSignal'],
    stats: {
      minPrice: offerCount > 0 ? 21_990_000 : 0,
      maxPrice: offerCount > 0 ? 22_190_000 : 0,
      sellerCount: offerCount,
    },
    saleState: offerCount > 0 ? 'on_sale' : 'not_listed',
    saleStateKey: null,
  };
}

function renderWithIntl(locale: Locale, element: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        IntlProvider,
        {
          locale,
          messages: clientMessages(locale),
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        element
      )
    )
  );
}

async function main() {
  console.warn(
    'Running variant pickers, lazy size panel & error boundary Tailwind CSS v4 suite (DOS/Rate#2331)...'
  );

  // 1. Source directories are scanned in tailwind.css, free of dashes/hex/legacy Bootstrap.
  const tailwindSrc = readFileSync(
    join(webSrcDir, 'app/style/tailwind.css'),
    'utf8'
  );
  for (const sourceTag of [
    '@source "../../components";',
    '@source "../../app";',
    '@source not "../../**/__tests__";',
    '@source not "../../app/style";',
  ]) {
    assert.ok(
      tailwindSrc.includes(sourceTag),
      `tailwind.css must include ${sourceTag}`
    );
  }
  for (const relPath of TARGET_FILES) {
    const src = readFileSync(join(webSrcDir, relPath), 'utf8');
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${relPath} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );

    const codeOnly = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(
      codeOnly,
      /#[0-9a-f]{3,8}/i,
      `${relPath} must use semantic CSS tokens instead of hardcoded hex colors`
    );
    assert.equal(
      /\bbg-card\b|\bborder-input\b/.test(codeOnly),
      false,
      `${relPath} must not use bg-card or unguarded border-input`
    );

    assertNoLegacyBootstrap(
      extractSourceClassStrings(src),
      `${relPath} source`
    );
  }

  const testSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.equal(
    /[\u2013\u2014]|&[mn]dash;/i.test(testSrc),
    false,
    'variant-pickers-error-tailwind.test.ts must contain zero em-dashes or en-dashes'
  );

  // Preserve ItemLazySizePanel alert & retry semantics in source.
  const lazySrc = readFileSync(
    join(webSrcDir, 'components/product/item/ItemLazySizePanel.tsx'),
    'utf8'
  );
  assert.ok(
    lazySrc.includes("role={failed ? 'alert' : undefined}") &&
      lazySrc.includes('aria-busy={!failed}') &&
      lazySrc.includes("t('sizePanelLoadFailed')") &&
      lazySrc.includes("t('sizePanelLoading')") &&
      lazySrc.includes("t('sizePanelRetry')"),
    'ItemLazySizePanel must preserve role="alert", aria-busy, and retry button'
  );

  // 2. Render components across locales with mocked CSS/env/dev-mode helpers as needed.
  const nodeModule = await import('node:module');
  const extMap = (
    nodeModule.default as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = {};
    };
  }

  let devMode = false;
  let forcedVariant: string | null = null;
  const origLoad = (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load;

  (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
    if (req === '@/lib/general-helpers') {
      return {
        isDevelopment: () => devMode,
        isProduction: () => !devMode,
      };
    }
    if (req === './selected-variant') {
      return {
        selectVariant: () => {},
        useSelectedVariant: (_keys: readonly string[], defaultKey: string) =>
          forcedVariant ?? defaultKey,
      };
    }
    if (req === '@/components/leaderboard/ProductOffersExplorer') {
      return {
        __esModule: true,
        default: ({
          productSlug,
          storeBrandByPlatform,
        }: {
          productSlug: string;
          storeBrandByPlatform?: Record<
            string,
            { key: string; monogram: string; badgeClass: string }
          >;
        }) =>
          React.createElement('div', {
            'data-testid': 'mock-offers-explorer',
            'data-slug': productSlug,
            'data-store-brands': JSON.stringify(storeBrandByPlatform ?? null),
          }),
      };
    }
    if (req === '@/components/price-history/PriceHistorySection') {
      return {
        __esModule: true,
        default: () =>
          React.createElement('div', { 'data-testid': 'mock-price-history' }),
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const { default: ProductVariantLinks } =
      await import('../ProductVariantLinks');
    const { default: ItemVariantPicker } =
      await import('../item/ItemVariantPicker');
    const { default: ItemLazySizePanel, ItemSizeOffers } =
      await import('../item/ItemLazySizePanel');
    const { default: LocaleError } =
      await import('../../../app/[locale]/error');

    // ProductVariantLinks
    const linksHtml = renderWithIntl(
      'vi',
      React.createElement(ProductVariantLinks, {
        links: [
          {
            slug: 'iphone-16-128gb',
            label: '128GB',
            minPrice: 18_990_000,
            current: false,
          },
          {
            slug: 'iphone-16-256gb',
            label: '256GB',
            minPrice: 21_990_000,
            current: true,
          },
          {
            slug: 'iphone-16-other',
            label: null,
            minPrice: 24_990_000,
            current: false,
          },
        ],
        basePath: '/smartphones',
        label: 'Phien ban',
        unknownSizeLabel: 'Chuan',
        priceLabel: (p: number) => `${p.toLocaleString('vi-VN')} d`,
      })
    );
    assert.ok(linksHtml.includes('data-testid="pdv-variant-links"'));
    assert.ok(linksHtml.includes('aria-current="page"'));
    assert.ok(linksHtml.includes('data-variant-slug="256gb"') === false);
    assert.ok(linksHtml.includes('data-variant-slug="iphone-16-256gb"'));
    assert.ok(linksHtml.includes('href="/smartphones/iphone-16-128gb"'));
    assert.ok(linksHtml.includes('href="/smartphones/iphone-16-other"'));
    assert.ok(linksHtml.includes('data-slot="button"'));
    assert.ok(linksHtml.includes('bg-fg-primary'));
    assert.ok(linksHtml.includes('text-canvas'));
    assert.ok(linksHtml.includes('Chuan'));
    assertNoLegacyBootstrap(
      extractHtmlClasses(linksHtml),
      'ProductVariantLinks HTML'
    );

    // ItemVariantPicker
    const pickerHtml = renderWithIntl(
      'vi',
      React.createElement(ItemVariantPicker, {
        options: [
          { key: '128gb', label: '128GB', priceLabel: '18.990.000 d' },
          { key: '256gb', label: '256GB', priceLabel: '21.990.000 d' },
        ],
        defaultKey: '128gb',
        label: 'Dung luong',
      })
    );
    assert.ok(pickerHtml.includes('data-testid="pdv-variant-picker"'));
    assert.ok(pickerHtml.includes('role="group"'));
    assert.ok(pickerHtml.includes('data-variant="128gb"'));
    assert.ok(pickerHtml.includes('data-variant="256gb"'));
    assert.ok(pickerHtml.includes('aria-pressed="true"'));
    assert.ok(pickerHtml.includes('aria-pressed="false"'));
    assert.ok(pickerHtml.includes('data-slot="button"'));
    assert.ok(pickerHtml.includes('aria-live="polite"'));
    assert.ok(pickerHtml.includes('class="sr-only"'));
    assert.ok(pickerHtml.includes('128GB: 18.990.000 d'));
    assertNoLegacyBootstrap(
      extractHtmlClasses(pickerHtml),
      'ItemVariantPicker HTML'
    );

    // ItemSizeOffers + ItemLazySizePanel across locales
    for (const locale of LOCALES) {
      const pdMsgs = fullMessages(locale).productDetail;
      const errMsgs = fullMessages(locale).errors.global;

      const offersEmptyHtml = renderWithIntl(
        locale,
        React.createElement(ItemSizeOffers, { data: makeSizePanelData(0) })
      );
      assert.ok(offersEmptyHtml.includes(pdMsgs.offersEyebrow));
      assert.ok(offersEmptyHtml.includes(pdMsgs.offersMedianBadge));
      assert.ok(offersEmptyHtml.includes(pdMsgs.noOffersYet));
      assert.ok(offersEmptyHtml.includes('data-slot="badge"'));
      assertNoLegacyBootstrap(
        extractHtmlClasses(offersEmptyHtml),
        `${locale} ItemSizeOffers empty HTML`
      );

      const offersPopulatedHtml = renderWithIntl(
        locale,
        React.createElement(ItemSizeOffers, { data: makeSizePanelData(2) })
      );
      assert.ok(
        offersPopulatedHtml.includes('data-testid="mock-offers-explorer"')
      );
      assert.ok(
        offersPopulatedHtml.includes(
          '&quot;shopee&quot;:{&quot;key&quot;:&quot;shopee&quot;,&quot;monogram&quot;:&quot;S&quot;,&quot;badgeClass&quot;:&quot;bg-orange-700 text-zinc-50&quot;}'
        ),
        `${locale} ItemSizeOffers must forward storeBrandByPlatform for lazy-switched sizes (#7092)`
      );
      assertNoLegacyBootstrap(
        extractHtmlClasses(offersPopulatedHtml),
        `${locale} ItemSizeOffers populated HTML`
      );

      forcedVariant = null;
      const defaultLazyHtml = renderWithIntl(
        locale,
        React.createElement(ItemLazySizePanel, {
          kind: 'strip',
          defaultKey: '128gb',
          defaultNode: React.createElement('div', {
            'data-testid': 'default-node',
          }),
          slugs: { '128gb': 'iphone-16-128gb', '256gb': 'iphone-16-256gb' },
          context: {
            categoryPath: '/smartphones',
            userScore5: 4.8,
            expertScore10: 8.6,
            authenticReviews: 12,
            keySpecLine: '6.1 OLED',
          },
        })
      );
      assert.ok(defaultLazyHtml.includes('data-testid="default-node"'));

      forcedVariant = '256gb';
      const loadingStripHtml = renderWithIntl(
        locale,
        React.createElement(ItemLazySizePanel, {
          kind: 'strip',
          defaultKey: '128gb',
          defaultNode: React.createElement('div'),
          slugs: { '128gb': 'iphone-16-128gb', '256gb': 'iphone-16-256gb' },
          context: {
            categoryPath: '/smartphones',
            userScore5: 4.8,
            expertScore10: 8.6,
            authenticReviews: 12,
            keySpecLine: '6.1 OLED',
          },
        })
      );
      assert.ok(loadingStripHtml.includes('aria-busy="true"'));
      assert.ok(loadingStripHtml.includes(pdMsgs.sizePanelLoading));
      assert.ok(loadingStripHtml.includes('mb-[8px]'));
      assertNoLegacyBootstrap(
        extractHtmlClasses(loadingStripHtml),
        `${locale} ItemLazySizePanel loading strip HTML`
      );

      const loadingOffersHtml = renderWithIntl(
        locale,
        React.createElement(ItemLazySizePanel, {
          kind: 'offers',
          defaultKey: '128gb',
          defaultNode: React.createElement('div'),
          slugs: { '128gb': 'iphone-16-128gb', '256gb': 'iphone-16-256gb' },
          context: {
            categoryPath: '/smartphones',
            userScore5: 4.8,
            expertScore10: 8.6,
            authenticReviews: 12,
            keySpecLine: '6.1 OLED',
          },
        })
      );
      assert.ok(loadingOffersHtml.includes('py-[24px]'));
      assertNoLegacyBootstrap(
        extractHtmlClasses(loadingOffersHtml),
        `${locale} ItemLazySizePanel loading offers HTML`
      );

      // Error boundary (production + dev mode)
      devMode = false;
      const errObj = new Error('Sample failure detail');
      errObj.stack = 'Error: Sample failure detail\n    at test (file.ts:1:1)';
      const errProdHtml = renderWithIntl(
        locale,
        React.createElement(LocaleError, {
          error: errObj,
          reset: () => {},
        })
      );
      assert.ok(errProdHtml.includes('id="main-content"'));
      assert.ok(errProdHtml.includes('tabindex="-1"'));
      assert.ok(errProdHtml.includes('Rate'));
      assert.ok(errProdHtml.includes('data-slot="badge"'));
      assert.ok(errProdHtml.includes('data-slot="card"'));
      assert.ok(errProdHtml.includes('data-slot="button"'));
      assert.ok(errProdHtml.includes('href="/"'));
      assert.ok(errProdHtml.includes(errMsgs.somethingWentWrong));
      assert.ok(errProdHtml.includes(errMsgs.invalidContent));
      assert.ok(errProdHtml.includes(errMsgs.tryAgain));
      assert.ok(errProdHtml.includes(errMsgs.goHome));
      assert.equal(errProdHtml.includes('Sample failure detail'), false);
      assertNoLegacyBootstrap(
        extractHtmlClasses(errProdHtml),
        `${locale} error.tsx prod HTML`
      );

      devMode = true;
      const errDevHtml = renderWithIntl(
        locale,
        React.createElement(LocaleError, {
          error: errObj,
          reset: () => {},
        })
      );
      assert.ok(errDevHtml.includes('Sample failure detail'));
      assert.ok(errDevHtml.includes('at test (file.ts:1:1)'));
      assertNoLegacyBootstrap(
        extractHtmlClasses(errDevHtml),
        `${locale} error.tsx dev HTML`
      );
    }
  } finally {
    (
      Module as unknown as {
        _load: (req: string, parent: unknown, isMain: boolean) => unknown;
      }
    )._load = origLoad;
  }

  console.warn(
    '  ✅ variant pickers, lazy size panel & error boundary Tailwind CSS v4 suite passed'
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
