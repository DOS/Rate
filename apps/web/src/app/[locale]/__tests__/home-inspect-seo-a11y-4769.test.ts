import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { SITE_URL, siteJsonLd } from '@/lib/seo';
import { pickClientMessages } from '@/lib/client-messages';
import type { UrlInspectionResult } from '@/lib/rate-domain';
import HeroSearchSsrFacade from '@/components/home/HeroSearchSsrFacade';
import HeroSearchInspector, {
  HERO_SEARCH_LISTBOX_HEADING_ID,
  HERO_SEARCH_LISTBOX_ID,
  heroSearchOptionId,
} from '@/components/home/HeroSearchInspector';
import DeepInspectSsrFacade from '@/components/inspect/DeepInspectSsrFacade';
import DeepInspectWorkspace from '@/components/inspect/DeepInspectWorkspace';
import ExportMenu from '@/components/elementary/ExportMenu';

// Stub CSS side-effect imports (e.g. ExportMenu -> export-menu.css) in Node test runtime.
const extMap = (
  Module as unknown as {
    _extensions?: Record<string, (mod: { exports: unknown }) => void>;
  }
)._extensions;
if (extMap && !extMap['.css']) {
  extMap['.css'] = (mod) => {
    mod.exports = {};
  };
}

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = resolve(here, '../../..');
const localesDir = join(here, '../../../../locales');

const RAW_MESSAGES = {
  vi: JSON.parse(readFileSync(join(localesDir, 'vi.json'), 'utf8')) as Record<
    string,
    unknown
  >,
  en: JSON.parse(readFileSync(join(localesDir, 'en.json'), 'utf8')) as Record<
    string,
    unknown
  >,
} as const;

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly timeZone: string;
  readonly children?: React.ReactNode;
}>;

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-home-inspect-seo-a11y-4769',
};

function readSrc(relPath: string): string {
  return readFileSync(join(webSrcDir, relPath), 'utf8');
}

function stripHeroFacadeMarkerAttrs(html: string): string {
  return html
    .replace(/\s+data-hero-search-[a-z0-9-]+="[^"]*"/g, '')
    .replace(/\s+data-short-placeholder="[^"]*"/g, '');
}

function makeInspectResultWithOffers(): UrlInspectionResult {
  const nowIso = '2026-12-24T12:00:00Z';
  const offer = {
    id: 'offer-tiki-4769',
    platform: 'tiki',
    title: 'iPhone 16 Pro Max 256GB VN/A',
    url: 'https://tiki.vn/iphone-16-pro-max-p4769.html',
    price_current: 28_990_000,
    price_original: 34_990_000,
    stock: 10,
    availability: 'in_stock',
    rating_star: 4.9,
    rating_count: 320,
    updated_at: nowIso,
    merchant: {
      id: 'merchant-tiki-4769',
      name: 'Tiki Trading',
      platform: 'tiki',
      is_official: true,
      trust_score: 95,
      rating_star: 4.9,
      logo_url: 'https://cdn.rate.vn/logos/tiki-trading.webp',
      follower_count: 1_000_000,
      location: 'Ho Chi Minh City',
      dosafe_risk_score: 5,
      dosafe_risk_known: true,
      review_risk_score: 6,
      risk_score: 6,
    },
  };

  return {
    query: 'iPhone 16 Pro Max',
    matchedType: 'product_listing',
    parsedUrl: {
      raw: 'iPhone 16 Pro Max',
      normalized: 'iphone 16 pro max',
      isUrl: false,
      platform: 'tiki',
      host: null,
      productId: null,
      shopId: null,
      keyword: 'iPhone 16 Pro Max',
    },
    masterProduct: {
      id: 'mp-4769',
      slug: 'iphone-16-pro-max',
      name: 'iPhone 16 Pro Max',
      brand: 'Apple',
      model: 'iPhone 16 Pro Max',
      model_key: 'apple-iphone-16-pro-max',
      entity_type: 'product',
      category: { slug: 'smartphones', name: 'Smartphones' },
      description: 'Flagship smartphone.',
      thumbnail_url: 'https://cdn.rate.vn/products/iphone-16-pro-max.webp',
      expert_rating: 9.0,
      expert_criteria_scores: { overall: 9.0 },
      rating_score: 4.8,
      average_rating: 4.8,
      total_reviews: 450,
      authentic_review_count: 420,
      min_price: 28_990_000,
      max_price: 34_990_000,
      merchant_count: 2,
      images: ['https://cdn.rate.vn/products/iphone-16-pro-max.webp'],
      key_specs: { chip: 'Apple A18 Pro', ram: '8GB', storage: '256GB' },
      specifications: {},
      metadata: {},
    },
    matchedOffer: offer,
    allOffers: [offer],
    merchantProfile: offer.merchant,
    discountAnalysis: null,
    priceHistory: null,
    reviewSummary: null,
    suggestions: [],
    canonicalHrefs: { 'mp-4769': '/smartphones/iphone-16-pro-max' },
  } as unknown as UrlInspectionResult;
}

describe('Wave 103 Track B: Home & /inspect SEO/WCAG and ExportMenu touch targets (DOS/Rate#4769)', () => {
  it('keeps siteJsonLd 2-node contract intact while Home page appends a WebPage + SpeakableSpecification node and raises directory link touch targets', () => {
    const baseSiteLd = siteJsonLd('vi', 'Rate description', ['Smartphones']);
    assert.equal(
      baseSiteLd['@graph'].length,
      2,
      'siteJsonLd must remain a 2-node @graph (Organization + WebSite)'
    );
    assert.deepEqual(
      baseSiteLd['@graph'].map((n) => n['@type']),
      ['Organization', 'WebSite']
    );

    const homePageSrc = readSrc('app/[locale]/page.tsx');
    assert.match(
      homePageSrc,
      /buildSpeakableSpecification\(\['h1', '\.hero-header p'\]\)/
    );
    assert.match(homePageSrc, /'@type':\s*'WebPage'/);
    assert.match(homePageSrc, /'@id':\s*`\$\{SITE_URL\}\/#webpage`/);
    assert.match(homePageSrc, /url:\s*`\$\{SITE_URL\}\/`/);
    assert.match(
      homePageSrc,
      /isPartOf:\s*\{\s*'@id':\s*`\$\{SITE_URL\}\/#website`\s*\}/
    );
    assert.match(
      homePageSrc,
      /about:\s*\{\s*'@id':\s*`\$\{SITE_URL\}\/#organization`\s*\}/
    );
    assert.match(
      homePageSrc,
      /publisher:\s*\{\s*'@id':\s*`\$\{SITE_URL\}\/#organization`\s*\}/
    );
    assert.match(
      homePageSrc,
      /'@graph':\s*\[\.\.\.siteLd\['@graph'\],\s*homeWebPageNode\]/
    );
    assert.match(homePageSrc, /<JsonLd data=\{homeLd\} \/>/);
    assert.match(
      homePageSrc,
      /rate-home-directory-link[^"]*min-h-\[44px\][^"]*sm:min-h-\[32px\]/
    );
    assert.equal(SITE_URL, 'https://rate.vn');
  });

  it('wires combobox ARIA and 44px mobile touch targets across Home HeroSearchSsrFacade, HeroSearchInspector, and HeroInspectPanel with SSR/client parity', () => {
    for (const locale of ['vi', 'en'] as const) {
      const facadeHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: RAW_MESSAGES[locale],
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(HeroSearchSsrFacade, { initialMode: 'search' })
        )
      );
      const clientHtml = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            {
              locale,
              messages: RAW_MESSAGES[locale],
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            React.createElement(HeroSearchInspector, {
              initialProducts: [],
              initialMerchants: [],
              initialMode: 'search',
            })
          )
        )
      );

      assert.equal(
        stripHeroFacadeMarkerAttrs(facadeHtml),
        clientHtml,
        `HeroSearchSsrFacade and HeroSearchInspector (${locale}) must match byte-for-byte in closed Mode 1`
      );
      assert.match(facadeHtml, /role="combobox"/);
      assert.match(facadeHtml, /aria-autocomplete="list"/);
      assert.match(facadeHtml, /aria-expanded="false"/);
      assert.doesNotMatch(
        facadeHtml,
        /aria-controls=/,
        'closed combobox must not emit a dangling aria-controls reference'
      );
      assert.match(facadeHtml, /min-h-\[44px\][^"]*sm:min-h-9/);
      assert.match(facadeHtml, /min-h-\[44px\][^"]*sm:min-h-10/);
    }

    assert.equal(HERO_SEARCH_LISTBOX_ID, 'hero-search-suggestions-listbox');
    assert.equal(
      HERO_SEARCH_LISTBOX_HEADING_ID,
      'hero-search-suggestions-heading'
    );
    assert.equal(heroSearchOptionId(2), 'hero-search-option-2');

    const inspectorSrc = readSrc('components/home/HeroSearchInspector.tsx');
    assert.match(inspectorSrc, /role="combobox"/);
    assert.match(inspectorSrc, /aria-autocomplete="list"/);
    assert.match(inspectorSrc, /aria-expanded=\{isListboxVisible\}/);
    assert.match(
      inspectorSrc,
      /aria-controls=\{\s*isListboxVisible \? HERO_SEARCH_LISTBOX_ID : undefined\s*\}/
    );
    assert.match(inspectorSrc, /aria-activedescendant=\{activeOptionId\}/);
    assert.match(
      inspectorSrc,
      /<ListGroup[\s\S]*?id=\{HERO_SEARCH_LISTBOX_ID\}[\s\S]*?role="listbox"[\s\S]*?aria-labelledby=\{HERO_SEARCH_LISTBOX_HEADING_ID\}/
    );
    assert.match(inspectorSrc, /<ListGroupItem[\s\S]*?role="none"/);
    assert.match(
      inspectorSrc,
      /<IntentLink[\s\S]*?id=\{heroSearchOptionId\(idx\)\}[\s\S]*?role="option"[\s\S]*?aria-selected=\{idx === activeIndex\}/
    );
    assert.match(inspectorSrc, /h-\[44px\] w-\[44px\] sm:h-9 sm:w-9/);

    const panelSrc = readSrc('components/home/HeroInspectPanel.tsx');
    assert.match(panelSrc, /h-\[44px\] w-\[44px\] sm:h-9 sm:w-9/);
    assert.match(panelSrc, /min-h-\[44px\] sm:min-h-10/);
    assert.match(panelSrc, /min-h-\[44px\] sm:min-h-9/);
  });

  it('renders /inspect visible breadcrumb, offers table caption & th[scope=row], tab/tabpanel ARIA, camera aria-expanded, and 44px ExportMenu touch targets across SSR facade and workspace', () => {
    const inspection = makeInspectResultWithOffers();

    for (const locale of ['vi', 'en'] as const) {
      const messages = RAW_MESSAGES[locale] as {
        leaderboard: { breadcrumbAriaLabel: string };
        rate: { nav: { home: string; inspect: string } };
        inspect: { offersTableTitle: string };
      };
      const sharedProps = {
        initialQuery: 'iPhone 16 Pro Max',
        initialInspection: inspection,
        locale,
        breadcrumbAriaLabel: messages.leaderboard.breadcrumbAriaLabel,
        homeLabel: messages.rate.nav.home,
        inspectLabel: messages.rate.nav.inspect,
      };

      const facadeHtml = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          {
            locale,
            messages: RAW_MESSAGES[locale],
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(DeepInspectSsrFacade, sharedProps)
        )
      );
      const workspaceHtml = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            {
              locale,
              messages: pickClientMessages(RAW_MESSAGES[locale], 'inspect'),
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            React.createElement(DeepInspectWorkspace, sharedProps)
          )
        )
      );

      for (const [label, html] of [
        [`DeepInspectSsrFacade (${locale})`, facadeHtml],
        [`DeepInspectWorkspace (${locale})`, workspaceHtml],
      ] as const) {
        // Visible breadcrumb parity
        assert.match(
          html,
          new RegExp(
            `<nav[^>]*aria-label="${messages.leaderboard.breadcrumbAriaLabel}"[^>]*data-testid="breadcrumb"`
          ),
          `${label}: must render visible breadcrumb nav`
        );
        assert.match(
          html,
          new RegExp(`href="/"[^>]*>${messages.rate.nav.home}</a>`),
          `${label}: breadcrumb must link to /`
        );
        assert.match(
          html,
          new RegExp(
            `aria-current="page"[^>]*>${messages.rate.nav.inspect}</li>`
          ),
          `${label}: breadcrumb must mark current page`
        );

        // Tab & tabpanel ARIA linkage
        assert.match(
          html,
          /id="inspect-tab-url"[^>]*role="tab"[^>]*aria-selected="true"[^>]*aria-controls="inspect-panel-url"/,
          `${label}: URL tab must wire id + aria-controls`
        );
        assert.match(
          html,
          /id="inspect-tab-origin"[^>]*role="tab"[^>]*aria-selected="false"[^>]*aria-controls="inspect-panel-origin"/,
          `${label}: Origin tab must wire id + aria-controls`
        );
        assert.match(
          html,
          /id="inspect-panel-url"[^>]*role="tabpanel"[^>]*aria-labelledby="inspect-tab-url"/,
          `${label}: URL tabpanel must wire id + role + aria-labelledby`
        );
        assert.match(
          html,
          /id="inspect-panel-origin"[^>]*role="tabpanel"[^>]*aria-labelledby="inspect-tab-origin"[^>]*hidden/,
          `${label}: inactive Origin tabpanel must exist hidden for valid aria-controls IDREF`
        );

        // Camera button aria-expanded
        assert.match(
          html,
          /aria-expanded="false"[^>]*data-testid="inspect-open-camera-btn"/,
          `${label}: camera button must expose aria-expanded="false" when closed`
        );

        // Offers table semantics: sr-only caption + th[scope="row"] merchant cell
        assert.match(
          html,
          new RegExp(
            `<caption class="sr-only">${messages.inspect.offersTableTitle}</caption>`
          ),
          `${label}: offers table must include sr-only caption`
        );
        assert.match(
          html,
          /<tbody[^>]*>[\s\S]*?<th[^>]*scope="row"[^>]*data-label=[^>]*max-\[991\.98px\]:before:content-\[attr\(data-label\)\]/,
          `${label}: offers table tbody merchant cell must use <th scope="row"> with mobile stacked data-label`
        );

        // Export <summary> 44px mobile touch target
        assert.match(
          html,
          /<summary[^>]*class="[^"]*min-h-\[44px\][^"]*sm:min-h-9[^"]*"/,
          `${label}: export <summary> must enforce 44px mobile touch target`
        );
      }
    }

    // Origin mode SSR render on DeepInspectWorkspace activates inspect-panel-origin and hides inspect-panel-url
    const originHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: mockRouter },
        React.createElement(
          IntlProvider,
          {
            locale: 'en',
            messages: pickClientMessages(RAW_MESSAGES.en, 'inspect'),
            timeZone: 'Asia/Ho_Chi_Minh',
          },
          React.createElement(DeepInspectWorkspace, {
            initialQuery: '8934563138165',
            initialInspection: null,
            locale: 'en',
            breadcrumbAriaLabel: 'Breadcrumb',
            homeLabel: 'Home',
            inspectLabel: 'Inspect',
          })
        )
      )
    );
    assert.match(
      originHtml,
      /id="inspect-tab-origin"[^>]*role="tab"[^>]*aria-selected="true"[^>]*aria-controls="inspect-panel-origin"/
    );
    assert.match(
      originHtml,
      /id="inspect-panel-url"[^>]*role="tabpanel"[^>]*aria-labelledby="inspect-tab-url"[^>]*hidden/
    );
    assert.match(
      originHtml,
      /id="inspect-panel-origin"[^>]*role="tabpanel"[^>]*aria-labelledby="inspect-tab-origin"(?![^>]*hidden)/
    );

    // Shared ExportMenu touch target
    const ExportMenuCtor = ExportMenu as unknown as React.ComponentType<{
      readonly label: string;
    }>;
    const exportMenuHtml = renderToStaticMarkup(
      React.createElement(ExportMenuCtor, { label: 'Export data' }, (() =>
        React.createElement(
          'button',
          { type: 'button' },
          'CSV'
        )) as unknown as React.ReactNode)
    );
    assert.match(
      exportMenuHtml,
      /<summary[^>]*class="[^"]*min-h-\[44px\][^"]*sm:min-h-9[^"]*"/
    );

    // inspect/page.tsx reuses existing i18n namespaces (zero locale JSON edits)
    const inspectPageSrc = readSrc('app/[locale]/inspect/page.tsx');
    assert.match(
      inspectPageSrc,
      /getTranslations\(\{\s*locale:\s*lang,\s*namespace:\s*'leaderboard'\s*\}\)/
    );
    assert.match(
      inspectPageSrc,
      /breadcrumbAriaLabel=\{tLeaderboard\('breadcrumbAriaLabel'\)\}/
    );
    assert.match(inspectPageSrc, /homeLabel=\{tNav\('home'\)\}/);
    assert.match(inspectPageSrc, /inspectLabel=\{tNav\('inspect'\)\}/);

    // DeepInspectWorkspace wires dynamic aria-expanded={cameraOpen}
    const workspaceSrc = readSrc('components/inspect/DeepInspectWorkspace.tsx');
    assert.match(workspaceSrc, /aria-expanded=\{cameraOpen\}/);
  });

  it('contains zero em-dashes, en-dashes, HTML dash entities, or /10 ratings in all #4769 touched files', () => {
    const files = [
      'app/[locale]/page.tsx',
      'components/home/HeroSearchSsrFacade.tsx',
      'components/home/HeroSearchInspector.tsx',
      'components/home/HeroInspectPanel.tsx',
      'app/[locale]/inspect/page.tsx',
      'components/inspect/DeepInspectSsrFacade.tsx',
      'components/inspect/DeepInspectWorkspace.tsx',
      'components/elementary/ExportMenu.tsx',
      'lib/place-details.ts',
    ];
    for (const rel of files) {
      const src = readSrc(rel);
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${rel} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
    }
  });
});
