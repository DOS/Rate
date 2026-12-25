import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator } from 'next-intl';
import type { PublicBusinessProfile } from '@/lib/business-directory';
import type { PublicReviewerProfile } from '@/lib/reviewer-profiles-shared';
import {
  SHARE_IMAGE,
  SITE_URL,
  buildReviewerProfileJsonLd,
  buildRobotsMetadata,
  sanitizeExternalDomainUrl,
  sanitizePublicHttpsUrl,
  serializeJsonLd,
} from '@/lib/seo';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';

const testDir = dirname(fileURLToPath(import.meta.url));
const localeDir = join(testDir, '..');

const LOCALES = ['vi', 'en'] as const;
type Locale = (typeof LOCALES)[number];

const MESSAGES_BY_LOCALE: Record<Locale, Record<string, unknown>> = {
  vi: viMessages as unknown as Record<string, unknown>,
  en: enMessages as unknown as Record<string, unknown>,
};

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

function assertCleanGraph(
  doc: Record<string, unknown>,
  label: string
): Array<Record<string, unknown>> {
  assert.equal(
    doc['@context'],
    'https://schema.org',
    `${label}: root @context must be https://schema.org`
  );
  const graph = doc['@graph'];
  assert.ok(Array.isArray(graph), `${label}: @graph must be an array`);
  for (const node of graph) {
    assert.ok(
      node && typeof node === 'object',
      `${label}: @graph entry must be an object`
    );
    assert.equal(
      '@context' in (node as Record<string, unknown>),
      false,
      `${label}: @graph node must not declare nested @context`
    );
  }
  assert.equal(
    JSON.stringify(doc).includes('/10'),
    false,
    `${label}: JSON-LD must not contain /10 ratings`
  );
  return graph as Array<Record<string, unknown>>;
}

function makePublicBusiness(
  slug: string,
  name: string,
  overrides: Partial<PublicBusinessProfile> = {}
): PublicBusinessProfile {
  return {
    id: `biz-${slug}`,
    slug,
    name,
    legal_name: null,
    primary_type: 'seller',
    business_roles: ['seller'],
    verification_status: 'verified',
    country_code: 'VN',
    primary_domain: `${slug}.vn`,
    additional_domains: [],
    website_url: `https://${slug}.vn`,
    logo_url: null,
    description: null,
    verified_at: '2026-12-01T00:00:00Z',
    domain_verified_at: '2026-12-01T00:00:00Z',
    approved_listing_count: 12,
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function makeReviewerProfile(
  overrides: Partial<PublicReviewerProfile> = {}
): PublicReviewerProfile {
  return {
    id: 'rev-1',
    slug: 'rtings',
    displayName: 'RTINGS.com',
    avatarUrl: 'https://cdn.rtings.com/assets/logo.png',
    bio: 'Independent hardware testing laboratory.',
    profileKind: 'external_expert',
    identityLevel: 0,
    identityLevelKey: 'unverified',
    trustXp: 0,
    level: 1,
    rankTier: 'bronze',
    rankProgress: {
      tier: 'bronze',
      nextTier: 'silver',
      level: 1,
      nextLevel: 2,
      trustXp: 0,
      currentThreshold: 0,
      nextThreshold: 100,
      xpToNext: 100,
      percentage: 0,
    },
    reviewWeightVerified: 1,
    reviewWeightStandard: 1,
    createdAt: '2026-12-01T00:00:00Z',
    memberStats: {
      realReviews: 0,
      verifiedOrders: 0,
      helpfulVotes: 0,
      extensionPrices: 0,
    },
    xpBreakdown: {
      verifiedReviews: 0,
      extensionPrices: 0,
      helpfulVotes: 0,
      spamReports: 0,
    },
    achievements: [],
    recentReviews: [],
    expertSource: {
      id: 'src-1',
      slug: 'rtings',
      name: 'RTINGS.com',
      domain: 'rtings.com',
      sourceKind: 'lab_benchmark',
      citationCount: 42,
      labWeightMultiplier: 2,
      categoryCount: 6,
    },
    recentExpertScores: [
      {
        id: 'score-1',
        targetTitle: 'Sony WH-1000XM5',
        targetHref: '/earbuds/sony-wh-1000xm5',
        sourceUrl: 'https://rtings.com/headphones/reviews/sony/wh-1000xm5',
        sourceDomain: 'rtings.com',
        score10: 8.6,
        testedVariantNote: null,
        publishedAt: '2026-11-10T00:00:00Z',
      },
    ],
    ...overrides,
  };
}

describe('E-E-A-T & social card SEO parity (DOS/Rate#3778)', () => {
  it('contains zero em-dashes, en-dashes, or locale-prefixed canonicals in /businesses and /reviewers/[slug]', () => {
    for (const rel of ['businesses/page.tsx', 'reviewers/[slug]/page.tsx']) {
      const src = readFileSync(join(localeDir, rel), 'utf8');
      assert.equal(
        /[\u2013\u2014]/.test(src),
        false,
        `${rel} must contain zero em-dashes or en-dashes`
      );
      assert.equal(
        /(?:SITE_URL|rate\.vn)\}?\/(?:en|cs|\$\{[^}]*locale[^}]*\})\//i.test(
          src
        ),
        false,
        `${rel} must not emit locale-prefixed canonical URLs`
      );
    }
  });

  it('hardens sanitizePublicHttpsUrl, sanitizeExternalDomainUrl, and buildReviewerProfileJsonLd against hostile inputs', () => {
    assert.equal(
      sanitizePublicHttpsUrl('https://cdn.example.com/avatar.png'),
      'https://cdn.example.com/avatar.png'
    );
    assert.equal(
      sanitizePublicHttpsUrl('https://rate.vn/img/rate-og.png'),
      'https://rate.vn/img/rate-og.png'
    );
    for (const badUrl of [
      'http://cdn.example.com/avatar.png',
      'javascript:alert(1)',
      'data:image/png;base64,AAAA',
      'https://localhost/avatar.png',
      'https://localhost.localdomain/avatar.png',
      'https://router.lan/avatar.png',
      'https://nas.home.arpa/avatar.png',
      'https://127.0.0.1/avatar.png',
      'https://10.0.0.1/avatar.png',
      'https://[::1]/avatar.png',
      'https://user:pass@cdn.example.com/avatar.png',
      'https://cdn.example.com:8443/avatar.png',
      'https://cdn.example.com/bad\nline.png',
      'https://cdn.example.com/\uD800.png',
      null,
      undefined,
      123,
    ]) {
      assert.equal(
        sanitizePublicHttpsUrl(badUrl),
        null,
        `sanitizePublicHttpsUrl must reject ${String(badUrl)}`
      );
    }

    assert.equal(
      sanitizeExternalDomainUrl('RTINGS.com'),
      'https://rtings.com/'
    );
    assert.equal(
      sanitizeExternalDomainUrl('www.gsmarena.com'),
      'https://www.gsmarena.com/'
    );
    for (const badDomain of [
      'rate.vn',
      'sub.rate.vn',
      'localhost',
      'localhost.localdomain',
      'host.localdomain',
      'router.lan',
      'nas.home.arpa',
      'internal.local',
      '127.0.0.1',
      'https://rtings.com',
      'rtings.com/path',
      'rtings.com:443',
      'user@rtings.com',
      'evil\n.com',
      '\uD800.com',
      '',
      null,
    ]) {
      assert.equal(
        sanitizeExternalDomainUrl(badDomain),
        null,
        `sanitizeExternalDomainUrl must reject ${String(badDomain)}`
      );
    }

    // Throwing getters, prototype pollution, and XSS payloads never throw or leak.
    const hostileInput = Object.create({
      expertSourceDomain: 'inherited.example.com',
      avatarUrl: 'https://inherited.example.com/a.png',
      createdAt: '2026-12-01T00:00:00Z',
      citationCount: 99,
      realReviews: 88,
      helpfulVotes: 77,
    }) as Record<string, unknown>;
    hostileInput.slug = 'safe-expert';
    hostileInput.locale = 'en';
    hostileInput.displayName = '</script><script>alert(1)</script> Expert';
    hostileInput.profileKind = 'external_expert';
    hostileInput.hasExpertSource = true;
    Object.defineProperty(hostileInput, 'bio', {
      enumerable: true,
      get() {
        throw new Error('boom-bio');
      },
    });
    const doc = buildReviewerProfileJsonLd(hostileInput as never);
    const graph = assertCleanGraph(doc, 'hostile buildReviewerProfileJsonLd');
    const hostilePage = graph.find((n) => n['@type'] === 'ProfilePage');
    assert.ok(hostilePage);
    assert.equal('dateCreated' in hostilePage, false);
    const orgNode = graph.find((n) => n['@type'] === 'Organization');
    assert.ok(orgNode);
    assert.equal(orgNode.identifier, 'safe-expert');
    assert.equal('sameAs' in orgNode, false);
    assert.equal('image' in orgNode, false);
    assert.equal('description' in orgNode, false);
    assert.equal('interactionStatistic' in orgNode, false);
    const serialized = serializeJsonLd(doc);
    assert.equal(serialized.includes('</script>'), false);

    // Single-dot, prototype-key, PII email-like, control-char, and lone-surrogate slugs must never emit identifier or bogus canonical
    for (const badSlug of [
      '.',
      '__proto__',
      'constructor',
      'prototype',
      'user@example.com',
      'bad\nslug',
      'bad\u200Bslug',
      '\uD800slug',
    ]) {
      const badSlugDoc = buildReviewerProfileJsonLd({
        slug: badSlug,
        locale: 'en',
        displayName: 'Bad Slug',
        profileKind: 'rate_member',
      });
      const badSlugGraph = assertCleanGraph(
        badSlugDoc,
        `bad slug reviewer (${JSON.stringify(badSlug)})`
      );
      const badSlugPage = badSlugGraph.find(
        (n) => n['@type'] === 'ProfilePage'
      );
      const badSlugEntity = badSlugGraph.find((n) => n['@type'] === 'Person');
      assert.ok(badSlugPage);
      assert.ok(badSlugEntity);
      assert.equal(badSlugPage.url, SITE_URL);
      assert.equal('identifier' in badSlugEntity, false);
      assert.equal(
        badSlugGraph.some((n) => n['@type'] === 'BreadcrumbList'),
        false
      );
    }

    // Invalid ISO dates and invalid interaction counts (NaN, Infinity, <= 0, float, strings) must be omitted
    const badStatsDoc = buildReviewerProfileJsonLd({
      slug: 'invalid-stats-user',
      locale: 'cs',
      displayName: 'Invalid Stats',
      profileKind: 'rate_member',
      createdAt: '2026-02-30T00:00:00Z',
      realReviews: Number.NaN,
      helpfulVotes: Number.POSITIVE_INFINITY,
    });
    const badStatsGraph = assertCleanGraph(
      badStatsDoc,
      'invalid stats reviewer'
    );
    assert.equal('dateCreated' in badStatsGraph[1]!, false);
    assert.equal('interactionStatistic' in badStatsGraph[2]!, false);

    for (const badCount of [
      0,
      -0,
      -5,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER,
      '10' as unknown as number,
    ]) {
      const d = buildReviewerProfileJsonLd({
        slug: 'bad-count-user',
        displayName: 'Bad Count',
        profileKind: 'rate_member',
        realReviews: badCount,
        helpfulVotes: badCount,
      });
      const g = assertCleanGraph(d, `bad count ${String(badCount)}`);
      const entity = g.find((n) => n['@type'] === 'Person')!;
      assert.equal('interactionStatistic' in entity, false);
    }

    for (const badDate of [
      '1970-01-01T00:00:00.000Z',
      '2099-01-01T00:00:00Z',
      '2026-02-29T00:00:00Z',
      'not-a-date',
      '2026-12-01T00:00:00',
      '2026-12-01T00:00:00Z\n',
      '2026-12-01T00:00:00Z\uD800',
    ]) {
      const d = buildReviewerProfileJsonLd({
        slug: 'bad-date-user',
        displayName: 'Bad Date',
        profileKind: 'rate_member',
        createdAt: badDate,
      });
      const g = assertCleanGraph(d, `bad date ${JSON.stringify(badDate)}`);
      const page = g.find((n) => n['@type'] === 'ProfilePage')!;
      assert.equal('dateCreated' in page, false);
    }
  });

  it('validates /businesses Twitter parity and unified CollectionPage + Summary ItemList JSON-LD', async () => {
    let mockBusinesses: PublicBusinessProfile[] = [];
    let mockReviewer: PublicReviewerProfile | null = null;

    const mod = Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = mod._load;

    mod._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req.endsWith('.css') || req.endsWith('.scss')) return {};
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
      if (
        req === '@/components/business/BusinessDirectoryView' ||
        req === '@/components/reviewers/ReviewerProfileClient'
      ) {
        return {
          __esModule: true,
          default: () => null,
        };
      }
      if (req === '@/server/rate') {
        return {
          getCachedPopulatedCategorySlugs: async () => ['smartphones'],
        };
      }
      if (req === '@/server/rate/businesses') {
        return {
          listPublicBusinesses: async () => ({
            businesses: mockBusinesses,
            total: mockBusinesses.length,
          }),
        };
      }
      if (req === '@/server/rate/reviewer-profiles') {
        return {
          getPublicReviewerProfile: async () => mockReviewer,
          isExpertClaimEnabled: async () => false,
          isValidReviewerSlug: (slug: string) =>
            typeof slug === 'string' &&
            /^[a-z0-9][a-z0-9._-]{0,63}$/.test(slug),
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const [businessesMod, reviewerMod] = await Promise.all([
        import('../businesses/page'),
        import('../reviewers/[slug]/page'),
      ]);

      // 1. /businesses metadata across vi/en/cs
      for (const locale of LOCALES) {
        const meta = await businessesMod.generateMetadata({
          params: Promise.resolve({ locale }),
        });
        assert.equal(meta.alternates?.canonical, `${SITE_URL}/businesses`);
        assert.equal(meta.alternates?.languages, undefined);
        assert.equal('languages' in (meta.alternates ?? {}), false);
        assert.deepEqual(meta.robots, buildRobotsMetadata());
        const og = meta.openGraph as Record<string, unknown>;
        const tw = meta.twitter as Record<string, unknown>;
        assert.equal(og.url, `${SITE_URL}/businesses`);
        assert.equal(og.title, meta.title);
        assert.equal(og.description, meta.description);
        assert.equal(tw.card, 'summary_large_image');
        assert.equal(tw.site, '@rate_vn');
        assert.equal(tw.title, og.title);
        assert.equal(tw.description, og.description);
        assert.deepEqual(tw.images, [SHARE_IMAGE]);
        assert.deepEqual(tw.images, og.images);
      }

      // 2. /businesses populated @graph (capped at 15, deduplicates and filters invalid slugs)
      mockBusinesses = [
        makePublicBusiness('cellphones-com-vn', 'CellphoneS'),
        makePublicBusiness('cellphones-com-vn', 'CellphoneS Duplicate'),
        makePublicBusiness('../evil-slug', 'Hostile Business'),
        makePublicBusiness('__proto__', 'Proto Business'),
        ...Array.from({ length: 18 }, (_, i) =>
          makePublicBusiness(`verified-biz-${i + 1}`, `Verified Biz ${i + 1}`)
        ),
      ];
      const populatedBizHtml = renderToStaticMarkup(
        await businessesMod.default({
          params: Promise.resolve({ locale: 'en' }),
        })
      );
      const bizScripts = extractJsonLdScripts(populatedBizHtml);
      assert.equal(bizScripts.length, 1);
      const bizGraph = assertCleanGraph(
        bizScripts[0]!,
        '/businesses populated'
      );
      assert.equal(bizGraph.length, 3);

      const bizBreadcrumb = bizGraph[0]!;
      assert.equal(bizBreadcrumb['@type'], 'BreadcrumbList');
      assert.deepEqual(bizBreadcrumb.itemListElement, [
        { '@type': 'ListItem', position: 1, name: 'Home', item: SITE_URL },
        {
          '@type': 'ListItem',
          position: 2,
          name: 'Business Directory',
          item: `${SITE_URL}/businesses`,
        },
      ]);

      const bizCollection = bizGraph[1]!;
      assert.equal(bizCollection['@type'], 'CollectionPage');
      assert.equal(bizCollection['@id'], `${SITE_URL}/businesses#webpage`);
      assert.equal(bizCollection.url, `${SITE_URL}/businesses`);
      assert.equal(bizCollection.inLanguage, 'en');
      assert.deepEqual(bizCollection.isPartOf, {
        '@type': 'WebSite',
        '@id': `${SITE_URL}/#website`,
        name: 'Rate',
        url: SITE_URL,
      });
      assert.deepEqual(bizCollection.publisher, {
        '@type': 'Organization',
        '@id': `${SITE_URL}/#organization`,
        name: 'Rate',
        url: SITE_URL,
      });
      assert.deepEqual(bizCollection.mainEntity, {
        '@id': `${SITE_URL}/businesses#itemlist`,
      });

      const bizItemList = bizGraph[2]!;
      assert.equal(bizItemList['@type'], 'ItemList');
      assert.equal(bizItemList['@id'], `${SITE_URL}/businesses#itemlist`);
      const bizElements = bizItemList.itemListElement as Array<
        Record<string, unknown>
      >;
      assert.equal(bizElements.length, 15);
      assert.equal(bizItemList.numberOfItems, 15);
      assert.equal(bizElements[0]!.name, 'CellphoneS');
      assert.equal(
        bizElements[0]!.url,
        `${SITE_URL}/businesses/cellphones-com-vn`
      );
      for (let i = 0; i < bizElements.length; i += 1) {
        const entry = bizElements[i]!;
        assert.equal(entry['@type'], 'ListItem');
        assert.equal(entry.position, i + 1);
        assert.equal(
          'item' in entry,
          false,
          '#1059 Summary ItemList must not embed ListItem.item'
        );
        assert.ok(
          String(entry.url).startsWith(`${SITE_URL}/businesses/`),
          'Business ItemList url must stay on https://rate.vn/businesses/*'
        );
      }

      // 3. /businesses empty @graph omits ItemList and mainEntity
      mockBusinesses = [];
      const emptyBizHtml = renderToStaticMarkup(
        await businessesMod.default({
          params: Promise.resolve({ locale: 'vi' }),
        })
      );
      const emptyBizScripts = extractJsonLdScripts(emptyBizHtml);
      assert.equal(emptyBizScripts.length, 1);
      const emptyBizGraph = assertCleanGraph(
        emptyBizScripts[0]!,
        '/businesses empty'
      );
      assert.equal(emptyBizGraph.length, 2);
      assert.equal(emptyBizGraph[0]!['@type'], 'BreadcrumbList');
      assert.equal(emptyBizGraph[1]!['@type'], 'CollectionPage');
      assert.equal(emptyBizGraph[1]!.inLanguage, 'vi');
      assert.equal('mainEntity' in emptyBizGraph[1]!, false);

      // 4. /reviewers/[slug] external expert publication (Organization) across vi/en/cs
      mockReviewer = makeReviewerProfile();
      for (const locale of LOCALES) {
        const meta = await reviewerMod.generateMetadata({
          params: Promise.resolve({ locale, slug: 'rtings' }),
        });
        const expectedCanonical = `${SITE_URL}/reviewers/rtings`;
        assert.equal(meta.alternates?.canonical, expectedCanonical);
        assert.equal(meta.alternates?.languages, undefined);
        assert.equal('languages' in (meta.alternates ?? {}), false);
        assert.deepEqual(meta.robots, buildRobotsMetadata());
        const og = meta.openGraph as Record<string, unknown>;
        const tw = meta.twitter as Record<string, unknown>;
        assert.equal(og.url, expectedCanonical);
        assert.equal(og.type, 'website');
        assert.equal(og.title, meta.title);
        assert.equal(og.description, meta.description);
        assert.deepEqual(og.images, [
          { url: 'https://cdn.rtings.com/assets/logo.png', alt: 'RTINGS.com' },
        ]);
        assert.equal(tw.card, 'summary_large_image');
        assert.equal(tw.site, '@rate_vn');
        assert.equal(tw.title, og.title);
        assert.equal(tw.description, og.description);
        assert.deepEqual(tw.images, og.images);

        const html = renderToStaticMarkup(
          await reviewerMod.default({
            params: Promise.resolve({ locale, slug: 'rtings' }),
          })
        );
        const scripts = extractJsonLdScripts(html);
        assert.equal(scripts.length, 1);
        const graph = assertCleanGraph(
          scripts[0]!,
          `/reviewers/rtings (${locale})`
        );
        assert.equal(graph.length, 3);
        const bc = graph[0]!;
        assert.equal(bc['@type'], 'BreadcrumbList');
        const bcItems = bc.itemListElement as Array<Record<string, unknown>>;
        assert.equal(bcItems.length, 2);
        assert.equal(bcItems[0]!.item, SITE_URL);
        assert.equal(bcItems[1]!.name, 'RTINGS.com');
        assert.equal(bcItems[1]!.item, expectedCanonical);

        const profilePage = graph[1]!;
        assert.equal(profilePage['@type'], 'ProfilePage');
        assert.equal(profilePage['@id'], `${expectedCanonical}#webpage`);
        assert.equal(profilePage.url, expectedCanonical);
        assert.equal(profilePage.name, meta.title);
        assert.equal(profilePage.description, meta.description);
        assert.equal(profilePage.inLanguage, locale);
        assert.equal(profilePage.dateCreated, '2026-12-01T00:00:00.000Z');
        assert.deepEqual(profilePage.isPartOf, {
          '@type': 'WebSite',
          '@id': `${SITE_URL}/#website`,
          name: 'Rate',
          url: SITE_URL,
        });
        assert.deepEqual(profilePage.publisher, {
          '@type': 'Organization',
          '@id': `${SITE_URL}/#organization`,
          name: 'Rate',
          url: SITE_URL,
        });
        assert.deepEqual(profilePage.mainEntity, {
          '@id': `${expectedCanonical}#entity`,
        });

        const orgEntity = graph[2]!;
        assert.equal(orgEntity['@type'], 'Organization');
        assert.equal(orgEntity['@id'], `${expectedCanonical}#entity`);
        assert.equal(orgEntity.identifier, 'rtings');
        assert.equal(orgEntity.name, 'RTINGS.com');
        assert.equal(orgEntity.url, expectedCanonical);
        assert.equal(orgEntity.logo, 'https://cdn.rtings.com/assets/logo.png');
        assert.equal(orgEntity.image, 'https://cdn.rtings.com/assets/logo.png');
        assert.deepEqual(orgEntity.sameAs, ['https://rtings.com/']);
        assert.deepEqual(orgEntity.interactionStatistic, [
          {
            '@type': 'InteractionCounter',
            interactionType: 'https://schema.org/WriteAction',
            userInteractionCount: 42,
          },
        ]);
        assert.equal('email' in orgEntity, false);
      }

      // 5. /reviewers/[slug] rate_member (Person) with unsafe avatar falls back to SHARE_IMAGE
      mockReviewer = makeReviewerProfile({
        slug: 'minh-nguyen',
        displayName: 'Minh Nguyen',
        profileKind: 'rate_member',
        avatarUrl: 'http://insecure.example.com/avatar.jpg',
        bio: null,
        expertSource: null,
        recentExpertScores: [],
      });
      const memberMeta = await reviewerMod.generateMetadata({
        params: Promise.resolve({ locale: 'vi', slug: 'minh-nguyen' }),
      });
      const memberOg = memberMeta.openGraph as Record<string, unknown>;
      const memberTw = memberMeta.twitter as Record<string, unknown>;
      assert.equal(memberOg.type, 'profile');
      assert.deepEqual(memberOg.images, [SHARE_IMAGE]);
      assert.deepEqual(memberTw.images, [SHARE_IMAGE]);

      const memberHtml = renderToStaticMarkup(
        await reviewerMod.default({
          params: Promise.resolve({ locale: 'vi', slug: 'minh-nguyen' }),
        })
      );
      const memberScripts = extractJsonLdScripts(memberHtml);
      assert.equal(memberScripts.length, 1);
      const memberGraph = assertCleanGraph(
        memberScripts[0]!,
        '/reviewers/minh-nguyen'
      );
      const memberPage = memberGraph[1]!;
      assert.equal(memberPage.dateCreated, '2026-12-01T00:00:00.000Z');
      const personEntity = memberGraph[2]!;
      assert.equal(personEntity['@type'], 'Person');
      assert.equal(
        personEntity['@id'],
        `${SITE_URL}/reviewers/minh-nguyen#entity`
      );
      assert.equal(personEntity.identifier, 'minh-nguyen');
      assert.equal(personEntity.name, 'Minh Nguyen');
      assert.equal('image' in personEntity, false);
      assert.equal('logo' in personEntity, false);
      assert.equal('sameAs' in personEntity, false);
      assert.equal('interactionStatistic' in personEntity, false);

      // 5a. Active rate_member emits authentic WriteAction + LikeAction interactionStatistic across vi/en/cs with zero PII
      mockReviewer = makeReviewerProfile({
        slug: 'lan-tran',
        displayName: 'Lan Tran',
        profileKind: 'rate_member',
        avatarUrl: 'https://cdn.example.com/lan.png',
        bio: 'Verified electronics buyer.',
        createdAt: '2026-11-15T08:30:00Z',
        memberStats: {
          realReviews: 14,
          verifiedOrders: 9,
          helpfulVotes: 37,
          extensionPrices: 22,
        },
        expertSource: null,
        recentExpertScores: [],
      });
      for (const locale of LOCALES) {
        const activeHtml = renderToStaticMarkup(
          await reviewerMod.default({
            params: Promise.resolve({ locale, slug: 'lan-tran' }),
          })
        );
        const activeGraph = assertCleanGraph(
          extractJsonLdScripts(activeHtml)[0]!,
          `/reviewers/lan-tran (${locale})`
        );
        const activePage = activeGraph[1]!;
        assert.equal(activePage.inLanguage, locale);
        assert.equal(activePage.dateCreated, '2026-11-15T08:30:00.000Z');
        const activePerson = activeGraph[2]!;
        assert.equal(activePerson['@type'], 'Person');
        assert.equal(activePerson.identifier, 'lan-tran');
        assert.deepEqual(activePerson.interactionStatistic, [
          {
            '@type': 'InteractionCounter',
            interactionType: 'https://schema.org/WriteAction',
            userInteractionCount: 14,
          },
          {
            '@type': 'InteractionCounter',
            interactionType: 'https://schema.org/LikeAction',
            userInteractionCount: 37,
          },
        ]);
        assert.equal('email' in activePerson, false);
        assert.equal('telephone' in activePerson, false);
      }

      // 5a2. Epoch fallback createdAt (1970-01-01) is omitted from ProfilePage.dateCreated
      mockReviewer = makeReviewerProfile({
        slug: 'epoch-fallback-lab',
        displayName: 'Epoch Lab',
        createdAt: new Date(0).toISOString(),
        expertSource: {
          id: 'src-epoch',
          slug: 'epoch-fallback-lab',
          name: 'Epoch Lab',
          domain: 'epochlab.example.com',
          sourceKind: 'lab_benchmark',
          citationCount: 0,
          labWeightMultiplier: 1.2,
          categoryCount: 1,
        },
        recentExpertScores: [],
      });
      const epochHtml = renderToStaticMarkup(
        await reviewerMod.default({
          params: Promise.resolve({ locale: 'en', slug: 'epoch-fallback-lab' }),
        })
      );
      const epochGraph = assertCleanGraph(
        extractJsonLdScripts(epochHtml)[0]!,
        '/reviewers/epoch-fallback-lab'
      );
      assert.equal('dateCreated' in epochGraph[1]!, false);
      assert.equal(epochGraph[2]!.identifier, 'epoch-fallback-lab');
      assert.equal('interactionStatistic' in epochGraph[2]!, false);

      // 5b. Expert with whitespace bio + hostile expertSource.domain uses domain-free copy (never invents .com)
      mockReviewer = makeReviewerProfile({
        slug: 'hostile-lab',
        displayName: 'Hostile Lab',
        bio: '   \n\t  ',
        expertSource: {
          id: 'src-hostile',
          slug: 'hostile-lab',
          name: 'Hostile Lab',
          domain: 'javascript:alert(1)',
          sourceKind: 'editorial_publication',
          citationCount: 5,
          labWeightMultiplier: 1,
          categoryCount: 1,
        },
      });
      const expectedHostileDesc =
        'Independent lab scores and expert reviews from Hostile Lab on Rate.';
      const hostileExpertMeta = await reviewerMod.generateMetadata({
        params: Promise.resolve({ locale: 'en', slug: 'hostile-lab' }),
      });
      assert.equal(hostileExpertMeta.description, expectedHostileDesc);
      assert.equal(
        (hostileExpertMeta.openGraph as Record<string, unknown>).description,
        expectedHostileDesc
      );
      assert.equal(
        (hostileExpertMeta.twitter as Record<string, unknown>).description,
        expectedHostileDesc
      );
      const hostileHtml = renderToStaticMarkup(
        await reviewerMod.default({
          params: Promise.resolve({ locale: 'en', slug: 'hostile-lab' }),
        })
      );
      const hostileGraph = assertCleanGraph(
        extractJsonLdScripts(hostileHtml)[0]!,
        '/reviewers/hostile-lab'
      );
      assert.equal(hostileGraph[1]!.description, expectedHostileDesc);
      assert.equal(hostileGraph[2]!['@type'], 'Organization');
      assert.equal('sameAs' in hostileGraph[2]!, false);

      // 5c. Expert publication stays Organization + website when expertSource lookup returns null
      for (const kind of ['external_expert', 'verified_expert'] as const) {
        mockReviewer = makeReviewerProfile({
          slug: 'degraded-lab',
          displayName: 'Degraded Lab',
          profileKind: kind,
          bio: null,
          expertSource: null,
          recentExpertScores: [],
        });
        const expectedDegradedDesc =
          'Independent lab scores and expert reviews from Degraded Lab on Rate.';
        const degradedMeta = await reviewerMod.generateMetadata({
          params: Promise.resolve({ locale: 'en', slug: 'degraded-lab' }),
        });
        const degradedOg = degradedMeta.openGraph as Record<string, unknown>;
        assert.equal(degradedOg.type, 'website');
        assert.equal(degradedMeta.description, expectedDegradedDesc);
        assert.equal(degradedOg.description, expectedDegradedDesc);

        const degradedHtml = renderToStaticMarkup(
          await reviewerMod.default({
            params: Promise.resolve({ locale: 'en', slug: 'degraded-lab' }),
          })
        );
        const degradedGraph = assertCleanGraph(
          extractJsonLdScripts(degradedHtml)[0]!,
          `/reviewers/degraded-lab (${kind})`
        );
        assert.equal(degradedGraph[1]!.description, expectedDegradedDesc);
        assert.equal(degradedGraph[2]!['@type'], 'Organization');
        assert.equal('sameAs' in degradedGraph[2]!, false);
      }

      // 6. Invalid slug or missing profile stays noindex/nofollow
      mockReviewer = null;
      const missingMeta = await reviewerMod.generateMetadata({
        params: Promise.resolve({ locale: 'en', slug: 'nonexistent-user' }),
      });
      assert.deepEqual(missingMeta.robots, { index: false, follow: false });
      assert.equal(missingMeta.openGraph, undefined);
      assert.equal(missingMeta.twitter, undefined);

      const invalidMeta = await reviewerMod.generateMetadata({
        params: Promise.resolve({ locale: 'en', slug: '../evil' }),
      });
      assert.deepEqual(invalidMeta.robots, { index: false, follow: false });
    } finally {
      mod._load = origLoad;
    }
  });
});
