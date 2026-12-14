import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import { scoreMasterProductForLeaderboard } from '../../../lib/leaderboard-engine';
import {
  parseEcommerceUrlOrQuery,
  type MasterProduct,
  type UrlInspectionResult,
} from '../../../lib/rate-domain';
import type { HeroMerchantSuggestion } from '../../../lib/hero-merchants';
import type { HeroProductSuggestion } from '../../../lib/hero-products';
import { baitReport as baitReportEn } from '../../merchants/bait-report-locale-en';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');

const LOCALES = ['vi', 'en', 'cs'] as const;
type Locale = (typeof LOCALES)[number];

const TARGET_FILES = [
  {
    relPath: 'components/home/HeroInspectPanel.tsx',
    minIntentLinks: 7,
    keepsUseRouter: false,
  },
  {
    relPath: 'components/home/HeroSearchInspector.tsx',
    minIntentLinks: 4,
    keepsUseRouter: true,
  },
  {
    relPath: 'components/merchants/BaitPriceReportModal.tsx',
    minIntentLinks: 1,
    keepsUseRouter: false,
  },
  {
    relPath: 'components/places/PlacePhotoInteractivePanel.tsx',
    minIntentLinks: 5,
    keepsUseRouter: false,
  },
  {
    relPath: 'app/[locale]/not-found.tsx',
    minIntentLinks: 4,
    keepsUseRouter: false,
  },
  {
    relPath: 'components/compare/VersusInteractiveScoreboard.tsx',
    minIntentLinks: 3,
    keepsUseRouter: false,
  },
  {
    relPath: 'components/reviews/SocialLinkSubmitPanel.tsx',
    minIntentLinks: 1,
    keepsUseRouter: false,
  },
] as const;

const NON_TEST_SOURCE_EXT_RE = /\.[cm]?[jt]sx?$/;
const TEST_OR_SPEC_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const SKIP_DIRS = new Set(['__tests__', 'node_modules', '.next']);
const ALLOWED_NAV_LINK_IMPORTERS = new Set([
  'components/elementary/IntentLink.tsx',
]);
const NAVIGATION_MODULE_BASE = resolve(webSrcDir, 'lib', 'navigation');
const MODULE_EXTENSIONS = [
  '',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
] as const;

const NEXT_LINK_REF_RE =
  /\bfrom\s*['"]next\/link(?:\/[^'"]+)?['"]|\bimport\s*['"]next\/link(?:\/[^'"]+)?['"]|\b(?:import|require(?:\.resolve)?|import\.meta\.resolve)\s*\(\s*['"`]next\/link(?:\/[^'"`]+)?['"`]/;
const IDENT_PATTERN = '[A-Za-z_$][\\w$]*';
const STATIC_IMPORT_EXPORT_FROM_RE = new RegExp(
  String.raw`(?:^|[;\n])\s*(?:import|export)(?:\s+type(?=\s|\{))?(?:\s*(\{[^}]*\})|\s*(\*(?:\s*as\s+${IDENT_PATTERN})?)|\s+(${IDENT_PATTERN}(?:\s*,\s*(?:\*\s*as\s+${IDENT_PATTERN}|\{[^}]*\}))?))\s*\bfrom\s*['"]([^'"]+)['"]`,
  'g'
);
const DYNAMIC_IMPORT_OR_REQUIRE_RE =
  /\b(?:import|require(?:\.resolve)?|import\.meta\.resolve)\s*\(\s*['"`]([^'"`]+)['"`]/g;
const NAMED_LINK_SPECIFIER_RE =
  /^(?:type\s+)?Link(?:\s+as\s+[A-Za-z_$][\w$]*)?$/;

function collectNonTestSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      results.push(...collectNonTestSourceFiles(join(dir, entry.name)));
    } else if (
      entry.isFile() &&
      NON_TEST_SOURCE_EXT_RE.test(entry.name) &&
      !TEST_OR_SPEC_FILE_RE.test(entry.name)
    ) {
      results.push(join(dir, entry.name));
    }
  }
  return results.sort();
}

function isNavigationModuleSpecifier(
  specifier: string,
  importerFullPath: string
): boolean {
  let resolved: string | null = null;
  if (specifier.startsWith('@/')) {
    resolved = resolve(webSrcDir, specifier.slice(2));
  } else if (specifier.startsWith('.')) {
    resolved = resolve(dirname(importerFullPath), specifier);
  }
  if (!resolved) {
    return false;
  }
  return MODULE_EXTENSIONS.some(
    (ext) => resolved === `${NAVIGATION_MODULE_BASE}${ext}`
  );
}

function clauseImportsNavigationLink(clause: string): boolean {
  if (/\*/.test(clause)) {
    return true;
  }
  const braceMatch = /\{([^}]*)\}/.exec(clause);
  const inner = braceMatch?.[1];
  if (!inner) {
    return false;
  }
  return inner
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .some((part) => NAMED_LINK_SPECIFIER_RE.test(part));
}

function findIntentLinkViolations(
  importerFullPath: string,
  rawSrc: string
): { nextLink: boolean; navLink: boolean } {
  const code = stripComments(rawSrc);
  const nextLink = NEXT_LINK_REF_RE.test(code);
  let navLink = false;

  for (const match of code.matchAll(STATIC_IMPORT_EXPORT_FROM_RE)) {
    const clause = match[1] ?? match[2] ?? match[3];
    const specifier = match[4];
    if (
      clause &&
      specifier &&
      isNavigationModuleSpecifier(specifier, importerFullPath) &&
      clauseImportsNavigationLink(clause)
    ) {
      navLink = true;
      break;
    }
  }

  if (!navLink) {
    for (const match of code.matchAll(DYNAMIC_IMPORT_OR_REQUIRE_RE)) {
      const specifier = match[1];
      if (
        specifier &&
        isNavigationModuleSpecifier(specifier, importerFullPath)
      ) {
        navLink = true;
        break;
      }
    }
  }

  return { nextLink, navLink };
}

const IntlProvider = NextIntlClientProvider as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

const stubRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-3905',
};

function messagesForLocale(locale: Locale) {
  return locale === 'en'
    ? enMessages
    : locale === 'cs'
      ? csMessages
      : viMessages;
}

function stripComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    const next = src[i + 1];

    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < src.length) {
        const c = src[i]!;
        out += c;
        i += 1;
        if (c === '\\' && i < src.length) {
          out += src[i]!;
          i += 1;
          continue;
        }
        if (c === quote || c === '\n') break;
      }
      continue;
    }

    if (ch === '`') {
      out += ch;
      i += 1;
      while (i < src.length) {
        const c = src[i]!;
        out += c;
        i += 1;
        if (c === '\\' && i < src.length) {
          out += src[i]!;
          i += 1;
          continue;
        }
        if (c === '`') break;
      }
      continue;
    }

    if (ch === '\\') {
      out += ch;
      if (i + 1 < src.length) {
        out += src[i + 1]!;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n') {
        i += 1;
      }
      out += ' ';
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      let hadNewline = false;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') hadNewline = true;
        i += 1;
      }
      if (i < src.length) i += 2;
      out += hadNewline ? '\n' : ' ';
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

describe('Panel, modal, scoreboard, and not-found IntentLink guards (DOS/Rate#3905, #3920)', () => {
  test('zero eager Link imports or <Link> JSX tags across all 7 target files', () => {
    const eagerNavLinkRe =
      /import\s*\{[^}]*\bLink\b[^}]*\}\s*from\s*['"]@\/lib\/navigation['"]/;
    const nextLinkImportRe = /\bfrom\s+['"]next\/link['"]/;
    const intentLinkImportRe =
      /import\s*\{[^}]*\bIntentLink\b[^}]*\}\s*from\s*['"]@\/components\/elementary\/IntentLink['"]/;
    const useRouterImportRe =
      /import\s*\{[^}]*\buseRouter\b[^}]*\}\s*from\s*['"]@\/lib\/navigation['"]/;
    const anyNavImportRe = /\bfrom\s+['"]@\/lib\/navigation['"]/;

    for (const target of TARGET_FILES) {
      const fullPath = join(webSrcDir, target.relPath);
      const src = readFileSync(fullPath, 'utf8');
      const code = stripComments(src);

      assert.doesNotMatch(
        code,
        eagerNavLinkRe,
        `${target.relPath} must not import eager Link from @/lib/navigation`
      );
      assert.doesNotMatch(
        code,
        nextLinkImportRe,
        `${target.relPath} must not import next/link directly`
      );
      assert.doesNotMatch(
        code,
        /<Link[\s>]/,
        `${target.relPath} must use <IntentLink> instead of eager <Link>`
      );
      assert.match(
        code,
        intentLinkImportRe,
        `${target.relPath} must import IntentLink from @/components/elementary/IntentLink`
      );

      if (target.keepsUseRouter) {
        assert.match(
          code,
          useRouterImportRe,
          `${target.relPath} must preserve useRouter import from @/lib/navigation`
        );
      } else {
        assert.doesNotMatch(
          code,
          anyNavImportRe,
          `${target.relPath} must not retain unused @/lib/navigation imports`
        );
      }

      const openCount = (code.match(/<IntentLink\b/g) ?? []).length;
      assert.ok(
        openCount >= target.minIntentLinks,
        `${target.relPath} expected at least ${target.minIntentLinks} <IntentLink> tags, found ${openCount}`
      );
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${target.relPath} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
    }

    const socialPanelSrc = readFileSync(
      join(webSrcDir, 'components/reviews/SocialLinkSubmitPanel.tsx'),
      'utf8'
    );
    assert.match(
      socialPanelSrc,
      /<IntentLink\s+href=\{`\/login\?callbackUrl=\$\{encodeURIComponent\(/,
      'SocialLinkSubmitPanel.tsx must preserve /login?callbackUrl= on IntentLink'
    );
    assert.match(
      socialPanelSrc,
      /className="font-semibold text-brand underline"/,
      'SocialLinkSubmitPanel.tsx must preserve sign-in link classes'
    );

    const selfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(selfSrc),
      false,
      'panel-intent-link-guard.test.ts must contain zero em-dashes, en-dashes, or HTML dash entities'
    );
  });

  test('renders not-found, hero panels, scoreboard, place gallery, and bait dialog with prefetch={false} IntentLinks across vi/en/cs', async () => {
    let activeLocale: Locale = 'vi';
    const seenLinkPrefetch: Array<{ href: string; prefetch: unknown }> = [];

    const moduleWithInternals = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    };
    let installedCssHook = false;
    if (
      moduleWithInternals._extensions &&
      !moduleWithInternals._extensions['.css']
    ) {
      moduleWithInternals._extensions['.css'] = (mod) => {
        mod.exports = {};
      };
      installedCssHook = true;
    }

    const origLoad = moduleWithInternals._load;
    moduleWithInternals._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req === 'next-intl/server') {
        return {
          setRequestLocale: () => {},
          getLocale: async () => activeLocale,
          getTranslations: async (
            opts?: string | { locale?: string; namespace?: string }
          ) => {
            const namespace = typeof opts === 'string' ? opts : opts?.namespace;
            const loc =
              (typeof opts === 'object'
                ? (opts?.locale as Locale | undefined)
                : undefined) ?? activeLocale;
            return createTranslator({
              locale: loc,
              messages: messagesForLocale(loc) as unknown as Record<
                string,
                unknown
              >,
              namespace,
            });
          },
        };
      }
      if (
        req === './components/page-shell' ||
        req.endsWith('/components/page-shell')
      ) {
        return {
          __esModule: true,
          default: ({ children }: { children: React.ReactNode }) =>
            React.createElement('main', { id: 'main-content' }, children),
        };
      }
      if (req === '@/lib/navigation') {
        return {
          Link: ({
            href,
            prefetch,
            children,
            ...rest
          }: {
            href: string;
            prefetch?: boolean | null;
            children?: React.ReactNode;
            [key: string]: unknown;
          }) => {
            seenLinkPrefetch.push({ href, prefetch });
            return React.createElement('a', { href, ...rest }, children);
          },
          useRouter: () => stubRouter,
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const [
        { default: NotFound },
        { default: HeroSearchInspector },
        { default: HeroInspectPanel },
        { default: VersusInteractiveScoreboard },
        { default: PlacePhotoGallerySection },
        { BaitPriceReportDialog },
        { default: SocialLinkSubmitPanel },
        { IntentLink },
      ] = await Promise.all([
        import('../../../app/[locale]/not-found'),
        import('../../home/HeroSearchInspector'),
        import('../../home/HeroInspectPanel'),
        import('../../compare/VersusInteractiveScoreboard'),
        import('../../places/PlacePhotoInteractivePanel'),
        import('../../merchants/BaitPriceReportModal'),
        import('../../reviews/SocialLinkSubmitPanel'),
        import('../IntentLink'),
      ]);

      const sampleProducts: HeroProductSuggestion[] = [
        {
          id: 'p-1',
          slug: 'iphone-16-128gb',
          name: 'iPhone 16 128GB',
          brand: 'Apple',
          model: 'iPhone 16',
          model_key: 'apple-iphone-16-128gb',
          min_price: 20_990_000,
          merchant_count: 4,
          user_rating_weighted: 4.8,
          storage_gb: 128,
          metadata: { category_slug: 'smartphones' },
          specifications: { category_slug: 'smartphones' },
          key_specs: { chip: 'Apple A18' },
        } as unknown as HeroProductSuggestion,
      ];
      const sampleMerchants: HeroMerchantSuggestion[] = [
        {
          id: 'm-1',
          name: 'Apple Flagship Store',
          platform: 'shopee',
          platform_shop_id: '88201679',
          is_official: true,
          trust_score: 94,
          dosafe_risk_score: 6,
        },
      ];
      const sampleInspectResult: UrlInspectionResult = {
        query: 'https://shopee.vn/item-i.88201679.27110898667',
        matchedType: 'product_listing',
        parsedUrl: parseEcommerceUrlOrQuery(
          'https://shopee.vn/item-i.88201679.27110898667'
        ),
        masterProduct: {
          id: 'p-1',
          slug: 'iphone-16-128gb',
          name: 'iPhone 16 128GB',
          brand: 'Apple',
          model: 'iPhone 16',
          min_price: 20_990_000,
          images: [],
          metadata: { category_slug: 'smartphones' },
        } as unknown as UrlInspectionResult['masterProduct'],
        matchedOffer: null,
        allOffers: [],
        discountAnalysis: null,
        priceHistory: null,
        reviewSummary: null,
        merchantProfile: {
          id: 'm-1',
          name: 'Apple Flagship Store',
          platform: 'shopee',
          is_official: true,
          trust_score: 94,
          risk_score: 6,
          dosafe_risk_score: 6,
          review_risk_score: 8,
          product_count: 12,
        } as unknown as UrlInspectionResult['merchantProfile'],
        suggestions: [],
      };
      const scoreA = scoreMasterProductForLeaderboard(
        {
          id: 'iphone-16-pro',
          slug: 'iphone-16-pro',
          name: 'iPhone 16 Pro',
          brand: 'Apple',
          model: 'iPhone 16 Pro',
          rating_score: 4.8,
          user_rating_weighted: 4.8,
          expert_rating: 9.0,
          min_price: 26_000_000,
          authentic_review_count: 50,
          metadata: { category_slug: 'smartphones' },
        } as unknown as MasterProduct,
        'combined'
      );
      const scoreB = scoreMasterProductForLeaderboard(
        {
          id: 'galaxy-s25',
          slug: 'galaxy-s25',
          name: 'Galaxy S25',
          brand: 'Samsung',
          model: 'Galaxy S25',
          rating_score: 4.6,
          user_rating_weighted: 4.6,
          expert_rating: 8.6,
          min_price: 22_000_000,
          authentic_review_count: 40,
          metadata: { category_slug: 'smartphones' },
        } as unknown as MasterProduct,
        'combined'
      );

      for (const locale of LOCALES) {
        activeLocale = locale;
        const fullMessages = messagesForLocale(locale) as unknown as Record<
          string,
          unknown
        >;
        const homeMessages = pickClientMessages(fullMessages, 'home');
        const compareMessages = pickClientMessages(fullMessages, 'compare');

        // 1. not-found.tsx
        const notFoundEl = await NotFound();
        const notFoundHtml = renderToStaticMarkup(notFoundEl);
        for (const href of [
          '/',
          '/compare',
          '/merchants',
          '/smartphones',
          '/laptops',
          '/tablets',
          '/smartwatches',
          '/earbuds',
        ]) {
          assert.ok(
            notFoundHtml.includes(`href="${href}"`),
            `${locale}: not-found.tsx must render link ${href}`
          );
        }
        assert.ok(notFoundHtml.includes('data-slot="link"'));

        // 2. HeroSearchInspector (dropdown open)
        const heroSearchHtml = renderToStaticMarkup(
          React.createElement(
            AppRouterContext.Provider,
            { value: stubRouter },
            React.createElement(
              IntlProvider,
              {
                locale,
                messages: homeMessages,
                timeZone: 'Asia/Ho_Chi_Minh',
              },
              React.createElement(HeroSearchInspector, {
                initialProducts: sampleProducts,
                initialMerchants: sampleMerchants,
                initialDropdownOpen: true,
              })
            )
          )
        );
        assert.ok(
          heroSearchHtml.includes('href="/smartphones/iphone-16-128gb"')
        );
        assert.ok(heroSearchHtml.includes('href="/merchants"'));
        assert.ok(heroSearchHtml.includes('href="/merchants/m-1"'));

        // 3. HeroInspectPanel (product + merchant, merchant-only, unmatched)
        for (const variant of [
          sampleInspectResult,
          { ...sampleInspectResult, masterProduct: null },
          {
            ...sampleInspectResult,
            masterProduct: null,
            merchantProfile: null,
          },
        ]) {
          const panelHtml = renderToStaticMarkup(
            React.createElement(
              AppRouterContext.Provider,
              { value: stubRouter },
              React.createElement(
                IntlProvider,
                {
                  locale,
                  messages: homeMessages,
                  timeZone: 'Asia/Ho_Chi_Minh',
                },
                React.createElement(HeroInspectPanel, {
                  initialInspectResult: variant,
                  initialQuery: variant.query,
                })
              )
            )
          );
          assert.ok(
            panelHtml.includes('data-slot="button"'),
            `${locale}: HeroInspectPanel Button asChild IntentLink must preserve data-slot="button"`
          );
        }

        // 4. VersusInteractiveScoreboard
        const versusHtml = renderToStaticMarkup(
          React.createElement(
            AppRouterContext.Provider,
            { value: stubRouter },
            React.createElement(
              IntlProvider,
              {
                locale,
                messages: compareMessages,
                timeZone: 'Asia/Ho_Chi_Minh',
              },
              React.createElement(VersusInteractiveScoreboard, {
                scoreA,
                scoreB,
                locale,
              })
            )
          )
        );
        assert.ok(versusHtml.includes('data-testid="versus-combo-cart-link"'));
        assert.match(
          versusHtml,
          /<a\b[^>]*data-slot="button"[^>]*data-testid="versus-combo-cart-link"|<a\b[^>]*data-testid="versus-combo-cart-link"[^>]*data-slot="button"/
        );
        assert.ok(versusHtml.includes('href="/smartphones/iphone-16-pro"'));
        assert.ok(versusHtml.includes('href="/smartphones/galaxy-s25"'));

        // 5. PlacePhotoInteractivePanel
        const placeHtml = renderToStaticMarkup(
          React.createElement(PlacePhotoGallerySection, {
            placeId: 'place-1',
            placeName: 'Highlands Coffee',
            locale,
            initialPhotos: [],
            initialOwnPhotoCount: 0,
          })
        );
        assert.ok(placeHtml.includes('data-testid="place-photos-section"'));

        // 6. SocialLinkSubmitPanel
        const productDetailMessages = pickClientMessages(
          fullMessages,
          'productDetail'
        );
        const socialPanelHtml = renderToStaticMarkup(
          React.createElement(
            IntlProvider,
            {
              locale,
              messages: productDetailMessages,
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            React.createElement(SocialLinkSubmitPanel, {
              masterProductId: 'p-1',
              onClose: () => {},
            })
          )
        );
        assert.ok(
          socialPanelHtml.includes('data-testid="social-link-submit-form"'),
          `${locale}: SocialLinkSubmitPanel must render its form`
        );
        assert.ok(
          socialPanelHtml.includes('id="social-link-input-p-1"'),
          `${locale}: SocialLinkSubmitPanel must preserve input id`
        );
      }

      // 7. BaitPriceReportDialog
      const baitHtml = renderToStaticMarkup(
        React.createElement(BaitPriceReportDialog, {
          merchantId: 'm-1',
          merchantName: 'Apple Flagship Store',
          messages: baitReportEn,
          onClose: () => {},
        })
      );
      assert.ok(baitHtml.includes('data-testid="bait-report-modal"'));

      // 8. IntentLink preserves /login?callbackUrl=... href and styling with prefetch={false}
      const loginCallbackHref =
        '/login?callbackUrl=%2Fsmartphones%2Fiphone-16%3Ftab%3Dreviews';
      const loginLinkHtml = renderToStaticMarkup(
        React.createElement(
          IntentLink,
          {
            href: loginCallbackHref,
            className: 'font-semibold text-brand underline',
          },
          'Sign in'
        )
      );
      assert.ok(
        loginLinkHtml.includes(`href="${loginCallbackHref}"`),
        'IntentLink must preserve exact /login?callbackUrl= href'
      );
      assert.ok(
        loginLinkHtml.includes('class="font-semibold text-brand underline"'),
        'IntentLink must preserve link classes'
      );

      // Every rendered link across all SSR passes must opt out of eager prefetch via IntentLink.
      assert.ok(
        seenLinkPrefetch.length > 0,
        'Expected rendered internal links via IntentLink'
      );
      for (const entry of seenLinkPrefetch) {
        assert.equal(
          entry.prefetch,
          false,
          `Expected IntentLink prefetch=false for ${entry.href}, got ${String(entry.prefetch)}`
        );
      }
      const seenHrefs = new Set(seenLinkPrefetch.map((e) => e.href));
      for (const expectedHref of [
        '/',
        '/compare',
        '/merchants',
        '/smartphones',
        '/laptops',
        '/tablets',
        '/smartwatches',
        '/earbuds',
        '/smartphones/iphone-16-128gb',
        '/merchants/m-1',
        '/smartphones/iphone-16-pro',
        '/smartphones/galaxy-s25',
      ]) {
        assert.ok(
          seenHrefs.has(expectedHref),
          `Expected ${expectedHref} to render through IntentLink`
        );
      }
      assert.ok(
        seenHrefs.has('/watchlist?items=iphone-16-pro,galaxy-s25'),
        'Expected VersusInteractiveScoreboard comboCartHref (/watchlist?items=iphone-16-pro,galaxy-s25) to render through IntentLink'
      );
      assert.ok(
        Array.from(seenHrefs).some((href) => href.startsWith('/inspect?q=')),
        'Expected HeroInspectPanel /inspect?q=... action to render through IntentLink'
      );
      assert.ok(
        seenHrefs.has(loginCallbackHref),
        'Expected /login?callbackUrl=... link to render through IntentLink with prefetch=false'
      );
    } finally {
      moduleWithInternals._load = origLoad;
      if (installedCssHook && moduleWithInternals._extensions) {
        delete moduleWithInternals._extensions['.css'];
      }
    }
  });
});

describe('App-wide IntentLink compliance guard (DOS/Rate#3920)', () => {
  test('zero non-test apps/web/src files import next/link or Link from @/lib/navigation outside IntentLink.tsx', () => {
    const sourceFiles = collectNonTestSourceFiles(webSrcDir);
    assert.ok(
      sourceFiles.length > 50,
      `Expected recursive scan of apps/web/src to inspect >50 files, found ${sourceFiles.length}`
    );

    const relPaths = sourceFiles.map((fullPath) =>
      relative(webSrcDir, fullPath).split(sep).join('/')
    );
    assert.ok(
      relPaths.includes('components/elementary/IntentLink.tsx'),
      'Expected recursive scan to include components/elementary/IntentLink.tsx'
    );
    assert.ok(
      relPaths.includes('components/reviews/SocialLinkSubmitPanel.tsx'),
      'Expected recursive scan to include components/reviews/SocialLinkSubmitPanel.tsx'
    );

    const nextLinkViolations: string[] = [];
    const navLinkViolations: string[] = [];
    let intentLinkUsesNavLink = false;

    for (const fullPath of sourceFiles) {
      const relPath = relative(webSrcDir, fullPath).split(sep).join('/');
      const src = readFileSync(fullPath, 'utf8');
      const { nextLink, navLink } = findIntentLinkViolations(fullPath, src);

      if (nextLink) {
        nextLinkViolations.push(relPath);
      }
      if (ALLOWED_NAV_LINK_IMPORTERS.has(relPath)) {
        if (navLink) {
          intentLinkUsesNavLink = true;
        }
      } else if (navLink) {
        navLinkViolations.push(relPath);
      }
    }

    assert.equal(
      intentLinkUsesNavLink,
      true,
      'Expected components/elementary/IntentLink.tsx to remain the sole wrapper around @/lib/navigation Link'
    );
    assert.deepEqual(
      nextLinkViolations,
      [],
      `Zero non-test files under apps/web/src may import next/link (use IntentLink instead): ${nextLinkViolations.join(', ')}`
    );
    assert.deepEqual(
      navLinkViolations,
      [],
      `Zero non-test files under apps/web/src may import Link from @/lib/navigation outside IntentLink.tsx: ${navLinkViolations.join(', ')}`
    );
  });

  test('violation detector catches eager next/link and navigation Link patterns while allowing non-Link navigation imports', () => {
    const sampleFile = join(webSrcDir, 'components/reviews/Sample.tsx');
    const relativeLibFile = join(webSrcDir, 'lib/sample.ts');

    // Must flag direct next/link imports, compact forms, and dynamic calls
    assert.equal(
      findIntentLinkViolations(sampleFile, `import Link from 'next/link';`)
        .nextLink,
      true
    );
    assert.equal(
      findIntentLinkViolations(sampleFile, `import Link from'next/link'`)
        .nextLink,
      true
    );
    assert.equal(
      findIntentLinkViolations(
        sampleFile,
        `const mod = await import('next/link');`
      ).nextLink,
      true
    );

    // Must flag named, aliased, compact, multi-line, namespace, re-exported, dynamic, and relative Link imports
    assert.equal(
      findIntentLinkViolations(
        sampleFile,
        `import { Link } from '@/lib/navigation';`
      ).navLink,
      true
    );
    assert.equal(
      findIntentLinkViolations(sampleFile, `import{Link}from'@/lib/navigation'`)
        .navLink,
      true
    );
    assert.equal(
      findIntentLinkViolations(
        sampleFile,
        `import/*c*/{Link}from'@/lib/navigation'`
      ).navLink,
      true
    );
    assert.equal(
      findIntentLinkViolations(
        sampleFile,
        `import {\n  useRouter,\n  Link as NavLink,\n} from '@/lib/navigation';`
      ).navLink,
      true
    );
    assert.equal(
      findIntentLinkViolations(
        sampleFile,
        `import * as nav from '@/lib/navigation';`
      ).navLink,
      true
    );
    assert.equal(
      findIntentLinkViolations(
        sampleFile,
        `export { Link } from '@/lib/navigation';`
      ).navLink,
      true
    );
    assert.equal(
      findIntentLinkViolations(
        sampleFile,
        `export { useRouter }\nimport { Link } from '@/lib/navigation';`
      ).navLink,
      true
    );
    assert.equal(
      findIntentLinkViolations(
        sampleFile,
        `import { Link } from '@/components/../lib/navigation';`
      ).navLink,
      true
    );
    assert.equal(
      findIntentLinkViolations(
        sampleFile,
        `const nav = await import('@/lib/navigation', { with: { type: 'json' } });`
      ).navLink,
      true
    );
    assert.equal(
      findIntentLinkViolations(
        relativeLibFile,
        `import { Link } from './navigation.js';`
      ).navLink,
      true
    );
    assert.equal(
      findIntentLinkViolations(
        sampleFile,
        [
          `const mime = 'application/*';`,
          `import { Link } from '@/lib/navigation';`,
          `/* trailing comment */`,
        ].join('\n')
      ).navLink,
      true
    );

    assert.equal(
      findIntentLinkViolations(
        sampleFile,
        `const re = /^https?:\\/\\//i; import { Link } from '@/lib/navigation';`
      ).navLink,
      true
    );

    // Must allow non-Link helpers from @/lib/navigation, semicolon-less statements, and comments
    assert.deepEqual(
      findIntentLinkViolations(
        sampleFile,
        [
          `// import Link from 'next/link';`,
          `/* import { Link } from '@/lib/navigation'; */`,
          `export { Link }`,
          `import { routing, usePathname, useRouter } from '@/lib/navigation';`,
          `export const cfg = { Link: 'not-an-import' }`,
          `import { formatHref } from '../../lib/navigation';`,
        ].join('\n')
      ),
      { nextLink: false, navLink: false }
    );
  });
});
