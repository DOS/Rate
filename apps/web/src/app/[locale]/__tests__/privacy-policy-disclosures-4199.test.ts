import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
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
import { NextRequest } from 'next/server';
import csMessages from '../../../../locales/cs.json';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { GA_FALLBACK_DELAY_MS } from '../../../components/analytics/GoogleAnalytics';
import AssistantSidebar from '../../../components/assistant/AssistantSidebar';
import { GA_SCRIPT_ORIGIN } from '../../../lib/analytics';
import { pickClientMessages } from '../../../lib/client-messages';

// DOS/Rate#4199: Privacy Policy must disclose Google Analytics 4 (#4139) and
// the Ask Rate AI assistant (#4094, #4095) across vi, en, and cs on
// /privacy-policy, /privacy, and the Markdown Truth Card view, and
// AssistantSidebar must link directly to /privacy-policy.

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..', '..');

const LOCALES = ['vi', 'en', 'cs'] as const;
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
  bfcacheId: 'test-privacy-policy-disclosures-4199',
};

function messagesForLocale(locale: Locale) {
  return locale === 'vi'
    ? viMessages
    : locale === 'en'
      ? enMessages
      : csMessages;
}

export interface PrivacyDisclosureCheckInput {
  readonly gaPresent: boolean;
  readonly assistantPresent: boolean;
  readonly localeSections: Readonly<
    Record<
      Locale,
      {
        readonly s6Title?: string;
        readonly s6Desc?: string;
        readonly s7Title?: string;
        readonly s7Desc?: string;
      }
    >
  >;
  readonly renderedPolicyByLocale: Readonly<Record<Locale, string>>;
  readonly renderedAliasByLocale: Readonly<Record<Locale, string>>;
  readonly renderedMarkdownByLocale: Readonly<Record<Locale, string>>;
  readonly renderedSidebarByLocale: Readonly<Record<Locale, string>>;
}

const REQUIRED_GA_TOKENS = [
  'Google Analytics',
  'www.googletagmanager.com',
  '_ga',
] as const;

const REQUIRED_ASSISTANT_TOKENS = [
  'Ask Rate AI',
  'DOS.AI',
  'api.dos.ai',
  'rate_ai_anon',
  'rate_ai_sid',
  'rate.vn/contact-us',
] as const;

// Mirrors apps/web/e2e/static-pages-copy.spec.ts so shopper-facing static
// pages stay free of internal database/engine jargon.
const FORBIDDEN_STATIC_PAGE_JARGON = [
  'jreviews',
  'open-core',
  'dual risk',
  'kiểm toán',
  'audit',
  'seeding',
  'rate.master_products',
  'rate.price_history',
  'rate.merchants',
  'rate.review_votes',
  'pg_trgm',
  'voter_hash',
  'supabase',
  'postgresql',
  'security definer',
  'trust_score',
  'user_rating_weighted',
  'row-level security',
  '(rls)',
  'sha-256',
  'localstorage',
  '(pii)',
  'schema',
  'dedupe',
  'low_value_coin_spam',
  'seeding_fake',
  'kiểm định',
] as const;

function unescapeMarkdownPunctuation(markdown: string): string {
  return markdown.replace(/\\([\\[\]()*_`#|<>])/g, '$1');
}

export function findPrivacyDisclosureViolations(
  input: PrivacyDisclosureCheckInput
): string[] {
  const violations: string[] = [];

  for (const locale of LOCALES) {
    const sections = input.localeSections[locale];
    const s6Combined = `${sections.s6Title ?? ''}\n${sections.s6Desc ?? ''}`;
    const s7Combined = `${sections.s7Title ?? ''}\n${sections.s7Desc ?? ''}`;

    if (input.gaPresent) {
      if (!sections.s6Title?.trim() || !sections.s6Desc?.trim()) {
        violations.push(`${locale}: missing privacyS6Title or privacyS6Desc`);
      }
      for (const token of REQUIRED_GA_TOKENS) {
        if (!s6Combined.includes(token)) {
          violations.push(`${locale}: GA4 disclosure missing "${token}"`);
        }
      }
      if (!/\b6\b/.test(s6Combined)) {
        violations.push(`${locale}: GA4 disclosure missing 6-second delay`);
      }
      if (!/beacon/i.test(s6Combined)) {
        violations.push(`${locale}: GA4 disclosure missing Beacon transport`);
      }

      for (const [surfaceName, content] of [
        ['/privacy-policy', input.renderedPolicyByLocale[locale]],
        ['/privacy', input.renderedAliasByLocale[locale]],
        [
          'markdown /privacy-policy',
          unescapeMarkdownPunctuation(input.renderedMarkdownByLocale[locale]),
        ],
      ] as const) {
        for (const token of REQUIRED_GA_TOKENS) {
          if (!content.includes(token)) {
            violations.push(
              `${locale} ${surfaceName}: missing GA4 token "${token}"`
            );
          }
        }
      }
    }

    if (input.assistantPresent) {
      if (!sections.s7Title?.trim() || !sections.s7Desc?.trim()) {
        violations.push(`${locale}: missing privacyS7Title or privacyS7Desc`);
      }
      for (const token of REQUIRED_ASSISTANT_TOKENS) {
        if (!s7Combined.includes(token)) {
          violations.push(
            `${locale}: Ask Rate AI disclosure missing "${token}"`
          );
        }
      }
      if (!/\b30\b/.test(s7Combined) || !/\b7\b/.test(s7Combined)) {
        violations.push(
          `${locale}: Ask Rate AI disclosure missing 30-day / 7-day cookie lifetimes`
        );
      }

      for (const [surfaceName, content] of [
        ['/privacy-policy', input.renderedPolicyByLocale[locale]],
        ['/privacy', input.renderedAliasByLocale[locale]],
        [
          'markdown /privacy-policy',
          unescapeMarkdownPunctuation(input.renderedMarkdownByLocale[locale]),
        ],
      ] as const) {
        for (const token of REQUIRED_ASSISTANT_TOKENS) {
          if (!content.includes(token)) {
            violations.push(
              `${locale} ${surfaceName}: missing Ask Rate AI token "${token}"`
            );
          }
        }
      }

      const sidebarHtml = input.renderedSidebarByLocale[locale];
      if (!sidebarHtml.includes('href="/privacy-policy"')) {
        violations.push(
          `${locale} AssistantSidebar: missing link to /privacy-policy`
        );
      }
    }
  }

  return violations;
}

function renderSidebarHtml(locale: Locale): string {
  const clientMessages = pickClientMessages(
    messagesForLocale(locale) as unknown as Record<string, unknown>,
    'shared'
  );
  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: mockRouter },
      React.createElement(
        IntlProvider,
        { locale, messages: clientMessages, timeZone: 'Asia/Ho_Chi_Minh' },
        React.createElement(AssistantSidebar, { onClose: () => {} })
      )
    )
  );
}

function verifyCodeConstantsMatchDisclosure(): void {
  const layoutPath = join(webSrcDir, 'app/[locale]/layout.tsx');
  const gaComponentPath = join(
    webSrcDir,
    'components/analytics/GoogleAnalytics.tsx'
  );
  const assistantSidebarPath = join(
    webSrcDir,
    'components/assistant/AssistantSidebar.tsx'
  );
  const assistantServerPath = join(
    webSrcDir,
    'server/rate/assistant-dosclaw.ts'
  );

  assert.equal(existsSync(layoutPath), true);
  assert.equal(existsSync(gaComponentPath), true);
  assert.equal(existsSync(assistantSidebarPath), true);
  assert.equal(existsSync(assistantServerPath), true);

  const layoutSrc = readFileSync(layoutPath, 'utf8');
  const gaSrc = readFileSync(gaComponentPath, 'utf8');
  const assistantServerSrc = readFileSync(assistantServerPath, 'utf8');

  assert.match(layoutSrc, /<GoogleAnalytics\b/);
  assert.equal(GA_SCRIPT_ORIGIN, 'https://www.googletagmanager.com');
  assert.equal(GA_FALLBACK_DELAY_MS, 6000);
  assert.match(gaSrc, /transport_type:\s*['"]beacon['"]/);

  assert.match(
    assistantServerSrc,
    /export const DEFAULT_DOSCLAW_API_BASE_URL = 'https:\/\/api\.dos\.ai';/
  );
  assert.match(
    assistantServerSrc,
    /export const RATE_AI_ANON_COOKIE = 'rate_ai_anon';/
  );
  assert.match(
    assistantServerSrc,
    /export const RATE_AI_SESSION_COOKIE = 'rate_ai_sid';/
  );
  assert.match(
    assistantServerSrc,
    /const ANON_COOKIE_MAX_AGE_SECONDS = 30 \* 86_400;/
  );
  assert.match(
    assistantServerSrc,
    /const SESSION_COOKIE_MAX_AGE_SECONDS = 7 \* 86_400;/
  );
  assert.match(assistantServerSrc, /consume_api_rate_limit/);
}

async function main(): Promise<void> {
  verifyCodeConstantsMatchDisclosure();

  const layoutSrc = readFileSync(
    join(webSrcDir, 'app/[locale]/layout.tsx'),
    'utf8'
  );
  const gaPresent = /<GoogleAnalytics\b/.test(layoutSrc);
  const assistantPresent = existsSync(
    join(webSrcDir, 'components/assistant/AssistantSidebar.tsx')
  );

  assert.equal(gaPresent, true);
  assert.equal(assistantPresent, true);

  let activeLocale: Locale = 'vi';
  const modAny = Module as unknown as {
    _load: (req: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modAny._load;

  modAny._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
    if (req === 'server-only') {
      return {};
    }
    if (req === 'next-intl/server') {
      return {
        setRequestLocale: (loc: Locale) => {
          activeLocale = loc;
        },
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
    if (req === '@/components/seo/StaticPageJsonLd') {
      return {
        __esModule: true,
        default: () => null,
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

  const renderedPolicyByLocale = {} as Record<Locale, string>;
  const renderedAliasByLocale = {} as Record<Locale, string>;
  const renderedMarkdownByLocale = {} as Record<Locale, string>;
  const renderedSidebarByLocale = {} as Record<Locale, string>;
  const localeSections = {} as Record<
    Locale,
    {
      s6Title?: string;
      s6Desc?: string;
      s7Title?: string;
      s7Desc?: string;
    }
  >;

  try {
    const [
      { default: PrivacyPolicyPage, generateMetadata: privacyPolicyMeta },
      { default: PrivacyAliasPage, generateMetadata: privacyAliasMeta },
      { GET: getMarkdownRoute },
    ] = await Promise.all([
      import('../privacy-policy/page'),
      import('../privacy/page'),
      import('../../api/v1/rate/markdown/route'),
    ]);

    assert.equal(
      PrivacyAliasPage,
      PrivacyPolicyPage,
      '/privacy must re-export /privacy-policy page component'
    );
    assert.equal(
      privacyAliasMeta,
      privacyPolicyMeta,
      '/privacy must re-export /privacy-policy generateMetadata'
    );

    const renderPage = async (
      locale: Locale,
      Page: (props: {
        params: Promise<{ locale: string }>;
      }) => Promise<React.ReactElement>
    ): Promise<string> => {
      activeLocale = locale;
      const clientMessages = pickClientMessages(
        messagesForLocale(locale) as unknown as Record<string, unknown>,
        'shared'
      );
      const element = await Page({ params: Promise.resolve({ locale }) });
      return renderToStaticMarkup(
        React.createElement(
          AppRouterContext.Provider,
          { value: mockRouter },
          React.createElement(
            IntlProvider,
            { locale, messages: clientMessages, timeZone: 'Asia/Ho_Chi_Minh' },
            element
          )
        )
      );
    };

    for (const locale of LOCALES) {
      const staticMsgs = messagesForLocale(locale).staticPages;
      localeSections[locale] = {
        s6Title: staticMsgs.privacyS6Title,
        s6Desc: staticMsgs.privacyS6Desc,
        s7Title: staticMsgs.privacyS7Title,
        s7Desc: staticMsgs.privacyS7Desc,
      };

      for (const [key, text] of [
        ['privacyS6Title', staticMsgs.privacyS6Title],
        ['privacyS6Desc', staticMsgs.privacyS6Desc],
        ['privacyS7Title', staticMsgs.privacyS7Title],
        ['privacyS7Desc', staticMsgs.privacyS7Desc],
      ] as const) {
        assert.doesNotMatch(
          text,
          /[\u2013\u2014]/,
          `${locale}.staticPages.${key} must not contain em/en-dashes`
        );
        const lowerText = text.toLowerCase();
        for (const term of FORBIDDEN_STATIC_PAGE_JARGON) {
          assert.equal(
            lowerText.includes(term),
            false,
            `${locale}.staticPages.${key} must not contain jargon "${term}"`
          );
        }
      }

      renderedPolicyByLocale[locale] = await renderPage(
        locale,
        PrivacyPolicyPage
      );
      renderedAliasByLocale[locale] = await renderPage(
        locale,
        PrivacyAliasPage
      );
      assert.equal(
        renderedAliasByLocale[locale],
        renderedPolicyByLocale[locale],
        `/privacy (${locale}) must render identical HTML to /privacy-policy`
      );

      const mdReq = new NextRequest(
        `https://rate.vn/api/v1/rate/markdown?path=/privacy-policy&locale=${locale}`
      );
      const mdRes = await getMarkdownRoute(mdReq);
      assert.equal(mdRes.status, 200);
      renderedMarkdownByLocale[locale] = await mdRes.text();

      renderedSidebarByLocale[locale] = renderSidebarHtml(locale);
    }
  } finally {
    modAny._load = origLoad;
  }

  const validInput: PrivacyDisclosureCheckInput = {
    gaPresent,
    assistantPresent,
    localeSections,
    renderedPolicyByLocale,
    renderedAliasByLocale,
    renderedMarkdownByLocale,
    renderedSidebarByLocale,
  };

  // 1. Deliberately broken fixtures prove the guard fails loudly if any surface regresses.
  assert.ok(
    findPrivacyDisclosureViolations({
      ...validInput,
      localeSections: {
        ...validInput.localeSections,
        vi: { ...validInput.localeSections.vi, s6Title: '', s6Desc: '' },
      },
    }).some((v) => v.includes('vi: missing privacyS6Title or privacyS6Desc')),
    'Guard must fail when GA4 loader exists but privacyS6 is missing'
  );

  assert.ok(
    findPrivacyDisclosureViolations({
      ...validInput,
      localeSections: {
        ...validInput.localeSections,
        cs: { ...validInput.localeSections.cs, s7Title: '', s7Desc: '' },
      },
    }).some((v) => v.includes('cs: missing privacyS7Title or privacyS7Desc')),
    'Guard must fail when Ask Rate AI exists but privacyS7 is missing'
  );

  assert.ok(
    findPrivacyDisclosureViolations({
      ...validInput,
      renderedMarkdownByLocale: {
        ...validInput.renderedMarkdownByLocale,
        en: 'stale markdown without disclosures',
      },
    }).some((v) => v.includes('en markdown /privacy-policy')),
    'Guard must fail when Markdown /privacy-policy omits GA4 or Ask Rate AI sections'
  );

  assert.ok(
    findPrivacyDisclosureViolations({
      ...validInput,
      renderedSidebarByLocale: {
        ...validInput.renderedSidebarByLocale,
        vi: '<aside><p>Disclaimer without policy link</p></aside>',
      },
    }).some((v) =>
      v.includes('vi AssistantSidebar: missing link to /privacy-policy')
    ),
    'Guard must fail when AssistantSidebar omits /privacy-policy link'
  );

  // 2. Live codebase must produce zero violations across vi, en, and cs.
  assert.deepEqual(findPrivacyDisclosureViolations(validInput), []);

  console.log('✅ privacy policy disclosures 4199 suite passed');
}

void main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
