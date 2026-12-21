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
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';

// DOS/Rate#4575: Privacy Policy must state explicit data retention periods,
// MCP zero-prompt-storage / read-only posture, and personal-data practices
// beyond core functionality across all supported locales (vi, en) on
// /privacy-policy, /privacy, and the Markdown Truth Card view.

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
  bfcacheId: 'test-privacy-policy-retention-4575',
};

function messagesForLocale(locale: Locale) {
  return locale === 'vi' ? viMessages : enMessages;
}

const REQUIRED_RETENTION_TOKENS = [
  'https://mcp.rate.vn/',
  '30',
  'DOS.ID',
  'hi@rate.vn',
  'rate.vn/contact-us',
] as const;

const FORBIDDEN_MISLEADING_CLAIMS: Readonly<
  Record<Locale, readonly { label: string; pattern: RegExp }[]>
> = {
  en: [
    {
      label: 'inaccurate consent-gated analytics claim',
      pattern: /\bconsented\b/i,
    },
  ],
  vi: [
    {
      label: 'inaccurate consent-gated analytics claim',
      pattern: /đồng thuận/i,
    },
  ],
};

const REQUIRED_PRACTICE_TOKENS = [
  'Shopee',
  'Lazada',
  'AccessTrade',
  'Google Analytics',
  'Sentry',
  'https://mcp.rate.vn/',
] as const;

const LOCALE_RETENTION_PATTERNS: Readonly<
  Record<Locale, readonly { label: string; pattern: RegExp }[]>
> = {
  en: [
    { label: 'read-only MCP', pattern: /read-only/i },
    { label: 'no sign-in required', pattern: /no sign-in required/i },
    {
      label: 'zero user prompts or chat history',
      pattern: /zero user prompts or chat history/i,
    },
    { label: 'at most 30 days', pattern: /at most 30 days/i },
    { label: 'within 30 days', pattern: /within 30 days/i },
    {
      label: 'one-click unsubscribe suppression',
      pattern: /one-click unsubscribe/i,
    },
  ],
  vi: [
    { label: 'read-only MCP', pattern: /chỉ đọc/i },
    { label: 'no sign-in required', pattern: /không yêu cầu đăng nhập/i },
    {
      label: 'zero user prompts or chat history',
      pattern: /không lưu trữ câu lệnh người dùng hay lịch sử trò chuyện/i,
    },
    { label: 'at most 30 days', pattern: /tối đa 30 ngày/i },
    { label: 'within 30 days', pattern: /trong vòng 30 ngày/i },
    {
      label: 'one-click unsubscribe suppression',
      pattern: /hủy đăng ký một chạm/i,
    },
  ],
};

const LOCALE_PRACTICE_PATTERNS: Readonly<
  Record<Locale, readonly { label: string; pattern: RegExp }[]>
> = {
  en: [
    {
      label: 'no selling/renting/brokering personal data',
      pattern: /does not sell, rent, or broker personal data/i,
    },
    {
      label: 'no third-party advertising targeting',
      pattern: /third-party advertising targeting/i,
    },
    {
      label: 'no cross-site behavioral profiling',
      pattern: /cross-site behavioral profiling/i,
    },
    {
      label: 'no training third-party AI models',
      pattern: /training third-party AI models/i,
    },
  ],
  vi: [
    {
      label: 'no selling/renting/brokering personal data',
      pattern: /không bán, cho thuê hoặc môi giới dữ liệu cá nhân/i,
    },
    {
      label: 'no third-party advertising targeting',
      pattern: /nhắm mục tiêu quảng cáo của bên thứ ba/i,
    },
    {
      label: 'no cross-site behavioral profiling',
      pattern: /lập hồ sơ hành vi xuyên trang web/i,
    },
    {
      label: 'no training third-party AI models',
      pattern: /huấn luyện các mô hình AI của bên thứ ba/i,
    },
  ],
};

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

export interface PrivacyRetentionCheckInput {
  readonly localeSections: Readonly<
    Record<
      Locale,
      {
        readonly s8Title?: string;
        readonly s8Desc?: string;
        readonly s9Title?: string;
        readonly s9Desc?: string;
      }
    >
  >;
  readonly renderedPolicyByLocale: Readonly<Record<Locale, string>>;
  readonly renderedAliasByLocale: Readonly<Record<Locale, string>>;
  readonly renderedMarkdownByLocale: Readonly<Record<Locale, string>>;
}

export function findPrivacyRetentionViolations(
  input: PrivacyRetentionCheckInput
): string[] {
  const violations: string[] = [];

  for (const locale of LOCALES) {
    const sections = input.localeSections[locale];
    const s8Title = sections.s8Title ?? '';
    const s8Desc = sections.s8Desc ?? '';
    const s9Title = sections.s9Title ?? '';
    const s9Desc = sections.s9Desc ?? '';

    if (!s8Title.trim() || !s8Desc.trim()) {
      violations.push(`${locale}: missing privacyS8Title or privacyS8Desc`);
    }
    if (!s9Title.trim() || !s9Desc.trim()) {
      violations.push(`${locale}: missing privacyS9Title or privacyS9Desc`);
    }

    const s8Combined = `${s8Title}\n${s8Desc}`;
    const s9Combined = `${s9Title}\n${s9Desc}`;

    for (const token of REQUIRED_RETENTION_TOKENS) {
      if (!s8Combined.includes(token)) {
        violations.push(`${locale}: retention disclosure missing "${token}"`);
      }
    }
    for (const { label, pattern } of LOCALE_RETENTION_PATTERNS[locale]) {
      if (!pattern.test(s8Combined)) {
        violations.push(`${locale}: retention disclosure missing ${label}`);
      }
    }

    for (const token of REQUIRED_PRACTICE_TOKENS) {
      if (!s9Combined.includes(token)) {
        violations.push(
          `${locale}: beyond-core-practices disclosure missing "${token}"`
        );
      }
    }
    for (const { label, pattern } of LOCALE_PRACTICE_PATTERNS[locale]) {
      if (!pattern.test(s9Combined)) {
        violations.push(
          `${locale}: beyond-core-practices disclosure missing ${label}`
        );
      }
    }
    for (const { label, pattern } of FORBIDDEN_MISLEADING_CLAIMS[locale]) {
      if (pattern.test(s9Combined)) {
        violations.push(
          `${locale}: beyond-core-practices disclosure contains ${label}`
        );
      }
    }

    for (const [surfaceName, content] of [
      ['/privacy-policy', input.renderedPolicyByLocale[locale]],
      ['/privacy', input.renderedAliasByLocale[locale]],
      [
        'markdown /privacy-policy',
        unescapeMarkdownPunctuation(input.renderedMarkdownByLocale[locale]),
      ],
    ] as const) {
      if (s8Title && !content.includes(s8Title)) {
        violations.push(
          `${locale} ${surfaceName}: missing privacyS8Title "${s8Title}"`
        );
      }
      if (s9Title && !content.includes(s9Title)) {
        violations.push(
          `${locale} ${surfaceName}: missing privacyS9Title "${s9Title}"`
        );
      }
      for (const token of [
        ...REQUIRED_RETENTION_TOKENS,
        ...REQUIRED_PRACTICE_TOKENS,
      ]) {
        if (!content.includes(token)) {
          violations.push(
            `${locale} ${surfaceName}: missing disclosure token "${token}"`
          );
        }
      }
    }
  }

  return violations;
}

async function main(): Promise<void> {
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
  const localeSections = {} as Record<
    Locale,
    {
      s8Title?: string;
      s8Desc?: string;
      s9Title?: string;
      s9Desc?: string;
    }
  >;

  try {
    const [
      { default: PrivacyPolicyPage },
      { default: PrivacyAliasPage },
      { GET: getMarkdownRoute },
    ] = await Promise.all([
      import('../privacy-policy/page'),
      import('../privacy/page'),
      import('../../api/v1/rate/markdown/route'),
    ]);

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
        s8Title: staticMsgs.privacyS8Title,
        s8Desc: staticMsgs.privacyS8Desc,
        s9Title: staticMsgs.privacyS9Title,
        s9Desc: staticMsgs.privacyS9Desc,
      };

      for (const [key, text] of [
        ['privacyS8Title', staticMsgs.privacyS8Title],
        ['privacyS8Desc', staticMsgs.privacyS8Desc],
        ['privacyS9Title', staticMsgs.privacyS9Title],
        ['privacyS9Desc', staticMsgs.privacyS9Desc],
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
    }
  } finally {
    modAny._load = origLoad;
  }

  const validInput: PrivacyRetentionCheckInput = {
    localeSections,
    renderedPolicyByLocale,
    renderedAliasByLocale,
    renderedMarkdownByLocale,
  };

  // 1. Negative guards: fail loudly if retention or practice sections regress.
  assert.ok(
    findPrivacyRetentionViolations({
      ...validInput,
      localeSections: {
        ...validInput.localeSections,
        en: { ...validInput.localeSections.en, s8Title: '', s8Desc: '' },
      },
    }).some((v) => v.includes('en: missing privacyS8Title or privacyS8Desc')),
    'Guard must fail when privacyS8 retention section is missing'
  );

  assert.ok(
    findPrivacyRetentionViolations({
      ...validInput,
      localeSections: {
        ...validInput.localeSections,
        vi: { ...validInput.localeSections.vi, s9Title: '', s9Desc: '' },
      },
    }).some((v) => v.includes('vi: missing privacyS9Title or privacyS9Desc')),
    'Guard must fail when privacyS9 beyond-core-practices section is missing'
  );

  assert.ok(
    findPrivacyRetentionViolations({
      ...validInput,
      renderedMarkdownByLocale: {
        ...validInput.renderedMarkdownByLocale,
        en: 'stale markdown without retention disclosures',
      },
    }).some((v) => v.includes('en markdown /privacy-policy')),
    'Guard must fail when Markdown /privacy-policy omits retention/practice disclosures'
  );

  // 2. Live codebase must produce zero violations across all supported locales.
  assert.deepEqual(findPrivacyRetentionViolations(validInput), []);

  // 3. Verify Sentry v11 dataCollection hardening across server, edge, and client configs.
  const testDir = dirname(fileURLToPath(import.meta.url));
  const webRoot = join(testDir, '..', '..', '..', '..');
  const sentryFiles = [
    'sentry.server.config.ts',
    'sentry.edge.config.ts',
    'instrumentation-client.ts',
  ] as const;

  const findSentryDataCollectionViolations = (
    sources: Readonly<Record<string, string>>
  ): string[] => {
    const violations: string[] = [];
    const requiredRules: readonly { label: string; pattern: RegExp }[] = [
      { label: 'dataCollection block', pattern: /dataCollection\s*:\s*\{/ },
      { label: 'userInfo: false', pattern: /userInfo\s*:\s*false\b/ },
      { label: 'cookies: false', pattern: /cookies\s*:\s*false\b/ },
      { label: 'httpHeaders: false', pattern: /httpHeaders\s*:\s*false\b/ },
      { label: 'httpBodies: []', pattern: /httpBodies\s*:\s*\[\s*\]/ },
      {
        label: 'urlQueryParams: false',
        pattern: /urlQueryParams\s*:\s*false\b/,
      },
      {
        label: 'mcp inputs/outputs disabled',
        pattern: /mcp\s*:\s*\{\s*inputs\s*:\s*false\s*,\s*outputs\s*:\s*false/,
      },
      {
        label: 'genAI inputs/outputs disabled',
        pattern:
          /genAI\s*:\s*\{\s*inputs\s*:\s*false\s*,\s*outputs\s*:\s*false/,
      },
    ];

    for (const [filename, src] of Object.entries(sources)) {
      for (const { label, pattern } of requiredRules) {
        if (!pattern.test(src)) {
          violations.push(`${filename}: missing ${label}`);
        }
      }
    }
    return violations;
  };

  const sentrySources: Record<string, string> = {};
  for (const filename of sentryFiles) {
    const fullPath = join(webRoot, filename);
    assert.equal(existsSync(fullPath), true, `${filename} must exist`);
    sentrySources[filename] = readFileSync(fullPath, 'utf8');
  }

  // Negative guard: fail loudly if a Sentry config omits httpBodies: [] or httpHeaders: false.
  assert.ok(
    findSentryDataCollectionViolations({
      'sentry.server.config.ts':
        'Sentry.init({ dsn: "x", tracesSampleRate: 0.3 })',
    }).some((v) =>
      v.includes('sentry.server.config.ts: missing httpBodies: []')
    ),
    'Guard must fail when Sentry config relies on v11 defaults'
  );
  assert.ok(
    findSentryDataCollectionViolations({
      'sentry.server.config.ts':
        'Sentry.init({ dataCollection: { userInfo: false, cookies: false, httpBodies: [], urlQueryParams: false, mcp: { inputs: false, outputs: false }, genAI: { inputs: false, outputs: false } } })',
    }).some((v) =>
      v.includes('sentry.server.config.ts: missing httpHeaders: false')
    ),
    'Guard must fail when Sentry config omits httpHeaders: false'
  );

  assert.deepEqual(findSentryDataCollectionViolations(sentrySources), []);

  console.log(
    '✅ privacy policy retention & MCP disclosures 4575 suite passed'
  );
}

void main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
