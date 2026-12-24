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
import { SITE_URL, buildReviewerProfileJsonLd } from '@/lib/seo';
import { STATIC_PAGE_LAST_MODIFIED } from '@/lib/static-page-lastmod';
import {
  getDefaultQuestCatalog,
  getDefaultSpendUtilities,
  getRankPerksTable,
  type RewardsHubSummary,
} from '@/server/rate/rewards-hub';
import { computeRankProgress } from '@/server/rate/reviewer-profiles';
import ReviewRequestsClient from '@/components/requests/ReviewRequestsClient';
import RewardsHubClient from '@/components/rewards/RewardsHubClient';
import ReviewerProfileClient from '@/components/reviewers/ReviewerProfileClient';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';

const testDir = dirname(fileURLToPath(import.meta.url));
const localeDir = join(testDir, '..');
const webSrcDir = join(localeDir, '..', '..');

const LOCALES = ['vi', 'en'] as const;
type Locale = (typeof LOCALES)[number];

const MESSAGES_BY_LOCALE: Record<Locale, Record<string, unknown>> = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
};

const EXPECTED_BREADCRUMB_ARIA: Readonly<Record<Locale, string>> = {
  vi: 'Đường dẫn',
  en: 'Breadcrumb',
};

const mockRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-community-hubs-wave106',
};

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  locale: string;
  messages: Record<string, unknown>;
  timeZone: string;
  children?: React.ReactNode;
}>;

function extractJsonLdScripts(html: string): Record<string, unknown>[] {
  const results: Record<string, unknown>[] = [];
  const regex = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/g;
  let match = regex.exec(html);
  while (match !== null) {
    results.push(JSON.parse(match[1]!) as Record<string, unknown>);
    match = regex.exec(html);
  }
  return results;
}

function extractBreadcrumbNav(html: string, label: string): string {
  const match = html.match(
    /<nav\b[^>]*data-testid="breadcrumb"[^>]*>[\s\S]*?<\/nav>/
  );
  assert.ok(
    match,
    `${label}: must render visible <nav data-testid="breadcrumb">`
  );
  return match[0];
}

function extractBalancedMediaBlocks(
  css: string,
  mediaQueryRe: RegExp
): string[] {
  const blocks: string[] = [];
  const regex = new RegExp(mediaQueryRe.source, mediaQueryRe.flags);
  let match = regex.exec(css);
  while (match !== null) {
    const start = match.index;
    const openBrace = css.indexOf('{', start);
    if (openBrace === -1) break;
    let depth = 0;
    let end = -1;
    for (let i = openBrace; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end === -1) break;
    blocks.push(css.slice(start, end));
    regex.lastIndex = end;
    match = regex.exec(css);
  }
  return blocks;
}

function makeRewardsSummary(authenticated: boolean): RewardsHubSummary {
  return {
    ok: true,
    liveSchema: authenticated,
    authenticated,
    account: authenticated
      ? {
          rankTier: 'gold',
          level: 14,
          trustXp: 4280,
          nextLevelXp: 5000,
          energyCurrent: 14,
          energyMax: 20,
          energyResetsAtUtc: '00:00',
          rateAvailable: 320,
          rateLocked: 20,
          rateTotal: 340,
        }
      : null,
    epoch: {
      epochNumber: 49,
      poolRate: 50000,
      status: 'open',
      startsAt: null,
      endsAt: null,
      fixedCap: true,
    },
    quests: getDefaultQuestCatalog(),
    ledger: authenticated
      ? [
          {
            id: 'led-wave106-1',
            createdAt: '2026-12-10T02:15:00.000Z',
            description: 'Super Upvote from @minh.khoa',
            entryType: 'super_upvote',
            deltaRate: 4.75,
            balanceAfter: 340,
          },
        ]
      : [],
    rankPerks: getRankPerksTable(),
    spendUtilities: getDefaultSpendUtilities(),
  };
}

function makeReviewerProfile(
  overrides: Partial<PublicReviewerProfile> = {}
): PublicReviewerProfile {
  return {
    id: 'rev-wave106',
    slug: 'minh-khoa',
    displayName: 'Minh Khoa N.',
    avatarUrl: null,
    bio: 'Hardware and coffee reviewer in Ho Chi Minh City.',
    profileKind: 'rate_member',
    identityLevel: 2,
    identityLevelKey: 'phone',
    trustXp: 4280,
    level: 14,
    rankTier: 'gold',
    rankProgress: computeRankProgress(4280),
    reviewWeightVerified: 3.0,
    reviewWeightStandard: 1.5,
    createdAt: '2026-10-01T00:00:00Z',
    memberStats: {
      realReviews: 12,
      verifiedOrders: 9,
      helpfulVotes: 88,
      extensionPrices: 40,
    },
    xpBreakdown: {
      verifiedReviews: 1200,
      extensionPrices: 400,
      helpfulVotes: 200,
      spamReports: 50,
    },
    achievements: [],
    recentReviews: [],
    expertSource: null,
    recentExpertScores: [],
    ...overrides,
  };
}

describe('Wave 106 community hubs SEO + WCAG 2.2 AA parity (DOS/Rate#4802)', () => {
  it('buildReviewerProfileJsonLd emits SpeakableSpecification with [data-speakable="reviewer-bio"] only when bio is non-empty', () => {
    const withBio = buildReviewerProfileJsonLd({
      slug: 'minh-khoa',
      locale: 'en',
      displayName: 'Minh Khoa N.',
      profileKind: 'rate_member',
      bio: 'Independent electronics reviewer.',
    });
    const withBioPage = withBio['@graph'].find(
      (n) => n['@type'] === 'ProfilePage'
    ) as Record<string, unknown> | undefined;
    assert.ok(withBioPage);
    assert.deepEqual(withBioPage.speakable, {
      '@type': 'SpeakableSpecification',
      cssSelector: ['h1', '[data-speakable="reviewer-bio"]'],
    });

    for (const emptyBio of [null, undefined, '', '   \n\t  ', '\u0000\u0007']) {
      const withoutBio = buildReviewerProfileJsonLd({
        slug: 'rtings',
        locale: 'vi',
        displayName: 'RTINGS.com',
        profileKind: 'external_expert',
        hasExpertSource: true,
        bio: emptyBio,
      });
      const withoutBioPage = withoutBio['@graph'].find(
        (n) => n['@type'] === 'ProfilePage'
      ) as Record<string, unknown> | undefined;
      assert.ok(withoutBioPage);
      assert.deepEqual(withoutBioPage.speakable, {
        '@type': 'SpeakableSpecification',
        cssSelector: ['h1'],
      });
    }
  });

  it('verifies /requests, /rewards, and /reviewers/[slug] SSR + Client breadcrumbs, Speakable, dateModified, and ledger table a11y', async () => {
    let mockReviewer: PublicReviewerProfile = makeReviewerProfile();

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
        const cssProxy = new Proxy(
          {},
          {
            get: (_target, prop) =>
              typeof prop === 'string' ? prop : undefined,
          }
        );
        return { __esModule: true, default: cssProxy };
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
        req === '../components/page-shell' ||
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
        return {
          __esModule: true,
          default: () => null,
        };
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
      if (req === '@/components/requests/LazyReviewRequestsClient') {
        return {
          __esModule: true,
          default: ({ children }: { children?: React.ReactNode }) =>
            React.createElement('div', { 'data-lazy': 'requests' }, children),
        };
      }
      if (req === '@/components/reviewers/LazyReviewerProfileClient') {
        return {
          __esModule: true,
          default: ({ children }: { children?: React.ReactNode }) =>
            React.createElement('div', { 'data-lazy': 'reviewers' }, children),
        };
      }
      if (req === '@/components/rewards/RewardsHubClient') {
        return {
          __esModule: true,
          default: () => React.createElement('div', { 'data-testid': 'hub' }),
        };
      }
      if (req === '@/server/rate') {
        return {
          getCachedPopulatedCategorySlugs: async () => ['smartphones'],
        };
      }
      if (req === '@/server/rate/review-requests') {
        return {
          listReviewRequests: async () => ({
            requests: [],
            totalOpenCount: 0,
            topRespondents: [],
            sort: 'hot',
            schemaReady: true,
          }),
          isReviewRequestsWriteAvailable: async () => true,
        };
      }
      if (req === '@/server/rate/rewards-hub') {
        return {
          getRewardsHubSummary: async () => makeRewardsSummary(false),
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
      const [
        { default: StaticPageJsonLd },
        requestsMod,
        rewardsMod,
        reviewerMod,
      ] = await Promise.all([
        import('@/components/seo/StaticPageJsonLd'),
        import('../requests/page'),
        import('../rewards/page'),
        import('../reviewers/[slug]/page'),
      ]);

      const resolveStaticPageJsonLd = async (
        node: React.ReactNode
      ): Promise<React.ReactNode> => {
        if (Array.isArray(node)) {
          return Promise.all(
            node.map((child) => resolveStaticPageJsonLd(child))
          );
        }
        if (!React.isValidElement(node)) return node;
        if (node.type === StaticPageJsonLd) {
          return StaticPageJsonLd(
            node.props as Parameters<typeof StaticPageJsonLd>[0]
          );
        }
        const props = node.props as { children?: React.ReactNode };
        if (props.children !== undefined) {
          const resolvedChildren = await resolveStaticPageJsonLd(
            props.children
          );
          return Array.isArray(resolvedChildren)
            ? React.cloneElement(node, undefined, ...resolvedChildren)
            : React.cloneElement(node, undefined, resolvedChildren);
        }
        return node;
      };

      for (const locale of LOCALES) {
        const navHome = (
          MESSAGES_BY_LOCALE[locale].rate as { nav: { home: string } }
        ).nav.home;
        const reqHeading = (
          MESSAGES_BY_LOCALE[locale].requests as { heading: string }
        ).heading;
        const rewardsMsgs = MESSAGES_BY_LOCALE[locale].rewards as {
          title: string;
          subtitle: string;
          ledger: { heading: string };
        };

        // 1. /requests SSR facade + JSON-LD + Client parity
        const reqSsrHtml = renderToStaticMarkup(
          await resolveStaticPageJsonLd(
            await requestsMod.default({ params: Promise.resolve({ locale }) })
          )
        );
        const reqScripts = extractJsonLdScripts(reqSsrHtml);
        assert.equal(reqScripts.length, 1);
        const reqGraph = reqScripts[0]!['@graph'] as Array<
          Record<string, unknown>
        >;
        const reqCollection = reqGraph.find(
          (n) => n['@type'] === 'CollectionPage'
        )!;
        assert.deepEqual(reqCollection.speakable, {
          '@type': 'SpeakableSpecification',
          cssSelector: ['#requests-heading'],
        });
        assert.ok(
          reqSsrHtml.includes('id="requests-heading"'),
          `[${locale}] /requests SSR facade must render #requests-heading`
        );

        const reqSsrNav = extractBreadcrumbNav(
          reqSsrHtml,
          `/requests SSR (${locale})`
        );
        assert.ok(
          reqSsrNav.includes(`aria-label="${EXPECTED_BREADCRUMB_ARIA[locale]}"`)
        );
        assert.ok(reqSsrNav.includes('href="/"'));
        assert.ok(reqSsrNav.includes(`>${navHome}<`));
        assert.ok(reqSsrNav.includes('aria-current="page"'));
        assert.ok(reqSsrNav.includes(`>${reqHeading}<`));

        const reqClientHtml = renderToStaticMarkup(
          React.createElement(
            AppRouterContext.Provider,
            { value: mockRouter },
            React.createElement(
              IntlProvider,
              {
                locale,
                messages: pickClientMessages(
                  MESSAGES_BY_LOCALE[locale],
                  'requests'
                ),
                timeZone: 'Asia/Ho_Chi_Minh',
              },
              React.createElement(ReviewRequestsClient, {
                initialRequests: [],
                initialTotalOpenCount: 0,
                initialTopRespondents: [],
                locale,
                homeLabel: navHome,
              })
            )
          )
        );
        const reqClientNav = extractBreadcrumbNav(
          reqClientHtml,
          `/requests client (${locale})`
        );
        assert.ok(
          reqClientNav.includes(
            `aria-label="${EXPECTED_BREADCRUMB_ARIA[locale]}"`
          )
        );
        assert.ok(reqClientNav.includes('href="/"'));
        assert.ok(reqClientNav.includes(`>${navHome}<`));
        assert.ok(reqClientNav.includes('aria-current="page"'));
        assert.ok(reqClientNav.includes(`>${reqHeading}<`));
        assert.ok(
          reqClientHtml.includes('id="requests-heading"'),
          `[${locale}] /requests client must render #requests-heading`
        );

        // 2. /rewards JSON-LD (dateModified + Speakable) + visible breadcrumb + ledger table a11y
        const rewardsSsrHtml = renderToStaticMarkup(
          await rewardsMod.default({ params: Promise.resolve({ locale }) })
        );
        const rewardsScripts = extractJsonLdScripts(rewardsSsrHtml);
        assert.equal(rewardsScripts.length, 1);
        const rewardsGraph = rewardsScripts[0]!['@graph'] as Array<
          Record<string, unknown>
        >;
        const rewardsWebPage = rewardsGraph.find(
          (n) => n['@type'] === 'WebPage'
        )!;
        assert.equal(
          rewardsWebPage.dateModified,
          `${STATIC_PAGE_LAST_MODIFIED['/rewards']}T00:00:00.000Z`
        );
        assert.deepEqual(rewardsWebPage.speakable, {
          '@type': 'SpeakableSpecification',
          cssSelector: ['h1', '[data-speakable="rewards-subtitle"]'],
        });

        const rewardsClientHtml = renderToStaticMarkup(
          React.createElement(
            AppRouterContext.Provider,
            { value: mockRouter },
            React.createElement(
              IntlProvider,
              {
                locale,
                messages: pickClientMessages(
                  MESSAGES_BY_LOCALE[locale],
                  'rewards'
                ),
                timeZone: 'Asia/Ho_Chi_Minh',
              },
              React.createElement(RewardsHubClient, {
                initialSummary: makeRewardsSummary(true),
                locale,
                homeLabel: navHome,
              })
            )
          )
        );
        const rewardsNav = extractBreadcrumbNav(
          rewardsClientHtml,
          `/rewards client (${locale})`
        );
        assert.ok(
          rewardsNav.includes(
            `aria-label="${EXPECTED_BREADCRUMB_ARIA[locale]}"`
          )
        );
        assert.ok(rewardsNav.includes('href="/"'));
        assert.ok(rewardsNav.includes(`>${navHome}<`));
        assert.ok(rewardsNav.includes('aria-current="page"'));
        assert.ok(
          rewardsNav.includes(rewardsMsgs.title.replace(/&/g, '&amp;'))
        );
        assert.ok(
          rewardsClientHtml.includes('data-speakable="rewards-subtitle"'),
          `[${locale}] /rewards subtitle must carry data-speakable="rewards-subtitle"`
        );
        assert.match(
          rewardsClientHtml,
          /<caption[^>]*class="[^"]*\bsr-only\b[^"]*"[^>]*>[\s\S]*?<\/caption>/,
          `[${locale}] /rewards ledger table must render sr-only <caption>`
        );
        const thScopeMatches = [
          ...rewardsClientHtml.matchAll(/<th\b[^>]*\bscope="col"[^>]*>/g),
        ];
        assert.equal(
          thScopeMatches.length,
          4,
          `[${locale}] /rewards ledger table must set scope="col" on all 4 <th> cells`
        );

        // 3. /reviewers/[slug] SSR facade + Client parity (with bio vs without bio, member + expert)
        const reviewerCases: readonly {
          readonly label: string;
          readonly profile: PublicReviewerProfile;
          readonly expectBioSpeakable: boolean;
        }[] = [
          {
            label: 'member-with-bio',
            profile: makeReviewerProfile({
              bio: 'Verified reviewer in Ho Chi Minh City.',
            }),
            expectBioSpeakable: true,
          },
          {
            label: 'member-without-bio',
            profile: makeReviewerProfile({ bio: null }),
            expectBioSpeakable: false,
          },
          {
            label: 'expert-with-bio',
            profile: makeReviewerProfile({
              slug: 'rtings',
              displayName: 'RTINGS.com',
              profileKind: 'external_expert',
              bio: 'Independent lab testing.',
              expertSource: {
                id: 'src-rtings',
                slug: 'rtings',
                name: 'RTINGS.com',
                domain: 'rtings.com',
                sourceKind: 'lab_benchmark',
                citationCount: 42,
                labWeightMultiplier: 1.2,
                categoryCount: 4,
              },
            }),
            expectBioSpeakable: true,
          },
          {
            label: 'member-long-unbroken-name',
            profile: makeReviewerProfile({
              slug: 'long-unbroken-reviewer',
              displayName:
                'UnbrokenReviewerHandleWithoutSpacesForMobileBreadcrumbWrappingVerificationCheck1234567890123456789012345678901234567890',
              bio: 'Long unbroken handle mobile wrap check.',
            }),
            expectBioSpeakable: true,
          },
          {
            label: 'expert-without-bio',
            profile: makeReviewerProfile({
              slug: 'rtings',
              displayName: 'RTINGS.com',
              profileKind: 'external_expert',
              bio: '   ',
              expertSource: {
                id: 'src-rtings',
                slug: 'rtings',
                name: 'RTINGS.com',
                domain: 'rtings.com',
                sourceKind: 'lab_benchmark',
                citationCount: 42,
                labWeightMultiplier: 1.2,
                categoryCount: 4,
              },
            }),
            expectBioSpeakable: false,
          },
        ];

        for (const testCase of reviewerCases) {
          mockReviewer = testCase.profile;
          const ssrHtml = renderToStaticMarkup(
            await reviewerMod.default({
              params: Promise.resolve({
                locale,
                slug: testCase.profile.slug,
              }),
            })
          );
          const ssrScripts = extractJsonLdScripts(ssrHtml);
          assert.equal(ssrScripts.length, 1);
          const graph = ssrScripts[0]!['@graph'] as Array<
            Record<string, unknown>
          >;
          const profilePage = graph.find((n) => n['@type'] === 'ProfilePage')!;
          assert.deepEqual(profilePage.speakable, {
            '@type': 'SpeakableSpecification',
            cssSelector: testCase.expectBioSpeakable
              ? ['h1', '[data-speakable="reviewer-bio"]']
              : ['h1'],
          });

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
                  profile: testCase.profile,
                  claimEnabled: false,
                  homeLabel: navHome,
                })
              )
            )
          );

          for (const [viewName, html] of [
            ['SSR facade', ssrHtml],
            ['Client view', clientHtml],
          ] as const) {
            const nav = extractBreadcrumbNav(
              html,
              `/reviewers/${testCase.profile.slug} ${testCase.label} ${viewName} (${locale})`
            );
            assert.ok(
              nav.includes(`aria-label="${EXPECTED_BREADCRUMB_ARIA[locale]}"`)
            );
            assert.ok(nav.includes('href="/"'));
            assert.ok(nav.includes(`>${navHome}<`));
            assert.ok(nav.includes('aria-current="page"'));
            assert.ok(nav.includes(`>${testCase.profile.displayName}<`));
            assert.ok(
              nav.includes('min-h-[44px]') &&
                nav.includes('sm:min-h-[24px]') &&
                nav.includes('lg:min-h-0') &&
                nav.includes('[@media(pointer:coarse)]:min-h-[44px]'),
              `${testCase.label} ${viewName}: breadcrumb Home link must keep 3-tier 44px/24px/0px targets plus coarse-pointer 44px`
            );
            const leafMatch = nav.match(/<li\b[^>]*aria-current="page"[^>]*>/);
            assert.ok(
              leafMatch,
              `${testCase.label} ${viewName}: breadcrumb leaf <li> must exist`
            );
            assert.ok(
              leafMatch[0].includes('min-w-0') &&
                leafMatch[0].includes('max-w-full') &&
                leafMatch[0].includes('wrap-anywhere') &&
                !leafMatch[0].includes('break-words'),
              `${testCase.label} ${viewName}: breadcrumb leaf <li> must wrap long unbroken reviewer names cleanly without break-words cascade override`
            );
            assert.equal(
              html.includes('data-speakable="reviewer-bio"'),
              testCase.expectBioSpeakable,
              `${testCase.label} ${viewName}: data-speakable="reviewer-bio" presence must match JSON-LD speakable`
            );
          }

          // BreadcrumbList JSON-LD parity with visible breadcrumb
          const bcNode = graph.find((n) => n['@type'] === 'BreadcrumbList')!;
          assert.deepEqual(bcNode.itemListElement, [
            {
              '@type': 'ListItem',
              position: 1,
              name: navHome,
              item: SITE_URL,
            },
            {
              '@type': 'ListItem',
              position: 2,
              name: testCase.profile.displayName,
              item: `${SITE_URL}/reviewers/${testCase.profile.slug}`,
            },
          ]);
        }
      }
    } finally {
      mod._load = origLoad;
    }
  });

  it('enforces >= 44px mobile / coarse-pointer touch targets and 24px tablet breadcrumb targets in CSS Modules and clean ASCII hygiene', () => {
    const requestsCss = readFileSync(
      join(webSrcDir, 'components/requests/ReviewRequests.module.css'),
      'utf8'
    );
    const rewardsCss = readFileSync(
      join(webSrcDir, 'components/rewards/RewardsHub.module.css'),
      'utf8'
    );

    assert.match(
      requestsCss,
      /\.breadcrumbLink\s*\{[^}]*min-height:\s*24px;/s,
      'ReviewRequests.module.css must set 24px tablet min-height on .breadcrumbLink'
    );
    const reqTouchBlocks = extractBalancedMediaBlocks(
      requestsCss,
      /@media\s*\(max-width:\s*639px\)\s*,\s*\(pointer:\s*coarse\)\s*\{/g
    );
    assert.ok(
      reqTouchBlocks.length >= 1,
      'ReviewRequests.module.css must define @media (max-width: 639px), (pointer: coarse)'
    );
    const reqTouchCss = reqTouchBlocks.join('\n');
    for (const selector of [
      '.segTab',
      '.btn',
      '.btnSm',
      '.authorLink',
      '.respondentName',
      '.breadcrumbLink',
    ]) {
      assert.ok(
        reqTouchCss.includes(selector),
        `ReviewRequests.module.css mobile/coarse block must target ${selector}`
      );
    }
    assert.match(reqTouchCss, /min-height:\s*44px;/);

    assert.match(
      rewardsCss,
      /\.breadcrumbLink\s*\{[^}]*min-height:\s*24px;/s,
      'RewardsHub.module.css must set 24px tablet min-height on .breadcrumbLink'
    );
    const rewTouchBlocks = extractBalancedMediaBlocks(
      rewardsCss,
      /@media\s*\(max-width:\s*639px\)\s*,\s*\(pointer:\s*coarse\)\s*\{/g
    );
    assert.ok(
      rewTouchBlocks.length >= 1,
      'RewardsHub.module.css must define @media (max-width: 639px), (pointer: coarse)'
    );
    const rewTouchCss = rewTouchBlocks.join('\n');
    assert.ok(rewTouchCss.includes('.btn'));
    assert.ok(rewTouchCss.includes('.breadcrumbLink'));
    assert.match(rewTouchCss, /min-height:\s*44px;/);

    const scopedFiles = [
      'app/[locale]/requests/page.tsx',
      'components/requests/ReviewRequestsClient.tsx',
      'components/requests/ReviewRequests.module.css',
      'app/[locale]/rewards/page.tsx',
      'components/rewards/RewardsHubClient.tsx',
      'components/rewards/RewardsHub.module.css',
      'app/[locale]/reviewers/[slug]/page.tsx',
      'components/reviewers/ReviewerProfileClient.tsx',
      'lib/seo.ts',
    ];
    for (const rel of scopedFiles) {
      const src = readFileSync(join(webSrcDir, rel), 'utf8');
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        `${rel} must contain zero em-dashes or en-dashes`
      );
    }
  });
});
