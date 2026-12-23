import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join, relative } from 'node:path';
import { describe, test } from 'node:test';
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
import { pickClientMessages } from '@/lib/client-messages';
import { EMPTY_RADAR_SIGNAL } from '@/lib/deal-radar';
import {
  parseEcommerceUrlOrQuery,
  type MerchantOffer,
  type UrlInspectionResult,
} from '@/lib/rate-domain';
import {
  INSPECT_ICON_NAMES,
  InspectIcon,
  type InspectIconName,
} from '../InspectIcon';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');

const LOCALES = ['vi', 'en'] as const;
const MESSAGES_BY_LOCALE = {
  vi: viMessages,
  en: enMessages,
} as const;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-inspect-payload',
};

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(fullPath));
    } else if (
      entry.isFile() &&
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))
    ) {
      results.push(fullPath);
    }
  }
  return results;
}

function stubCssExtension(): () => void {
  const extMap = (
    Module as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  const hadCss = Boolean(extMap?.['.css']);
  if (extMap && !hadCss) {
    extMap['.css'] = (mod) => {
      mod.exports = {};
    };
  }
  return () => {
    if (extMap && !hadCss) {
      delete extMap['.css'];
    }
  };
}

function buildSampleInspection(): UrlInspectionResult {
  const offer: MerchantOffer = {
    id: 'offer-3888-1',
    platform: 'shopee',
    title: 'iPhone 16 Pro Max 256GB VN/A',
    price_current: 29_990_000,
    price_original: 34_990_000,
    stock: 12,
    rating_star: 4.8,
    rating_count: 64,
    url: 'https://shopee.vn/item-i.3888.1',
    availability: 'in_stock',
    merchant: {
      id: 'merchant-3888',
      name: 'Apple Flagship Store',
      platform: 'shopee',
      is_official: true,
      rating_star: 4.9,
      follower_count: 150_000,
      location: 'VN',
      risk_score: 8,
      dosafe_risk_score: 8,
      review_risk_score: 10,
      review_risk_breakdown: {
        total_reviews: 100,
        authentic_reviews: 88,
        suspicious_reviews: 8,
        fake_reviews: 4,
      },
    },
  } as unknown as MerchantOffer;

  return {
    query: 'https://shopee.vn/item-i.3888.1',
    matchedType: 'product_listing',
    parsedUrl: parseEcommerceUrlOrQuery('https://shopee.vn/item-i.3888.1'),
    masterProduct: {
      id: 'prod-3888',
      slug: 'iphone-16-pro-max-256gb',
      name: 'iPhone 16 Pro Max 256GB',
      brand: 'Apple',
      model: 'iPhone 16 Pro Max',
      model_key: 'apple-iphone-16-pro-max-256gb',
      entity_type: 'product',
      category: { slug: 'smartphones', name: 'Smartphones' },
      min_price: 29_990_000,
      max_price: 33_990_000,
      merchant_count: 3,
      total_reviews: 120,
      authentic_review_count: 105,
      rating_score: 4.8,
      average_rating: 4.8,
      user_rating_weighted: 4.8,
      expert_rating: 9.2,
      expert_criteria_scores: { overall: 9.2 },
      has_5g: true,
      images: [],
      colors: [],
      specifications: {},
      key_specs: {
        chip: 'Apple A18 Pro',
        ram_gb: 8,
        storage_gb: 256,
        battery_mah: 4685,
      },
      status: 'published',
      metadata: { category_slug: 'smartphones' },
    },
    matchedOffer: offer,
    merchantProfile: {
      id: 'merchant-3888',
      name: 'Apple Flagship Store',
      platform: 'shopee',
      platform_shop_id: '388801',
      is_official: true,
      trust_score: 94,
      dosafe_risk_score: 8,
      dosafe_risk_known: true,
      review_risk_score: 10,
      review_risk_breakdown: {
        total_reviews: 100,
        authentic_reviews: 88,
        suspicious_reviews: 8,
        fake_reviews: 4,
      },
    },
    allOffers: [offer],
    discountAnalysis: {
      product_id: 'offer-3888-1',
      merchant_name: 'Apple Flagship Store',
      platform: 'shopee',
      price_current: 29_990_000,
      price_original: 34_990_000,
      claimed_discount_pct: 14,
      real_discount_vs_median_pct: 10,
      historical_min_price: 29_500_000,
      historical_max_price: 34_990_000,
      historical_median_price: 33_200_000,
      observation_count: 12,
      verdict: 'genuine_deal',
      badge_label: 'Genuine discount',
      explanation: 'Below 30-day median',
    },
    radarSignal: EMPTY_RADAR_SIGNAL,
    reviewSummary: {
      total_analyzed: 100,
      authentic_pct: 88,
      suspicious_pct: 8,
      fake_pct: 4,
      ai_summary: 'Verified buyer feedback matches real delivery photos.',
    },
    priceHistory: null,
    suggestions: [],
    canonicalHrefs: {
      'prod-3888': '/smartphones/iphone-16-pro-max-256gb',
    },
  } as unknown as UrlInspectionResult;
}

describe('/inspect payload & inline SVG guards (DOS/Rate#3888)', () => {
  const inspectFiles = [
    ...collectSourceFiles(join(webSrcDir, 'components', 'inspect')),
    ...collectSourceFiles(join(webSrcDir, 'app', '[locale]', 'inspect')),
  ];

  test('zero react-icons imports across components/inspect/ and app/[locale]/inspect/', () => {
    assert.ok(
      inspectFiles.length >= 3,
      'Expected DeepInspectWorkspace.tsx, InspectIcon.tsx, and inspect/page.tsx'
    );
    const anyReactIconsRe =
      /\bfrom\s+['"]react-icons(?:\/[^'"]+)?['"]|\bimport\s*\(\s*['"]react-icons(?:\/[^'"]+)?['"]\s*\)/;
    for (const filePath of inspectFiles) {
      const src = readFileSync(filePath, 'utf8');
      const rel = relative(webSrcDir, filePath);
      assert.doesNotMatch(
        src,
        anyReactIconsRe,
        `${rel} must not import any react-icons pack (DOS/Rate#3888)`
      );
    }
  });

  test('zero eager <Link> or @/lib/navigation imports and zero em/en dashes across /inspect files', () => {
    for (const filePath of inspectFiles) {
      const src = readFileSync(filePath, 'utf8');
      const rel = relative(webSrcDir, filePath);
      assert.doesNotMatch(
        src,
        /\bfrom\s+['"]@\/lib\/navigation['"]/,
        `${rel} must not import eager Link from @/lib/navigation`
      );
      assert.doesNotMatch(
        src,
        /<Link[\s>]/,
        `${rel} must use <IntentLink> instead of eager <Link>`
      );
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${rel} must not contain em-dashes, en-dashes, or HTML dash entities`
      );
    }
  });

  test('DeepInspectWorkspace renders active sprite icons via InspectIcon and InspectIcon uses Object.hasOwn', () => {
    const workspaceSrc = readFileSync(
      join(webSrcDir, 'components', 'inspect', 'DeepInspectWorkspace.tsx'),
      'utf8'
    );
    const iconSrc = readFileSync(
      join(webSrcDir, 'components', 'inspect', 'InspectIcon.tsx'),
      'utf8'
    );

    assert.match(
      workspaceSrc,
      /import\s+\{[^}]*\bInspectIcon\b[^}]*\}\s+from\s+['"]@\/components\/inspect\/InspectIcon['"]/,
      'DeepInspectWorkspace.tsx must import InspectIcon'
    );
    assert.equal(
      INSPECT_ICON_NAMES.length,
      13,
      'Expected all 13 replaced react-icons/bs glyphs in INSPECT_ICON_NAMES'
    );
    // DOS/Rate#4673 replaced the 4 boxed review-taxonomy inline icons with a
    // clean segmented bar + dot legend; all 9 sprite icons remain rendered.
    const activeWorkspaceIcons: readonly InspectIconName[] = [
      'arrowRight',
      'checkCircleFill',
      'cpu',
      'exclamationTriangleFill',
      'graphDownArrow',
      'link45Deg',
      'search',
      'shieldCheck',
      'shieldExclamation',
    ];
    for (const iconName of activeWorkspaceIcons) {
      assert.match(
        workspaceSrc,
        new RegExp(`<InspectIcon[^>]*\\bname="${iconName}"`),
        `DeepInspectWorkspace.tsx must render <InspectIcon name="${iconName}" />`
      );
    }
    assert.match(
      iconSrc,
      /Object\.hasOwn\(/,
      'InspectIcon.tsx must guard icon map lookups with Object.hasOwn()'
    );
  });

  test('InspectIcon renders accessible 16x16 SVGs for all 13 glyphs and rejects prototype keys', () => {
    const sharedSpriteSet = new Set<InspectIconName>([
      'arrowRight',
      'shieldCheck',
    ]);
    const inlineSet = new Set<InspectIconName>([
      'barChart',
      'checkCircle',
      'coin',
      'robot',
    ]);

    const sharedSpriteSvg = readFileSync(
      join(webSrcDir, '..', 'public', 'img', 'icons.svg'),
      'utf8'
    );
    const homeSpriteSvg = readFileSync(
      join(webSrcDir, '..', 'public', 'img', 'home-icons.svg'),
      'utf8'
    );

    for (const name of INSPECT_ICON_NAMES) {
      const html = renderToStaticMarkup(
        React.createElement(InspectIcon, { name })
      );
      assert.match(
        html,
        /<svg\b[^>]*viewBox="0 0 16 16"[^>]*aria-hidden="true"/,
        `InspectIcon(${name}) must default to 16x16 svg with aria-hidden="true"`
      );

      if (sharedSpriteSet.has(name)) {
        assert.match(
          html,
          new RegExp(`/img/icons\\.svg\\?v=\\d+#rate-icon-${name}`),
          `InspectIcon(${name}) must reuse shared /img/icons.svg sprite`
        );
        assert.match(
          sharedSpriteSvg,
          new RegExp(`id="rate-icon-${name}"`),
          `public/img/icons.svg must define symbol rate-icon-${name}`
        );
      } else if (inlineSet.has(name)) {
        assert.match(
          html,
          /<path\s+d="/,
          `InspectIcon(${name}) must render inline <path> geometry`
        );
        assert.doesNotMatch(
          html,
          /<use\b/,
          `InspectIcon(${name}) inline glyph must not reference external <use>`
        );
      } else {
        assert.match(
          html,
          new RegExp(`/img/home-icons\\.svg\\?v=\\d+#home-icon-${name}`),
          `InspectIcon(${name}) must reuse cached /img/home-icons.svg sprite`
        );
        assert.match(
          homeSpriteSvg,
          new RegExp(`id="home-icon-${name}"`),
          `public/img/home-icons.svg must define symbol home-icon-${name}`
        );
      }
    }

    for (const sampleName of ['barChart', 'arrowRight', 'search'] as const) {
      const labeledHtml = renderToStaticMarkup(
        React.createElement(InspectIcon, {
          name: sampleName,
          size: 20,
          'aria-label': `Label ${sampleName}`,
        })
      );
      assert.match(labeledHtml, /width="20"/);
      assert.match(labeledHtml, /height="20"/);
      assert.match(labeledHtml, new RegExp(`aria-label="Label ${sampleName}"`));
      assert.doesNotMatch(labeledHtml, /aria-hidden="true"/);

      const roleImgHtml = renderToStaticMarkup(
        React.createElement(InspectIcon, {
          name: sampleName,
          role: 'img',
        })
      );
      assert.match(roleImgHtml, /role="img"/);
      assert.doesNotMatch(roleImgHtml, /aria-hidden="true"/);

      const explicitVisibleHtml = renderToStaticMarkup(
        React.createElement(InspectIcon, {
          name: sampleName,
          'aria-hidden': false,
        })
      );
      assert.match(explicitVisibleHtml, /aria-hidden="false"/);
    }

    for (const badKey of ['toString', 'constructor', '__proto__']) {
      const html = renderToStaticMarkup(
        React.createElement(InspectIcon, {
          name: badKey as InspectIconName,
        })
      );
      assert.equal(
        html,
        '',
        `InspectIcon(${badKey}) must return null for non-own prototype keys`
      );
    }
  });

  test('DeepInspectWorkspace SSR preserves icons, 5-star ratings, and User-before-Expert order across vi/en/cs', async () => {
    const restoreCss = stubCssExtension();
    try {
      const { default: DeepInspectWorkspace } =
        await import('../DeepInspectWorkspace');
      const inspection = buildSampleInspection();

      for (const locale of LOCALES) {
        const html = renderToStaticMarkup(
          React.createElement(
            AppRouterContext.Provider,
            { value: mockRouter },
            React.createElement(
              IntlProvider,
              {
                locale,
                messages: pickClientMessages(
                  MESSAGES_BY_LOCALE[locale],
                  'inspect'
                ),
                timeZone: 'Asia/Ho_Chi_Minh',
              },
              React.createElement(DeepInspectWorkspace, {
                initialQuery: 'https://shopee.vn/item-i.3888.1',
                initialInspection: inspection,
                locale,
              })
            )
          )
        );

        assert.match(
          html,
          /\/img\/icons\.svg\?v=\d+#rate-icon-arrowRight/,
          `${locale}: SSR must render shared arrowRight sprite`
        );
        assert.match(
          html,
          /\/img\/icons\.svg\?v=\d+#rate-icon-shieldCheck/,
          `${locale}: SSR must render shared shieldCheck sprite`
        );
        assert.match(
          html,
          /\/img\/home-icons\.svg\?v=\d+#home-icon-link45Deg/,
          `${locale}: SSR must render cached link45Deg sprite`
        );
        assert.match(
          html,
          /\/img\/home-icons\.svg\?v=\d+#home-icon-search/,
          `${locale}: SSR must render cached search sprite`
        );
        assert.match(
          html,
          /\/img\/home-icons\.svg\?v=\d+#home-icon-graphDownArrow/,
          `${locale}: SSR must render cached graphDownArrow sprite`
        );
        assert.match(
          html,
          /\/img\/home-icons\.svg\?v=\d+#home-icon-cpu/,
          `${locale}: SSR must render cached cpu sprite`
        );
        assert.match(
          html,
          /\/img\/home-icons\.svg\?v=\d+#home-icon-checkCircleFill/,
          `${locale}: SSR must render cached checkCircleFill sprite`
        );
        assert.match(
          html,
          /\/img\/home-icons\.svg\?v=\d+#home-icon-shieldExclamation/,
          `${locale}: SSR must render cached shieldExclamation sprite`
        );
        assert.ok(
          html.includes('data-testid="inspect-review-taxonomy-card"') &&
            html.includes('role="img"'),
          `${locale}: SSR must render review quality segmented bar inside inspect-review-taxonomy-card`
        );
        assert.doesNotMatch(
          html,
          /\/10\b|thang 10/i,
          `${locale}: SSR must follow 5-star rating rule (zero /10 or thang 10)`
        );

        const userToken = locale === 'en' ? '4.8' : '4,8';
        const expertToken = locale === 'en' ? '4.6' : '4,6';
        const userIdx = html.indexOf(userToken);
        const expertIdx = html.indexOf(expertToken);
        assert.ok(
          userIdx > 0 && expertIdx > 0 && userIdx < expertIdx,
          `${locale}: SSR must render User rating (${userToken}) before Expert rating (${expertToken})`
        );
      }
    } finally {
      restoreCss();
    }
  });
});
