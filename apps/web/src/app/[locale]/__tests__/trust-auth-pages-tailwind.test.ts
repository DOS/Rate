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

const STATIC_TRUST_PAGES = [
  'app/[locale]/about-us/page.tsx',
  'app/[locale]/privacy-policy/page.tsx',
  'app/[locale]/terms/page.tsx',
  'app/[locale]/faq/page.tsx',
  'app/[locale]/contact-us/page.tsx',
] as const;

const TRUST_PERF_OWNED_FILES = [
  ...STATIC_TRUST_PAGES,
  'components/contact/CommunityQuarantineSubmitForm.tsx',
] as const;

const TARGET_PAGES = [
  ...STATIC_TRUST_PAGES,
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

function assertEverySvgHidden(html: string, label: string) {
  const svgTags = html.match(/<svg\b[^>]*>/gi) ?? [];
  assert.ok(svgTags.length > 0, `${label}: expected decorative <svg> icons`);
  for (const tag of svgTags) {
    assert.ok(
      tag.includes('aria-hidden="true"'),
      `${label}: decorative icon <svg> must set aria-hidden="true" (${tag})`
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

  // 1b. DOS/Rate#3885: zero react-icons/bs and zero eager Link across all 5 static trust/legal pages & CommunityQuarantineSubmitForm.
  for (const relPath of TRUST_PERF_OWNED_FILES) {
    const src = readFileSync(join(webSrcDir, relPath), 'utf8');
    const codeOnly = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(
      codeOnly,
      /from\s+['"]react-icons(?:\/[^'"]+)?['"]/,
      `${relPath} must not import from react-icons or react-icons/bs`
    );
    assert.doesNotMatch(
      codeOnly,
      /import\s*\{[^}]*\bLink\b[^}]*\}\s*from\s+['"]@\/lib\/navigation['"]/,
      `${relPath} must not import eager Link from @/lib/navigation`
    );
    assert.doesNotMatch(
      codeOnly,
      /<Link\b/,
      `${relPath} must use IntentLink instead of eager <Link>`
    );
    assert.doesNotMatch(
      codeOnly,
      /<a\b[^>]*\bhref\s*=\s*(?:["']\/|\{[`'"]\/)/,
      `${relPath} must not use raw <a href="/..."> for internal routes`
    );
    assert.match(
      codeOnly,
      /import\s*\{[^}]*\bIntentLink\b[^}]*\}\s*from\s+['"]@\/components\/elementary\/IntentLink['"]/,
      `${relPath} must import IntentLink from @/components/elementary/IntentLink`
    );
    assert.match(
      codeOnly,
      /<IntentLink\b/,
      `${relPath} must render <IntentLink> for internal routes`
    );
  }

  const trustIconSrc = readFileSync(
    join(webSrcDir, 'components/contact/TrustPageIcon.tsx'),
    'utf8'
  );
  assert.equal(
    /[\u2013\u2014]|&[mn]dash;/i.test(trustIconSrc),
    false,
    'TrustPageIcon.tsx must contain zero em-dashes or en-dashes'
  );
  assert.doesNotMatch(
    trustIconSrc,
    /from\s+['"]react-icons(?:\/[^'"]+)?['"]/,
    'TrustPageIcon.tsx must not import from react-icons'
  );
  assert.ok(
    trustIconSrc.includes('Object.hasOwn('),
    'TrustPageIcon.tsx must use Object.hasOwn() for icon map lookups'
  );

  const testSrc = readFileSync(__filename, 'utf8');
  assert.equal(
    /[\u2013\u2014]|&[mn]dash;/i.test(testSrc),
    false,
    'trust-auth-pages-tailwind.test.ts must contain zero em-dashes or en-dashes'
  );

  // 2. Render trust and auth wrapper pages across all locales via Module._load mocks.
  let activeLocale: Locale = 'vi';
  const renderedAuthModes: string[] = [];
  const seenLinkPrefetch: Array<{ href: string; prefetch: unknown }> = [];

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
    if (req === '@/components/home/HeroSearchInspector') {
      return {
        __esModule: true,
        default: () =>
          React.createElement('div', {
            'data-testid': 'mock-hero-search-inspector',
          }),
      };
    }
    if (req === '@/server/rate') {
      return {
        getCachedMasterProducts: async () => [],
        getCachedMerchantsList: async () => [],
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
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const [
      { default: AboutUsPage, generateMetadata: aboutMeta },
      { default: FaqPage, generateMetadata: faqMeta },
      { default: PrivacyPolicyPage, generateMetadata: privacyMeta },
      { default: TermsPage, generateMetadata: termsMeta },
      { default: ContactUsPage, generateMetadata: contactMeta },
      { default: LoginPage, generateMetadata: loginMeta },
      { default: RegisterPage, generateMetadata: registerMeta },
      { default: ForgotPasswordPage, generateMetadata: forgotMeta },
      { default: TwoFactorAuthPage, generateMetadata: otpMeta },
      { TrustPageIcon, TRUST_PAGE_ICON_NAMES },
    ] = await Promise.all([
      import('../about-us/page'),
      import('../faq/page'),
      import('../privacy-policy/page'),
      import('../terms/page'),
      import('../contact-us/page'),
      import('../login/page'),
      import('../register/page'),
      import('../forgot-password/page'),
      import('../two-factor-auth/page'),
      import('../../../components/contact/TrustPageIcon'),
    ]);

    // Verify every TrustPageIcon glyph renders cleanly with aria-hidden and safe Object.hasOwn fallback.
    for (const iconName of TRUST_PAGE_ICON_NAMES) {
      const iconHtml = renderToStaticMarkup(
        React.createElement(TrustPageIcon, { name: iconName })
      );
      assert.ok(
        iconHtml.includes('<svg') &&
          iconHtml.includes('viewBox="0 0 16 16"') &&
          iconHtml.includes('aria-hidden="true"'),
        `TrustPageIcon("${iconName}") must render a 16x16 aria-hidden SVG`
      );
      assert.ok(
        iconHtml.includes('<use href="/img/') || iconHtml.includes('<path '),
        `TrustPageIcon("${iconName}") must render either a sprite <use> or inline <path>`
      );
    }
    for (const badKey of ['__proto__', 'constructor', 'toString']) {
      const badHtml = renderToStaticMarkup(
        React.createElement(TrustPageIcon, {
          name: badKey as (typeof TRUST_PAGE_ICON_NAMES)[number],
        })
      );
      assert.equal(
        badHtml,
        '',
        `TrustPageIcon("${badKey}") must safely render null via Object.hasOwn`
      );
    }
    const labeledIconHtml = renderToStaticMarkup(
      React.createElement(TrustPageIcon, {
        name: 'shieldCheck',
        role: 'img',
        'aria-label': 'Verified',
      })
    );
    assert.ok(
      labeledIconHtml.includes('role="img"') &&
        labeledIconHtml.includes('aria-label="Verified"') &&
        !labeledIconHtml.includes('aria-hidden="true"'),
      'Labeled TrustPageIcon must omit aria-hidden="true"'
    );
    const explicitVisibleHtml = renderToStaticMarkup(
      React.createElement(TrustPageIcon, {
        name: 'fileText',
        'aria-hidden': false,
      })
    );
    assert.ok(
      explicitVisibleHtml.includes('aria-hidden="false"'),
      'TrustPageIcon must honor explicit aria-hidden={false}'
    );
    const undefinedHiddenHtml = renderToStaticMarkup(
      React.createElement(TrustPageIcon, {
        name: 'fileText',
        'aria-hidden': undefined,
      })
    );
    assert.ok(
      undefinedHiddenHtml.includes('aria-hidden="true"'),
      'TrustPageIcon must keep default aria-hidden="true" when aria-hidden={undefined} is passed'
    );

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
      assertEverySvgHidden(aboutHtml, `${locale} about-us`);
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
      assertEverySvgHidden(faqHtml, `${locale} faq`);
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
      assert.ok(privacyHtml.includes(msgs.privacyS6Title));
      assert.ok(privacyHtml.includes(msgs.privacyS7Title));
      assert.ok(privacyHtml.includes('data-slot="badge"'));
      assert.ok(privacyHtml.includes('data-slot="button"'));
      assert.ok(privacyHtml.includes('data-slot="card"'));
      assertEverySvgHidden(privacyHtml, `${locale} privacy-policy`);
      for (const cls of extractHtmlClasses(privacyHtml)) {
        assertNoLegacyBootstrap(cls, `${locale} privacy-policy HTML`);
      }

      // Terms of Service
      const termsHtml = await renderAsync(locale, TermsPage);
      assertValidHeadingHierarchy(
        extractHeadingLevels(termsHtml),
        `${locale} terms`
      );
      assert.match(termsHtml, /hero-banner rate-surface-dark rate-ink-on-dark/);
      assert.match(termsHtml, /<h1[^>]*mt-\[0px\]!/);
      assert.match(termsHtml, /<h2[^>]*text-fg-primary!/);
      for (const href of ['/privacy-policy', '/contact-us']) {
        assert.ok(
          termsHtml.includes(`href="${href}"`),
          `${locale} terms must keep link ${href}`
        );
      }
      assert.equal(
        termsHtml.includes('href="/privacy"'),
        false,
        `${locale} terms must link directly to canonical /privacy-policy instead of /privacy alias`
      );
      assert.ok(termsHtml.includes(msgs.termsS1Title));
      assert.ok(termsHtml.includes(msgs.termsS5Title));
      assert.ok(termsHtml.includes('data-slot="badge"'));
      assert.ok(termsHtml.includes('data-slot="button"'));
      assert.ok(termsHtml.includes('data-slot="card"'));
      assertEverySvgHidden(termsHtml, `${locale} terms`);
      for (const cls of extractHtmlClasses(termsHtml)) {
        assertNoLegacyBootstrap(cls, `${locale} terms HTML`);
      }

      // Contact Us + CommunityQuarantineSubmitForm
      const contactHtml = await renderAsync(locale, ContactUsPage);
      assertValidHeadingHierarchy(
        extractHeadingLevels(contactHtml),
        `${locale} contact-us`
      );
      assert.match(
        contactHtml,
        /hero-banner rate-surface-dark rate-ink-on-dark/
      );
      assert.match(contactHtml, /<h1[^>]*mt-\[0px\]!/);
      for (const href of [
        '/inspect?q=',
        '/smartphones',
        '/merchants',
        '/developers',
        '/faq',
        'https://github.com/DOS/Rate/issues',
      ]) {
        assert.ok(
          contactHtml.includes(`href="${href}"`),
          `${locale} contact-us must keep link ${href}`
        );
      }
      assert.ok(contactHtml.includes(msgs.contactCard1Title));
      assert.ok(contactHtml.includes(msgs.contactFooterTitle));
      assert.ok(contactHtml.includes('data-slot="badge"'));
      assert.ok(contactHtml.includes('data-slot="button"'));
      assert.ok(contactHtml.includes('data-slot="card"'));
      assertEverySvgHidden(contactHtml, `${locale} contact-us`);
      for (const cls of extractHtmlClasses(contactHtml)) {
        assertNoLegacyBootstrap(cls, `${locale} contact-us HTML`);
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

    // Every internal link rendered across all 5 trust/legal pages & quarantine form must opt out of eager prefetch.
    assert.ok(
      seenLinkPrefetch.length > 0,
      'expected rendered internal links across static trust/legal pages'
    );
    const seenHrefs = new Set<string>();
    for (const entry of seenLinkPrefetch) {
      seenHrefs.add(entry.href);
      assert.equal(
        entry.prefetch,
        false,
        `expected IntentLink prefetch=false for ${entry.href}, got ${String(entry.prefetch)}`
      );
    }
    for (const expectedHref of [
      '/smartphones',
      '/developers',
      '/compare',
      '/watchlist',
      '/merchants',
      '/laptops',
      '/tablets',
      '/faq',
      '/contact-us',
      '/privacy-policy',
      '/inspect?q=',
    ]) {
      assert.ok(
        seenHrefs.has(expectedHref),
        `expected internal route ${expectedHref} to render via IntentLink`
      );
    }

    // Verify metadata canonicals & noindex robots
    const [aboutM, faqM, privacyM, termsM, contactM] = await Promise.all([
      aboutMeta({ params: Promise.resolve({ locale: 'vi' }) }),
      faqMeta({ params: Promise.resolve({ locale: 'vi' }) }),
      privacyMeta({ params: Promise.resolve({ locale: 'vi' }) }),
      termsMeta({ params: Promise.resolve({ locale: 'vi' }) }),
      contactMeta({ params: Promise.resolve({ locale: 'vi' }) }),
    ]);
    assert.equal(aboutM.alternates?.canonical, 'https://rate.vn/about-us');
    assert.equal(faqM.alternates?.canonical, 'https://rate.vn/faq');
    assert.equal(
      privacyM.alternates?.canonical,
      'https://rate.vn/privacy-policy'
    );
    assert.equal(termsM.alternates?.canonical, 'https://rate.vn/terms');
    assert.equal(contactM.alternates?.canonical, 'https://rate.vn/contact-us');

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
