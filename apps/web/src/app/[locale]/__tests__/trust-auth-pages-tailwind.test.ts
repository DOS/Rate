import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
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

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');

const LOCALES = ['vi', 'en', 'cs'] as const;
type Locale = (typeof LOCALES)[number];

const TARGET_PAGES = [
  'app/[locale]/about-us/page.tsx',
  'app/[locale]/faq/page.tsx',
  'app/[locale]/privacy-policy/page.tsx',
  'app/[locale]/login/page.tsx',
  'app/[locale]/register/page.tsx',
  'app/[locale]/forgot-password/page.tsx',
  'app/[locale]/two-factor-auth/page.tsx',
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
  bfcacheId: 'test-trust-auth-pages-tailwind',
};

function messagesForLocale(locale: Locale) {
  return locale === 'vi'
    ? viMessages
    : locale === 'en'
      ? enMessages
      : csMessages;
}

const LEGACY_BOOTSTRAP_PATTERNS: readonly [string, RegExp][] = [
  [
    'btn / btn-*',
    /(?:^|[\s"'`])btn(?:-(?:primary|secondary|outline|sm|lg|danger|success|warning|light|dark))?(?=[\s"'`]|$)/,
  ],
  ['badge (Bootstrap class)', /(?:^|[\s"'`])badge(?:-(?:pill))?(?=[\s"'`]|$)/],
  [
    'card (Bootstrap class)',
    /(?:^|[\s"'`])card(?:-(?:body|header|footer))?(?=[\s"'`]|$)/,
  ],
  [
    'alert / alert-*',
    /(?:^|[\s"'`])alert(?:-(?:danger|success|warning|info))?(?=[\s"'`]|$)/,
  ],
  [
    'container / row / g-*',
    /(?:^|[\s"'`])(?:container(?:-fluid)?|row|g-[0-5])(?=[\s"'`]|$)/,
  ],
  ['col-* grid', /(?:^|[\s"'`])col-(?:\d+|sm-|md-|lg-|xl-)[\w-]*(?=[\s"'`]|$)/],
  ['d-flex / d-grid / d-block', /\bd-(?:inline-)?(?:flex|grid|none|block)\b/],
  [
    'flex-column / justify-content-* / align-items-*',
    /\b(?:flex-column|justify-content-[\w-]+|align-items-[\w-]+)\b/,
  ],
  [
    'bg-light / bg-white / bg-dark / bg-primary / bg-danger / bg-success / bg-opacity-*',
    /\bbg-(?:light|white|dark|primary|danger|success|opacity-\d+)\b/,
  ],
  [
    'text-dark / text-muted / text-white* / text-uppercase / text-start / text-decoration-*',
    /\btext-(?:dark|muted|white(?:-50)?|light|uppercase|start|end|decoration-(?:none|line-through)|primary|success|danger|warning|info|secondary)\b/,
  ],
  [
    'w-100 / h-100 / rounded-3 / rounded-4 / rounded-pill / shadow-sm / flex-shrink-0 / list-unstyled',
    /\b(?:w-100|h-100|rounded-[34]|rounded-pill|shadow-sm|flex-shrink-0|list-unstyled)\b/,
  ],
  [
    'Bootstrap spacing / heading / font / border utilities',
    /(?:^|[\s"'`])(?:fw-(?:bold|semibold|medium|normal)|fs-[1-6]|display-[1-6]|h[1-6]|lead|small|me-[12]|ms-auto|py-[45]|px-[2-4]|p-[2-5]|p-md-5|pt-2|mb-[0-5]|mt-[1-4]|border-(?:0|top|bottom|primary|secondary|opacity-\d+))(?=[\s"'`]|$)/,
  ],
];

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

function extractHeadingLevels(html: string): number[] {
  const levels: number[] = [];
  for (const m of html.matchAll(/<h([1-6])\b/gi)) {
    levels.push(Number(m[1]));
  }
  return levels;
}

function assertValidHeadingHierarchy(levels: number[], label: string) {
  assert.ok(levels.length > 0, `${label}: must render headings`);
  assert.equal(levels[0], 1, `${label}: first heading must be <h1>`);
  for (let i = 1; i < levels.length; i++) {
    const prev = levels[i - 1]!;
    const curr = levels[i]!;
    assert.ok(
      curr <= prev + 1,
      `${label}: heading level jumped from h${prev} to h${curr} (${levels.join(', ')})`
    );
  }
}

function assertNoLegacyBootstrap(cls: string, contextLabel: string) {
  for (const [patternLabel, re] of LEGACY_BOOTSTRAP_PATTERNS) {
    assert.doesNotMatch(
      cls,
      re,
      `${contextLabel} ("${cls}") must not contain legacy Bootstrap pattern: ${patternLabel}`
    );
  }
}

async function main() {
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

  const tailwindSrc = readFileSync(
    join(webSrcDir, 'app/style/tailwind.css'),
    'utf8'
  );

  // 1. All 7 target pages are covered by tailwind.css directory globs, zero em/en dashes, zero legacy classes in source.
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
  for (const relPath of TARGET_PAGES) {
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

    for (const cls of extractSourceClassStrings(src)) {
      assertNoLegacyBootstrap(cls, `${relPath} source className`);
    }
  }

  const testSrc = readFileSync(__filename, 'utf8');
  assert.equal(
    /[\u2013\u2014]|&[mn]dash;/i.test(testSrc),
    false,
    'trust-auth-pages-tailwind.test.ts must contain zero em-dashes or en-dashes'
  );

  // 2. Render trust and auth wrapper pages across all locales via Module._load mocks.
  let activeLocale: Locale = 'vi';
  const renderedAuthModes: string[] = [];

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
    if (req === 'next-intl/server') {
      return {
        setRequestLocale: () => {},
        getLocale: async () => activeLocale,
        getTranslations: async (opts?: {
          locale?: string;
          namespace?: string;
        }) => {
          const loc = (opts?.locale as Locale | undefined) ?? activeLocale;
          return createTranslator({
            locale: loc,
            messages: messagesForLocale(loc) as unknown as Record<
              string,
              unknown
            >,
            namespace: opts?.namespace,
          });
        },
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
    if (req === '@/components/providers/ClientMessages') {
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
    if (req === '@/components/auth/RateAuthPortal') {
      return {
        __esModule: true,
        default: ({ mode }: { mode: string }) => {
          renderedAuthModes.push(mode);
          return React.createElement(
            'section',
            { 'data-testid': `mock-auth-portal-${mode}` },
            React.createElement('h1', null, mode)
          );
        },
      };
    }
    if (req === '@/server/rate') {
      return {
        getCachedRatePlatformStats: async () => ({
          masterProductsCount: 420,
          priceObservationsCount: 15800,
          authenticRatioPct: 94.2,
          merchantsCount: 22,
          totalReviewsCount: 3100,
          categoriesWithCounts: [
            { slug: 'smartphones', productCount: 120 },
            { slug: 'laptops', productCount: 80 },
          ],
        }),
      };
    }
    if (req === '@/lib/navigation') {
      return {
        Link: ({
          href,
          children,
          ...rest
        }: {
          href: string;
          children?: React.ReactNode;
          [key: string]: unknown;
        }) => React.createElement('a', { href, ...rest }, children),
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const [
      { default: AboutUsPage, generateMetadata: aboutMeta },
      { default: FaqPage, generateMetadata: faqMeta },
      { default: PrivacyPolicyPage, generateMetadata: privacyMeta },
      { default: LoginPage, generateMetadata: loginMeta },
      { default: RegisterPage, generateMetadata: registerMeta },
      { default: ForgotPasswordPage, generateMetadata: forgotMeta },
      { default: TwoFactorAuthPage, generateMetadata: otpMeta },
    ] = await Promise.all([
      import('../about-us/page'),
      import('../faq/page'),
      import('../privacy-policy/page'),
      import('../login/page'),
      import('../register/page'),
      import('../forgot-password/page'),
      import('../two-factor-auth/page'),
    ]);

    const renderAsync = async (
      locale: Locale,
      Page: (props: {
        params: Promise<{ locale: string }>;
      }) => Promise<React.ReactElement>
    ) => {
      activeLocale = locale;
      const el = await Page({ params: Promise.resolve({ locale }) });
      return renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          el
        )
      );
    };

    for (const locale of LOCALES) {
      const msgs = messagesForLocale(locale).staticPages;

      // About Us
      const aboutHtml = await renderAsync(locale, AboutUsPage);
      assertValidHeadingHierarchy(
        extractHeadingLevels(aboutHtml),
        `${locale} about-us`
      );
      assert.match(aboutHtml, /hero-banner rate-surface-dark rate-ink-on-dark/);
      assert.match(aboutHtml, /<h1[^>]*mt-\[0px\]!/);
      assert.match(aboutHtml, /<ul[^>]*list-none/);
      for (const href of [
        '/smartphones',
        '/developers',
        '/compare',
        '/watchlist',
        '/merchants',
        '/laptops',
        '/tablets',
        '/faq',
      ]) {
        assert.ok(
          aboutHtml.includes(`href="${href}"`),
          `${locale} about-us must keep link ${href}`
        );
      }
      assert.ok(aboutHtml.includes(msgs.aboutPillarsTitle));
      assert.ok(aboutHtml.includes(msgs.aboutOpenCoreTitle));
      assert.ok(aboutHtml.includes('data-slot="badge"'));
      assert.ok(aboutHtml.includes('data-slot="button"'));
      assert.ok(aboutHtml.includes('data-slot="card"'));
      assert.ok(aboutHtml.includes('data-slot="link"'));
      for (const cls of extractHtmlClasses(aboutHtml)) {
        assertNoLegacyBootstrap(cls, `${locale} about-us HTML`);
      }

      // FAQ
      const faqHtml = await renderAsync(locale, FaqPage);
      assertValidHeadingHierarchy(
        extractHeadingLevels(faqHtml),
        `${locale} faq`
      );
      assert.match(faqHtml, /hero-banner rate-surface-dark rate-ink-on-dark/);
      assert.match(faqHtml, /<h1[^>]*mt-\[0px\]!/);
      assert.match(faqHtml, /<p[^>]*text-fg-secondary!/);
      for (const href of ['/developers', '/contact-us']) {
        assert.ok(
          faqHtml.includes(`href="${href}"`),
          `${locale} faq must keep link ${href}`
        );
      }
      assert.ok(faqHtml.includes(msgs.faqQ1));
      assert.ok(faqHtml.includes(msgs.faqQ7));
      assert.ok(faqHtml.includes('data-slot="badge"'));
      assert.ok(faqHtml.includes('data-slot="button"'));
      assert.ok(faqHtml.includes('data-slot="card"'));
      for (const cls of extractHtmlClasses(faqHtml)) {
        assertNoLegacyBootstrap(cls, `${locale} faq HTML`);
      }

      // Privacy Policy
      const privacyHtml = await renderAsync(locale, PrivacyPolicyPage);
      assertValidHeadingHierarchy(
        extractHeadingLevels(privacyHtml),
        `${locale} privacy-policy`
      );
      assert.match(
        privacyHtml,
        /hero-banner rate-surface-dark rate-ink-on-dark/
      );
      assert.match(privacyHtml, /<h1[^>]*mt-\[0px\]!/);
      assert.match(privacyHtml, /<h2[^>]*text-fg-primary!/);
      for (const href of ['/developers', '/contact-us']) {
        assert.ok(
          privacyHtml.includes(`href="${href}"`),
          `${locale} privacy-policy must keep link ${href}`
        );
      }
      assert.ok(privacyHtml.includes(msgs.privacyS1Title));
      assert.ok(privacyHtml.includes(msgs.privacyS5Title));
      assert.ok(privacyHtml.includes('data-slot="badge"'));
      assert.ok(privacyHtml.includes('data-slot="button"'));
      assert.ok(privacyHtml.includes('data-slot="card"'));
      for (const cls of extractHtmlClasses(privacyHtml)) {
        assertNoLegacyBootstrap(cls, `${locale} privacy-policy HTML`);
      }

      // Auth wrapper pages
      renderedAuthModes.length = 0;
      const authRenderers = [
        ['login', LoginPage],
        ['register', RegisterPage],
        ['forgot-password', ForgotPasswordPage],
        ['two-factor-auth', TwoFactorAuthPage],
      ] as const;
      for (const [expectedMode, AuthPage] of authRenderers) {
        const html = await renderAsync(locale, AuthPage);
        assert.ok(
          html.includes(`data-testid="mock-auth-portal-${expectedMode}"`),
          `${locale} ${expectedMode} page must render RateAuthPortal with mode="${expectedMode}"`
        );
        for (const cls of extractHtmlClasses(html)) {
          assertNoLegacyBootstrap(cls, `${locale} ${expectedMode} HTML`);
        }
      }
      assert.deepEqual(renderedAuthModes, [
        'login',
        'register',
        'forgot-password',
        'two-factor-auth',
      ]);
    }

    // Verify metadata canonicals & noindex robots
    const [aboutM, faqM, privacyM] = await Promise.all([
      aboutMeta({ params: Promise.resolve({ locale: 'vi' }) }),
      faqMeta({ params: Promise.resolve({ locale: 'vi' }) }),
      privacyMeta({ params: Promise.resolve({ locale: 'vi' }) }),
    ]);
    assert.equal(aboutM.alternates?.canonical, 'https://rate.vn/about-us');
    assert.equal(faqM.alternates?.canonical, 'https://rate.vn/faq');
    assert.equal(
      privacyM.alternates?.canonical,
      'https://rate.vn/privacy-policy'
    );

    for (const metaFn of [loginMeta, registerMeta, forgotMeta, otpMeta]) {
      const m = await metaFn({ params: Promise.resolve({ locale: 'vi' }) });
      assert.deepEqual(m.robots, { index: false, follow: true });
    }
  } finally {
    (
      Module as unknown as {
        _load: (req: string, parent: unknown, isMain: boolean) => unknown;
      }
    )._load = origLoad;
  }

  console.warn(
    '  ✅ trust & auth wrapper pages Tailwind CSS v4 migration suite passed'
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
