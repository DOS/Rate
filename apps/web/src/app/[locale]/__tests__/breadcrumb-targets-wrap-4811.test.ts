import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider, createTranslator } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { pickClientMessages } from '@/lib/client-messages';
import type { PublicReviewerProfile } from '@/lib/reviewer-profiles-shared';
import { computeRankProgress } from '@/server/rate/reviewer-profiles';
import DeepInspectSsrFacade from '@/components/inspect/DeepInspectSsrFacade';
import DeepInspectWorkspace from '@/components/inspect/DeepInspectWorkspace';
import ReviewerProfileClient from '@/components/reviewers/ReviewerProfileClient';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';

const testDir = dirname(fileURLToPath(import.meta.url));
const localeDir = join(testDir, '..');
const webSrcDir = join(localeDir, '..', '..');

const LOCALES = ['vi', 'en'] as const;
type Locale = (typeof LOCALES)[number];

const MESSAGES_BY_LOCALE: Readonly<Record<Locale, Record<string, unknown>>> = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
};

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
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
  bfcacheId: 'test-breadcrumb-targets-wrap-4811',
};

const UNBROKEN_120_CHAR_NAME =
  'SuperLongUnbrokenReviewerHandleWithoutAnySpacesForMobileBreadcrumbWrappingVerificationCheck12345678901234567890123456789';

function extractBreadcrumbNav(markup: string, label: string): string {
  const match = markup.match(
    /<nav\b[^>]*data-testid="breadcrumb"[^>]*>[\s\S]*?<\/nav>/
  );
  assert.ok(
    match,
    `${label}: must render visible <nav data-testid="breadcrumb">`
  );
  return match[0];
}

function normalizeTagAttrOrder(html: string): string {
  return html.replace(/<([a-z0-9-]+)\s+([^>]+)>/gi, (_full, tag, rawAttrs) => {
    const attrs =
      (rawAttrs as string).match(/[a-zA-Z0-9:-]+="[^"]*"/g)?.sort() ?? [];
    return `<${tag as string} ${attrs.join(' ')}>`;
  });
}

function assertThreeTierBreadcrumbClass(classAttr: string, label: string) {
  const tokens = classAttr.trim().split(/\s+/);
  for (const required of [
    'inline-flex',
    'min-h-[44px]',
    'items-center',
    'rounded-[4px]',
    'focus-visible:outline-2',
    'focus-visible:outline-offset-2',
    'focus-visible:outline-focus-ring',
    'sm:min-h-[24px]',
    'lg:min-h-0',
  ]) {
    assert.ok(
      tokens.includes(required),
      `${label}: breadcrumb link must include "${required}" (got: "${classAttr}")`
    );
  }
  assert.equal(
    tokens.includes('min-h-[24px]'),
    false,
    `${label}: breadcrumb link must not leave unprefixed min-h-[24px] (got: "${classAttr}")`
  );
}

function makeLongNameReviewerProfile(
  profileKind: PublicReviewerProfile['profileKind']
): PublicReviewerProfile {
  return {
    id: `rev-4811-${profileKind}`,
    slug: 'long-handle-reviewer',
    displayName: UNBROKEN_120_CHAR_NAME,
    avatarUrl: null,
    bio: 'Mobile breadcrumb wrapping test profile.',
    profileKind,
    identityLevel: 2,
    identityLevelKey: 'phone',
    trustXp: 2400,
    level: 8,
    rankTier: 'silver',
    rankProgress: computeRankProgress(2400),
    reviewWeightVerified: 2.5,
    reviewWeightStandard: 1.2,
    createdAt: '2026-10-01T00:00:00Z',
    memberStats: {
      realReviews: 5,
      verifiedOrders: 4,
      helpfulVotes: 20,
      extensionPrices: 10,
    },
    xpBreakdown: {
      verifiedReviews: 800,
      extensionPrices: 200,
      helpfulVotes: 100,
      spamReports: 0,
    },
    achievements: [],
    recentReviews: [],
    expertSource:
      profileKind === 'rate_member'
        ? null
        : {
            id: 'src-4811',
            slug: 'long-handle-reviewer',
            name: UNBROKEN_120_CHAR_NAME,
            domain: 'example.com',
            sourceKind: 'lab_benchmark',
            citationCount: 10,
            labWeightMultiplier: 1.2,
            categoryCount: 2,
          },
    recentExpertScores: [],
  };
}

describe('Breadcrumb wrapping on /reviewers/[slug] and 3-tier touch targets across remaining 5 public routes (DOS/Rate#4811)', () => {
  it('wraps 120-char unbroken reviewer names cleanly in both SSR facade and hydrated client views', async () => {
    assert.equal(UNBROKEN_120_CHAR_NAME.length, 120);

    let mockReviewer: PublicReviewerProfile =
      makeLongNameReviewerProfile('rate_member');

    const mod = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;

    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req.endsWith('.css') || req.endsWith('.scss')) {
        return {
          __esModule: true,
          default: new Proxy(
            {},
            {
              get: (_target, prop) =>
                typeof prop === 'string' ? prop : undefined,
            }
          ),
        };
      }
      if (req === 'next/navigation') {
        return {
          notFound: () => {
            throw new Error('NEXT_NOT_FOUND');
          },
        };
      }
      if (req === 'next-intl/server') {
        return {
          setRequestLocale: () => {},
          getTranslations: async ({
            locale,
            namespace,
          }: {
            locale: string;
            namespace: string;
          }) => {
            const safeLocale: Locale = locale === 'en' ? 'en' : 'vi';
            return createTranslator({
              locale: safeLocale,
              messages: MESSAGES_BY_LOCALE[safeLocale],
              namespace: namespace as never,
            });
          },
        };
      }
      if (
        req === '../../components/page-shell' ||
        req.endsWith('/components/page-shell')
      ) {
        return {
          __esModule: true,
          default: ({ children }: { children: React.ReactNode }) =>
            React.createElement('main', null, children),
        };
      }
      if (req === '@/components/providers/ClientMessages') {
        return {
          __esModule: true,
          default: ({ children }: { children: React.ReactNode }) =>
            React.createElement(React.Fragment, null, children),
        };
      }
      if (req === '@/components/elementary/ScrollReadingProgress') {
        return { __esModule: true, default: () => null };
      }
      if (req === '@/components/elementary/IntentLink') {
        return {
          IntentLink: ({
            href,
            children,
            ...rest
          }: {
            href: string;
            children?: React.ReactNode;
          }) => React.createElement('a', { href, ...rest }, children),
        };
      }
      if (req === '@/components/reviewers/LazyReviewerProfileClient') {
        return {
          __esModule: true,
          default: ({ children }: { children?: React.ReactNode }) =>
            React.createElement('div', { 'data-lazy': 'reviewers' }, children),
        };
      }
      if (req === '@/server/rate') {
        return {
          getCachedPopulatedCategorySlugs: async () => ['smartphones'],
        };
      }
      if (req === '@/server/rate/reviewer-profiles') {
        return {
          getPublicReviewerProfile: async () => mockReviewer,
          isExpertClaimEnabled: async () => false,
          isValidReviewerSlug: (slug: string) => /^[a-z0-9-]+$/.test(slug),
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const reviewerMod = await import('../reviewers/[slug]/page');

      for (const profileKind of ['rate_member', 'external_expert'] as const) {
        mockReviewer = makeLongNameReviewerProfile(profileKind);

        for (const locale of LOCALES) {
          const homeLabel = (
            MESSAGES_BY_LOCALE[locale].rate as { nav: { home: string } }
          ).nav.home;

          const ssrHtml = renderToStaticMarkup(
            await reviewerMod.default({
              params: Promise.resolve({ locale, slug: mockReviewer.slug }),
            })
          );
          const clientHtml = renderToStaticMarkup(
            React.createElement(
              AppRouterContext.Provider,
              { value: mockRouter },
              React.createElement(
                IntlProvider,
                {
                  locale,
                  messages: MESSAGES_BY_LOCALE[locale],
                  timeZone: 'Asia/Ho_Chi_Minh',
                },
                React.createElement(ReviewerProfileClient, {
                  profile: mockReviewer,
                  claimEnabled: false,
                  homeLabel,
                })
              )
            )
          );

          const ssrNav = extractBreadcrumbNav(
            ssrHtml,
            `/reviewers/${mockReviewer.slug} ${profileKind} SSR (${locale})`
          );
          const clientNav = extractBreadcrumbNav(
            clientHtml,
            `/reviewers/${mockReviewer.slug} ${profileKind} Client (${locale})`
          );

          assert.equal(
            normalizeTagAttrOrder(ssrNav),
            normalizeTagAttrOrder(clientNav),
            `${profileKind} (${locale}): SSR facade and hydrated client breadcrumb markup must match identically`
          );

          const homeClassMatch = ssrNav.match(
            /<a\b[^>]*href="\/"[^>]*class="([^"]+)"/
          );
          assert.ok(
            homeClassMatch,
            `${profileKind} (${locale}): breadcrumb Home link must carry class attribute`
          );
          assertThreeTierBreadcrumbClass(
            homeClassMatch[1]!,
            `/reviewers/[slug] ${profileKind} (${locale})`
          );
          assert.ok(
            homeClassMatch[1]!.includes(
              '[@media(pointer:coarse)]:min-h-[44px]'
            ),
            `${profileKind} (${locale}): reviewer breadcrumb Home link must retain coarse-pointer 44px target`
          );

          const leafMatch = ssrNav.match(
            /<li\b[^>]*aria-current="page"[^>]*class="([^"]+)"[^>]*>([^<]+)<\/li>/
          );
          assert.ok(
            leafMatch,
            `${profileKind} (${locale}): breadcrumb current-page leaf <li> must render`
          );
          const leafTokens = leafMatch[1]!.trim().split(/\s+/);
          assert.ok(
            leafTokens.includes('min-w-0') &&
              leafTokens.includes('max-w-full') &&
              leafTokens.includes('wrap-anywhere'),
            `${profileKind} (${locale}): current-page leaf <li> must include min-w-0, max-w-full, and wrap-anywhere (got: "${leafMatch[1]}")`
          );
          assert.equal(
            leafTokens.includes('break-words'),
            false,
            `${profileKind} (${locale}): leaf <li> must not include break-words (which overrides overflow-wrap: anywhere in Tailwind v4 cascade)`
          );
          assert.equal(
            leafMatch[2],
            UNBROKEN_120_CHAR_NAME,
            `${profileKind} (${locale}): full 120-char reviewer name must render without truncation`
          );
        }
      }
    } finally {
      mod._load = origLoad;
    }
  });

  it('standardizes every breadcrumb link on /deals, /leaderboard, /compare, /compare/[versus], and /inspect to 3-tier touch targets', () => {
    const routeSources: readonly {
      readonly route: string;
      readonly relPath: string;
      readonly expectedLinkCount: number;
    }[] = [
      {
        route: '/deals',
        relPath: 'app/[locale]/deals/page.tsx',
        expectedLinkCount: 1,
      },
      {
        route: '/leaderboard',
        relPath: 'app/[locale]/leaderboard/page.tsx',
        expectedLinkCount: 1,
      },
      {
        route: '/compare',
        relPath: 'app/[locale]/compare/page.tsx',
        expectedLinkCount: 2,
      },
      {
        route: '/compare/[versus]',
        relPath: 'app/[locale]/compare/[versus]/page.tsx',
        expectedLinkCount: 2,
      },
      {
        route: '/inspect (SSR facade)',
        relPath: 'components/inspect/DeepInspectSsrFacade.tsx',
        expectedLinkCount: 1,
      },
      {
        route: '/inspect (Client workspace)',
        relPath: 'components/inspect/DeepInspectWorkspace.tsx',
        expectedLinkCount: 1,
      },
    ];

    for (const spec of routeSources) {
      const src = readFileSync(join(webSrcDir, spec.relPath), 'utf8');
      const nav = extractBreadcrumbNav(src, spec.route);
      const linkMatches = [
        ...nav.matchAll(
          /<(?:IntentLink|a)\b[\s\S]*?className="([^"]+)"[\s\S]*?>/g
        ),
      ];
      assert.equal(
        linkMatches.length,
        spec.expectedLinkCount,
        `${spec.route}: expected ${spec.expectedLinkCount} breadcrumb link(s), found ${linkMatches.length}`
      );
      for (const [idx, match] of linkMatches.entries()) {
        assertThreeTierBreadcrumbClass(
          match[1]!,
          `${spec.route} link #${idx + 1}`
        );
      }
    }
  });

  it('preserves exact /inspect SSR facade and client workspace breadcrumb markup parity across vi and en', () => {
    for (const locale of LOCALES) {
      const messages = MESSAGES_BY_LOCALE[locale] as {
        leaderboard: { breadcrumbAriaLabel: string };
        rate: { nav: { home: string; inspect: string } };
      };
      const sharedProps = {
        initialQuery: '',
        initialInspection: null,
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
            messages: MESSAGES_BY_LOCALE[locale],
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
              messages: pickClientMessages(
                MESSAGES_BY_LOCALE[locale],
                'inspect'
              ),
              timeZone: 'Asia/Ho_Chi_Minh',
            },
            React.createElement(DeepInspectWorkspace, sharedProps)
          )
        )
      );

      const facadeNav = extractBreadcrumbNav(
        facadeHtml,
        `DeepInspectSsrFacade (${locale})`
      );
      const workspaceNav = extractBreadcrumbNav(
        workspaceHtml,
        `DeepInspectWorkspace (${locale})`
      );

      assert.equal(
        normalizeTagAttrOrder(facadeNav),
        normalizeTagAttrOrder(workspaceNav),
        `/inspect (${locale}): SSR facade and hydrated client breadcrumb markup must match identically`
      );

      const homeClassMatch = facadeNav.match(
        /<a\b[^>]*href="\/"[^>]*class="([^"]+)"/
      );
      assert.ok(homeClassMatch, `/inspect (${locale}): missing Home link`);
      assertThreeTierBreadcrumbClass(
        homeClassMatch[1]!,
        `/inspect (${locale})`
      );
    }
  });

  it('contains zero em-dashes or en-dashes across all #4811 touched files', () => {
    const touchedFiles = [
      'app/[locale]/reviewers/[slug]/page.tsx',
      'components/reviewers/ReviewerProfileClient.tsx',
      'app/[locale]/deals/page.tsx',
      'app/[locale]/leaderboard/page.tsx',
      'app/[locale]/compare/page.tsx',
      'app/[locale]/compare/[versus]/page.tsx',
      'components/inspect/DeepInspectSsrFacade.tsx',
      'components/inspect/DeepInspectWorkspace.tsx',
      'app/[locale]/__tests__/community-hubs-seo-a11y-wave106.test.ts',
      'app/[locale]/compare/__tests__/compare-page-tailwind.test.ts',
      'app/[locale]/__tests__/breadcrumb-targets-wrap-4811.test.ts',
    ];
    for (const rel of touchedFiles) {
      const src = readFileSync(join(webSrcDir, rel), 'utf8');
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${rel} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
    }
  });
});
