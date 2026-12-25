import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import * as sass from 'sass';
import enMessages from '../../../../../locales/en.json';
import viMessages from '../../../../../locales/vi.json';

const testDir = dirname(fileURLToPath(import.meta.url));
const webRoot = join(testDir, '..', '..', '..', '..', '..');
const webSrcDir = join(webRoot, 'src');

const LOCALES = ['vi', 'en'] as const;
type Locale = (typeof LOCALES)[number];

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
  bfcacheId: 'test-compare-page-tailwind',
};

/** The localized breadcrumb landmark label of `compare` (DOS/Rate#2797). */
function breadcrumbLabel(locale: string): string {
  return { en: enMessages, vi: viMessages }[locale as 'en' | 'vi'].compare
    .breadcrumbAriaLabel;
}

function messagesForLocale(locale: Locale) {
  return locale === 'vi' ? viMessages : enMessages;
}

const BANNED_BOOTSTRAP_CLASSES_RE =
  /(?:^|\s)(?:container(?:-fluid)?|d-(?:inline-)?(?:flex|grid|block|none)|breadcrumb(?:-item)?|fw-(?:bold|semibold|medium|normal)|text-(?:muted|decoration-none)|min-vh-100|py-(?:md-)?[0-5]|mb-[0-5]|gap-[0-5]|align-items-\w+|justify-content-[\w-]+|small|h[1-6])(?=\s|$)/;

function extractSourceClassStrings(source: string): string[] {
  const classes: string[] = [];
  for (const m of source.matchAll(/className="([^"]+)"/g)) {
    classes.push(m[1]!);
  }
  for (const m of source.matchAll(/className=\{`([^`]+)`\}/g)) {
    classes.push(m[1]!.replace(/\$\{[^}]+\}/g, ' '));
  }
  return classes;
}

function extractHtmlClasses(html: string): string[] {
  const classes: string[] = [];
  for (const m of html.matchAll(/\bclass="([^"]+)"/g)) {
    classes.push(m[1]!);
  }
  return classes;
}

function collectNonTestSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === '__tests__' || entry === 'node_modules') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      collectNonTestSourceFiles(full, out);
    } else if (
      full.endsWith('.tsx') ||
      full.endsWith('.ts') ||
      full.endsWith('.scss') ||
      full.endsWith('.css')
    ) {
      out.push(full);
    }
  }
  return out;
}

async function main() {
  console.warn(
    'Running compare/page.tsx Tailwind migration + breadcrumb prune tests (DOS/Rate#2393)'
  );

  const comparePagePath = join(webSrcDir, 'app/[locale]/compare/page.tsx');
  const tailwindCssPath = join(webSrcDir, 'app/style/tailwind.css');
  const bootstrapScssPath = join(webSrcDir, 'app/style/scss/bootstrap.scss');
  const customScssPath = join(webSrcDir, 'app/style/scss/_custom.scss');

  const comparePageSrc = readFileSync(comparePagePath, 'utf8');
  const tailwindCss = readFileSync(tailwindCssPath, 'utf8');
  const bootstrapScss = readFileSync(bootstrapScssPath, 'utf8');
  const customScss = readFileSync(customScssPath, 'utf8');
  const selfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');

  // 0. Zero em-dashes or en-dashes in touched files.
  for (const [label, src] of [
    ['compare/page.tsx', comparePageSrc],
    ['tailwind.css', tailwindCss],
    ['bootstrap.scss', bootstrapScss],
    ['_custom.scss', customScss],
    ['compare-page-tailwind.test.ts', selfSrc],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]/.test(src),
      false,
      `${label} must contain zero em-dashes or en-dashes`
    );
  }

  // 1. tailwind.css registers directory-level @source globs covering compare/page.tsx and compare/[versus]/page.tsx.
  for (const expectedSource of [
    '@source "../../components";',
    '@source "../../app";',
    '@source not "../../**/__tests__";',
    '@source not "../../app/style";',
  ]) {
    assert.ok(
      tailwindCss.includes(expectedSource),
      `tailwind.css must include ${expectedSource}`
    );
  }

  // 2. compare/page.tsx has zero Bootstrap layout/breadcrumb classes.
  const pageClassStrings = extractSourceClassStrings(comparePageSrc);
  assert.ok(
    pageClassStrings.length > 0,
    'compare/page.tsx must declare Tailwind className attributes'
  );
  for (const cls of pageClassStrings) {
    assert.doesNotMatch(
      cls,
      BANNED_BOOTSTRAP_CLASSES_RE,
      `compare/page.tsx className "${cls}" must not contain Bootstrap layout or breadcrumb classes`
    );
  }

  // 3. bootstrap.scss omits bootstrap/scss/breadcrumb and _custom.scss omits .breadcrumb-item > a.
  assert.equal(
    bootstrapScss.includes("'bootstrap/scss/breadcrumb'"),
    false,
    'bootstrap.scss must omit bootstrap/scss/breadcrumb'
  );
  const topComment = bootstrapScss.slice(
    0,
    bootstrapScss.indexOf('@layer theme')
  );
  assert.match(
    topComment,
    /\bbreadcrumb\b/,
    'bootstrap.scss left-out header comment must document breadcrumb'
  );
  assert.doesNotMatch(
    customScss,
    /\.breadcrumb-item\b/,
    '_custom.scss must omit pruned .breadcrumb-item rule'
  );

  const compiledBootstrap = sass.compile(bootstrapScssPath, {
    style: 'compressed',
    loadPaths: [join(webRoot, 'node_modules')],
    quietDeps: true,
    silenceDeprecations: ['import'],
  });
  assert.doesNotMatch(
    compiledBootstrap.css,
    /(?:^|[},])\.breadcrumb(?:-item)?(?=[{.,:[ >~+])/,
    'compiled bootstrap.scss must not emit .breadcrumb or .breadcrumb-item selectors'
  );

  // 4. Zero non-test apps/web/src/ files reference breadcrumb-item or Bootstrap .breadcrumb class.
  for (const filePath of collectNonTestSourceFiles(webSrcDir)) {
    const src = readFileSync(filePath, 'utf8');
    const rel = relative(webRoot, filePath);
    assert.doesNotMatch(
      src,
      /\bbreadcrumb-item\b/,
      `${rel} must not reference .breadcrumb-item`
    );
    if (filePath.endsWith('.tsx') || filePath.endsWith('.ts')) {
      for (const cls of extractSourceClassStrings(src)) {
        assert.doesNotMatch(
          cls,
          /(?:^|\s)breadcrumb(?=\s|$)/,
          `${rel} className "${cls}" must not use Bootstrap .breadcrumb`
        );
      }
    }
  }

  // 5. Render ComparePhonesPage across vi/en/cs and verify breadcrumb + Tailwind markup.
  let activeLocale: Locale = 'vi';
  const origLoad = (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load;

  (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load = function (req: string, parent: unknown, isMain: boolean) {
    if (req.endsWith('.css') || req.endsWith('.scss')) return {};
    if (req === 'next-intl/server') {
      return {
        setRequestLocale: () => {},
        getLocale: async () => activeLocale,
        getTranslations: async ({
          locale,
          namespace,
        }: {
          locale: string;
          namespace: string;
        }) =>
          createTranslator({
            locale,
            messages: messagesForLocale(locale as Locale) as unknown as Record<
              string,
              unknown
            >,
            namespace: namespace as never,
          }),
      };
    }
    if (
      req.endsWith('/components/page-shell') ||
      req === '../components/page-shell'
    ) {
      return {
        __esModule: true,
        default: ({ children }: { children: React.ReactNode }) =>
          React.createElement('main', { id: 'main-content' }, children),
      };
    }
    if (
      req === '@/components/providers/ClientMessages' ||
      req === '@/components/compare/CompareMessages'
    ) {
      return {
        __esModule: true,
        default: ({ children }: { children: React.ReactNode }) =>
          React.createElement(
            IntlProvider,
            {
              locale: activeLocale,
              messages: messagesForLocale(activeLocale) as unknown as Record<
                string,
                unknown
              >,
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            children
          ),
      };
    }
    if (req === '@/components/seo/StaticPageJsonLd') {
      return {
        __esModule: true,
        default: () => null,
      };
    }
    if (
      req === '@/components/compare/CompareWorkspace' ||
      req === '@/components/compare/LazyCompareHubWorkspace' ||
      req === '@/components/compare/CompareHubSsrFacade'
    ) {
      return {
        __esModule: true,
        default: () =>
          React.createElement('div', {
            'data-testid': 'compare-workspace-stub',
          }),
      };
    }
    if (req === '@/server/rate/compare-selection') {
      return {
        parseCompareSlugs: () => [],
        getRequestedComparison: async () => ({ products: [] }),
        getComparePageSelection: async () => ({
          catalogCandidates: [],
          rawCandidateSlugs: [],
          activeCategory: 'smartphones',
          initialProducts: [],
          hasExplicitSlugs: false,
          resolvedSelection: {},
        }),
      };
    }
    if (req === '@/server/rate') {
      return {
        getCachedPopulatedCategorySlugs: async () => ['smartphones'],
      };
    }
    if (req === '@/server/rate/item-directory') {
      return {
        getItemSlugsFor: async () => null,
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const { default: ComparePhonesPage } = await import('../page');

    for (const locale of LOCALES) {
      activeLocale = locale;
      const messages = messagesForLocale(locale);
      const el = await ComparePhonesPage({
        params: Promise.resolve({ locale }),
        searchParams: Promise.resolve({}),
      });
      const html = renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          el
        )
      );

      assert.ok(
        html.includes(`<nav aria-label="${breadcrumbLabel(locale)}"`),
        `${locale}: rendered compare page must include the localized breadcrumb <nav aria-label>`
      );
      assert.ok(
        html.includes('aria-current="page"'),
        `${locale}: rendered compare page must mark current breadcrumb item with aria-current="page"`
      );
      assert.match(
        html,
        /<li\s+aria-hidden="true"[^>]*>\/<\/li>/,
        `${locale}: rendered compare page must include '/' separator with aria-hidden="true"`
      );
      assert.ok(
        html.includes('data-slot="link"'),
        `${locale}: breadcrumb links must opt out of style.scss via data-slot="link"`
      );
      assert.ok(
        html.includes('min-h-[44px]') &&
          html.includes('sm:min-h-[24px]') &&
          html.includes('lg:min-h-0'),
        `${locale}: breadcrumb links must enforce 3-tier 44px mobile / 24px tablet / 0px desktop touch targets`
      );
      assert.ok(
        html.includes('rate-eyebrow'),
        `${locale}: rendered compare page must preserve .rate-eyebrow`
      );
      assert.ok(
        html.includes(messages.compare.breadcrumbHome),
        `${locale}: rendered breadcrumb must include home label`
      );
      assert.ok(
        html.includes(messages.compare.breadcrumbCatalog),
        `${locale}: rendered breadcrumb must include catalog label`
      );
      assert.ok(
        html.includes(messages.compare.breadcrumbCompare),
        `${locale}: rendered breadcrumb must include compare label`
      );

      for (const cls of extractHtmlClasses(html)) {
        assert.doesNotMatch(
          cls,
          BANNED_BOOTSTRAP_CLASSES_RE,
          `${locale}: rendered HTML class "${cls}" must not contain Bootstrap layout or breadcrumb classes`
        );
      }
    }
  } finally {
    (
      Module as unknown as {
        _load: typeof origLoad;
      }
    )._load = origLoad;
  }

  console.warn('✅ compare-page-tailwind passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
