import assert from 'node:assert/strict';
import Module from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { Metadata } from 'next';
import { createTranslator } from 'next-intl';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import { resetRateClientForTests } from '@/lib/rate-api';
import {
  EXPERT_SOURCE_SITEMAP_SELECT,
  REVIEWER_PROFILE_SITEMAP_SELECT,
  REVIEWER_SITEMAP_MAX_ENTRIES,
  listPublicReviewerSitemapRows,
  resetReviewerProfilesTestOverrides,
  setReviewerProfilesTestOverrides,
} from '@/server/rate/reviewer-profiles';
import sitemap from '../sitemap';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';

const WEB_ROOT = join(import.meta.dirname, '..', '..', '..');

type SupportedLocale = 'vi' | 'en';

function messagesForLocale(locale: string) {
  if (locale === 'en') return enMessages;
  return viMessages;
}

interface MockPagedTable {
  rows?: readonly unknown[];
  error?: unknown;
  throwOnQuery?: boolean;
}

function createMockReviewerClient(opts: {
  profiles?: MockPagedTable;
  sources?: MockPagedTable;
}) {
  const queriedTables: string[] = [];
  const selectArgs: Array<{ table: string; cols: string }> = [];
  const eqFilters: Array<{ table: string; col: string; val: unknown }> = [];
  const ranges: Array<{ table: string; from: number; to: number }> = [];

  const client = {
    from(table: string) {
      queriedTables.push(table);
      const spec =
        table === 'reviewer_profiles'
          ? opts.profiles
          : table === 'expert_sources'
            ? opts.sources
            : undefined;

      return {
        select(cols: string) {
          selectArgs.push({ table, cols });
          const builder = {
            eq(col: string, val: unknown) {
              eqFilters.push({ table, col, val });
              return builder;
            },
            order() {
              return builder;
            },
            async range(from: number, to: number) {
              ranges.push({ table, from, to });
              if (spec?.throwOnQuery) {
                throw new Error(`simulated ${table} query error`);
              }
              if (spec?.error) {
                return { data: null, error: spec.error };
              }
              const allRows = spec?.rows ?? [];
              if (Array.isArray(allRows) && allRows.length > 100_000) {
                return { data: allRows, error: null };
              }
              return {
                data: allRows.slice(from, to + 1),
                error: null,
              };
            },
          };
          return builder;
        },
      };
    },
  };

  return { client, queriedTables, selectArgs, eqFilters, ranges };
}

const OFFLINE_SUPABASE_ENV_KEYS = [
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'SUPABASE_URL',
  'SUPABASE_ANON_KEY',
] as const;

async function withUnconfiguredSupabaseEnv<T>(
  fn: () => Promise<T>
): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const key of OFFLINE_SUPABASE_ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  resetRateClientForTests();
  try {
    return await fn();
  } finally {
    for (const key of OFFLINE_SUPABASE_ENV_KEYS) {
      const prev = saved.get(key);
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
    resetRateClientForTests();
  }
}

describe('Public reviewer sitemap rows and entries (DOS/Rate#4029)', () => {
  it('queries public reviewer_profiles and active expert_sources with strict privacy projection and deduplication', async () => {
    assert.equal(REVIEWER_PROFILE_SITEMAP_SELECT, 'slug, created_at');
    assert.equal(EXPERT_SOURCE_SITEMAP_SELECT, 'slug');
    assert.equal(REVIEWER_PROFILE_SITEMAP_SELECT.includes('user_id'), false);
    assert.equal(
      REVIEWER_PROFILE_SITEMAP_SELECT.includes('reviewer_profile_bindings'),
      false
    );

    const mock = createMockReviewerClient({
      profiles: {
        rows: [
          {
            slug: 'minh-khoa',
            created_at: '2026-11-12T08:00:00.000Z',
            // Even if a rogue mock injects user_id, output must never leak it
            user_id: 'secret-user-uuid-123',
          },
          {
            slug: 'rtings',
            created_at: '2026-10-01T00:00:00.000Z',
          },
          {
            slug: 'minh-khoa',
            created_at: '2026-09-01T00:00:00.000Z',
          },
          {
            slug: 'Invalid-Upper',
            created_at: '2026-11-01T00:00:00.000Z',
          },
          {
            slug: '../escape',
            created_at: '2026-11-01T00:00:00.000Z',
          },
          {
            slug: '__proto__',
            created_at: '2026-11-01T00:00:00.000Z',
          },
          {
            slug: 'constructor',
            created_at: '2026-11-01T00:00:00.000Z',
          },
          {
            slug: 'bad-\uD800-slug',
            created_at: '2026-11-01T00:00:00.000Z',
          },
          {
            slug: 'clean-no-date',
            created_at: 'bad\u0007control',
          },
        ],
      },
      sources: {
        rows: [
          { slug: 'rtings' },
          { slug: 'gsmarena' },
          { slug: 'notebookcheck' },
          { slug: 'gsmarena' },
          { slug: 'bad slug' },
          { slug: 'prototype' },
        ],
      },
    });

    const rows = await listPublicReviewerSitemapRows(50, {
      client: mock.client,
    });

    assert.deepEqual(rows, [
      { slug: 'minh-khoa', created_at: '2026-11-12T08:00:00.000Z' },
      { slug: 'rtings', created_at: '2026-10-01T00:00:00.000Z' },
      { slug: 'clean-no-date', created_at: null },
      { slug: 'gsmarena', created_at: null },
      { slug: 'notebookcheck', created_at: null },
    ]);

    // Strict privacy assertions
    assert.equal(
      mock.queriedTables.includes('reviewer_profile_bindings'),
      false
    );
    assert.deepEqual(mock.selectArgs, [
      { table: 'reviewer_profiles', cols: 'slug, created_at' },
      { table: 'expert_sources', cols: 'slug' },
    ]);
    for (const entry of mock.selectArgs) {
      assert.equal(entry.cols.includes('user_id'), false);
      assert.equal(entry.cols.includes('reviewer_profile_bindings'), false);
    }
    assert.deepEqual(mock.eqFilters, [
      { table: 'reviewer_profiles', col: 'is_public', val: true },
      { table: 'expert_sources', col: 'is_active', val: true },
    ]);
    assert.equal(JSON.stringify(rows).includes('secret-user-uuid-123'), false);
    for (const row of rows) {
      assert.deepEqual(Object.keys(row).sort(), ['created_at', 'slug']);
    }
  });

  it('paginates cleanly across pages and enforces row caps and edge limits', async () => {
    const profileRows = Array.from({ length: 1_050 }, (_, idx) => ({
      slug: `reviewer-${String(idx + 1).padStart(4, '0')}`,
      created_at: '2026-11-15T10:00:00.000Z',
    }));
    const sourceRows = [
      { slug: 'reviewer-0001' },
      { slug: 'rtings' },
      { slug: 'dxomark' },
    ];

    const fullMock = createMockReviewerClient({
      profiles: { rows: profileRows },
      sources: { rows: sourceRows },
    });
    const allRows = await listPublicReviewerSitemapRows(2_000, {
      client: fullMock.client,
    });
    assert.equal(allRows.length, 1_052);
    assert.deepEqual(
      fullMock.ranges.filter((r) => r.table === 'reviewer_profiles'),
      [
        { table: 'reviewer_profiles', from: 0, to: 999 },
        { table: 'reviewer_profiles', from: 1000, to: 1999 },
      ]
    );

    const cappedMock = createMockReviewerClient({
      profiles: { rows: profileRows.slice(0, 2) },
      sources: { rows: sourceRows },
    });
    const capped = await listPublicReviewerSitemapRows(3, {
      client: cappedMock.client,
    });
    assert.deepEqual(
      capped.map((r) => r.slug),
      ['reviewer-0001', 'reviewer-0002', 'rtings']
    );

    assert.deepEqual(
      await listPublicReviewerSitemapRows(0, { client: cappedMock.client }),
      []
    );
    assert.deepEqual(
      await listPublicReviewerSitemapRows(-0, { client: cappedMock.client }),
      []
    );
    assert.deepEqual(
      await listPublicReviewerSitemapRows(-5, { client: cappedMock.client }),
      []
    );
    assert.deepEqual(
      await listPublicReviewerSitemapRows(10, { client: null }),
      []
    );
    assert.equal(REVIEWER_SITEMAP_MAX_ENTRIES, 5_000);
  });

  it('fails open on missing schema, query errors, sparse arrays, and hostile rows', async () => {
    // Missing reviewer_profiles schema still returns active expert_sources
    const missingProfilesMock = createMockReviewerClient({
      profiles: {
        error: {
          code: 'PGRST205',
          message: 'Could not find the table rate.reviewer_profiles',
        },
      },
      sources: {
        rows: [{ slug: 'rtings' }, { slug: 'dxomark' }],
      },
    });
    const fallbackSources = await listPublicReviewerSitemapRows(100, {
      client: missingProfilesMock.client,
    });
    assert.deepEqual(fallbackSources, [
      { slug: 'rtings', created_at: null },
      { slug: 'dxomark', created_at: null },
    ]);

    // Both failing or throwing in an unconfigured env -> fail open to []
    await withUnconfiguredSupabaseEnv(async () => {
      const bothFailingMock = createMockReviewerClient({
        profiles: { throwOnQuery: true },
        sources: {
          error: { code: '42P01', message: 'relation does not exist' },
        },
      });
      assert.deepEqual(
        await listPublicReviewerSitemapRows(100, {
          client: bothFailingMock.client,
        }),
        []
      );
    });

    // Sparse array with hole watch + throwing getter + revoked Proxy
    const watch = createHoleWatch();
    const sparse = new Array(10_000_000);
    const throwingRow = {};
    Object.defineProperty(throwingRow, 'slug', {
      enumerable: true,
      get() {
        throw new Error('hostile getter');
      },
    });
    const { proxy: revokedRow, revoke } = Proxy.revocable(
      { slug: 'revoked-user', created_at: '2026-11-01T00:00:00.000Z' },
      {}
    );
    revoke();
    sparse[1] = throwingRow;
    sparse[2] = revokedRow;
    sparse[9_999_999] = {
      slug: 'safe-sparse-reviewer',
      created_at: '2026-11-20T00:00:00.000Z',
    };

    const sparseMock = createMockReviewerClient({
      profiles: { rows: watch.track(sparse) },
      sources: { rows: [] },
    });
    const sparseRows = await listPublicReviewerSitemapRows(10, {
      client: sparseMock.client,
    });
    assert.deepEqual(sparseRows, [
      { slug: 'safe-sparse-reviewer', created_at: '2026-11-20T00:00:00.000Z' },
    ]);
    watch.assertNoHoleScan();
  });

  it('emits canonical /reviewers/<slug> entries via sitemap() with valid lastModified, dedupe, and safety guards', async () => {
    const watch = createHoleWatch();
    const sparse = new Array(10_000_000);
    sparse[0] = {
      slug: 'minh-khoa',
      created_at: '2026-11-12T08:00:00.000Z',
    };
    sparse[1] = {
      slug: 'minh-khoa',
      created_at: '2026-12-01T00:00:00.000Z',
    };
    sparse[2] = {
      slug: 'rtings',
      created_at: null,
    };
    sparse[3] = {
      slug: 'epoch-zero-expert',
      created_at: '1970-01-01T00:00:00.000Z',
    };
    sparse[4] = {
      slug: 'Invalid-Slug',
      created_at: '2026-11-12T08:00:00.000Z',
    };
    sparse[5] = {
      slug: '../traversal',
      created_at: '2026-11-12T08:00:00.000Z',
    };
    sparse[6] = {
      slug: 'bad-\uD800-slug',
      created_at: '2026-11-12T08:00:00.000Z',
    };
    sparse[7] = {
      slug: 'future-dated-expert',
      created_at: '2099-01-01T00:00:00.000Z',
    };
    sparse[9_999_999] = {
      slug: 'dxomark',
      created_at: 'not-a-valid-date',
    };

    const mock = createMockReviewerClient({
      profiles: { rows: watch.track(sparse) },
      sources: {
        rows: [{ slug: 'rtings' }, { slug: 'gsmarena' }, { slug: 'bad slug' }],
      },
    });

    await withUnconfiguredSupabaseEnv(async () => {
      try {
        setReviewerProfilesTestOverrides({ publicClient: mock.client });
        const allEntries = await sitemap();
        watch.assertNoHoleScan();

        const entries = allEntries.filter((entry) =>
          entry.url.startsWith('https://rate.vn/reviewers/')
        );

        assert.equal(entries.length, 6);
        assert.equal(entries[0]!.url, 'https://rate.vn/reviewers/minh-khoa');
        assert.equal(entries[0]!.changeFrequency, 'weekly');
        assert.equal(entries[0]!.priority, 0.65);
        assert.equal(
          (entries[0]!.lastModified as Date).toISOString(),
          '2026-11-12T08:00:00.000Z'
        );

        assert.equal(entries[1]!.url, 'https://rate.vn/reviewers/rtings');
        assert.equal('lastModified' in entries[1]!, false);
        assert.equal(entries[1]!.changeFrequency, 'weekly');
        assert.equal(entries[1]!.priority, 0.65);

        assert.equal(
          entries[2]!.url,
          'https://rate.vn/reviewers/epoch-zero-expert'
        );
        assert.equal('lastModified' in entries[2]!, false);

        assert.equal(
          entries[3]!.url,
          'https://rate.vn/reviewers/future-dated-expert'
        );
        assert.equal('lastModified' in entries[3]!, false);

        assert.equal(entries[4]!.url, 'https://rate.vn/reviewers/dxomark');
        assert.equal('lastModified' in entries[4]!, false);

        assert.equal(entries[5]!.url, 'https://rate.vn/reviewers/gsmarena');
        assert.equal('lastModified' in entries[5]!, false);

        for (const entry of entries) {
          assert.equal(
            entry.url.startsWith('https://rate.vn/reviewers/'),
            true
          );
          assert.doesNotMatch(entry.url, /\/(?:vi|en|cs)\//i);
        }
      } finally {
        resetReviewerProfilesTestOverrides();
      }
    });
  });

  it('wires listPublicReviewerSitemapRows into default sitemap() and fails open on error', async () => {
    const mock = createMockReviewerClient({
      profiles: {
        rows: [
          {
            slug: 'verified-tech-reviewer',
            created_at: '2026-11-20T06:30:00.000Z',
          },
        ],
      },
      sources: {
        rows: [{ slug: 'rtings' }],
      },
    });

    await withUnconfiguredSupabaseEnv(async () => {
      try {
        setReviewerProfilesTestOverrides({ publicClient: mock.client });
        const entries = await sitemap();
        const reviewerEntries = entries.filter((entry) =>
          entry.url.startsWith('https://rate.vn/reviewers/')
        );
        assert.equal(reviewerEntries.length, 2);
        assert.equal(
          reviewerEntries[0]!.url,
          'https://rate.vn/reviewers/verified-tech-reviewer'
        );
        assert.equal(reviewerEntries[0]!.changeFrequency, 'weekly');
        assert.equal(reviewerEntries[0]!.priority, 0.65);
        assert.equal(
          (reviewerEntries[0]!.lastModified as Date).toISOString(),
          '2026-11-20T06:30:00.000Z'
        );
        assert.equal(
          reviewerEntries[1]!.url,
          'https://rate.vn/reviewers/rtings'
        );
        assert.equal('lastModified' in reviewerEntries[1]!, false);

        // Failing reviewer client in unconfigured env still returns static sitemap entries cleanly
        const failingMock = createMockReviewerClient({
          profiles: { throwOnQuery: true },
          sources: { throwOnQuery: true },
        });
        setReviewerProfilesTestOverrides({ publicClient: failingMock.client });
        const fallbackEntries = await sitemap();
        assert.ok(
          fallbackEntries.some((entry) => entry.url === 'https://rate.vn/')
        );
        assert.equal(
          fallbackEntries.some((entry) =>
            entry.url.startsWith('https://rate.vn/reviewers/')
          ),
          false
        );
      } finally {
        resetReviewerProfilesTestOverrides();
      }
    });
  });
});

describe('Merchant and chain metadata parity (DOS/Rate#4029)', () => {
  it('enforces locale normalization, merchant 404 noindex, and chain twitter.title parity at runtime', async () => {
    const moduleInternals = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = moduleInternals._load;

    const observedTranslationLocales: Array<{
      namespace: string;
      locale: string;
    }> = [];
    let mockMerchant: Record<string, unknown> | null = null;
    let mockChainMetadata: Metadata = {};

    moduleInternals._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req.endsWith('.module.css') || req.endsWith('.scss')) {
        return new Proxy({}, { get: (_t, prop) => String(prop) });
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
            observedTranslationLocales.push({ namespace, locale });
            return createTranslator({
              locale,
              messages: messagesForLocale(locale) as never,
              namespace: namespace as never,
            });
          },
        };
      }
      if (req === '@/server/rate') {
        return {
          getCachedMerchantProfileById: async () => mockMerchant,
          getCachedMerchantsList: async () => [],
          getCachedPopulatedCategorySlugs: async () => [],
          getCrossPlatformDealRadar: async () => ({
            genuineDeals: [],
            fakeSaleTraps: [],
            spreads: [],
          }),
          getCachedCategoryDirectoryFacets: async () => ({
            totalUnfiltered: 18,
          }),
          getCachedChainBranches: async () => ({ branches: [], total: 0 }),
          getCachedMasterProductBySlug: async () => null,
        };
      }
      if (req === '../smartphones/page') {
        return {
          CategoryCatalogContent: () => null,
          catalogCanonicalUrl: (basePath: string) =>
            `https://rate.vn${basePath}`,
        };
      }
      if (req === '../../smartphones/[slug]/page') {
        return {
          generateCategoryProductMetadata: async () => mockChainMetadata,
          ProductDetailView: () => null,
        };
      }
      if (req === '@/server/rate/item-route') {
        return { resolveItemRoute: async () => null };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const [merchantDetailMod, merchantsDirMod, chainsDirMod, chainDetailMod] =
        await Promise.all([
          import('../[locale]/merchants/[id]/page'),
          import('../[locale]/merchants/page'),
          import('../[locale]/chains/page'),
          import('../[locale]/chains/[slug]/page'),
        ]);

      // 1. merchants/[id]/page.tsx: 404 returns robots noindex/nofollow + normalizes locale
      const localeCases: Array<{
        raw: string;
        expected: SupportedLocale;
        expectedOgLocale: string;
      }> = [
        { raw: 'vi', expected: 'vi', expectedOgLocale: 'vi_VN' },
        { raw: 'en', expected: 'en', expectedOgLocale: 'en_US' },
        { raw: 'cs', expected: 'vi', expectedOgLocale: 'vi_VN' },
        { raw: 'EN', expected: 'en', expectedOgLocale: 'en_US' },
        { raw: 'fr-FR', expected: 'vi', expectedOgLocale: 'vi_VN' },
        { raw: '', expected: 'vi', expectedOgLocale: 'vi_VN' },
      ];

      mockMerchant = null;
      for (const { raw, expected } of localeCases) {
        observedTranslationLocales.length = 0;
        const meta = await merchantDetailMod.generateMetadata({
          params: Promise.resolve({ locale: raw, id: 'missing-merchant-id' }),
        });
        assert.deepEqual(meta.robots, { index: false, follow: false });
        assert.deepEqual(observedTranslationLocales, [
          { namespace: 'merchants', locale: expected },
        ]);
        assert.ok(typeof meta.title === 'string' && meta.title.length > 0);
      }

      // Valid merchant detail normalizes locale for translations, OG, and Twitter
      mockMerchant = {
        id: '11111111-1111-4111-8111-111111111111',
        name: 'Flagship Tech Store',
        platform: 'shopee',
        trust_score: 91,
        dosafe_risk_score: 5,
        dosafe_risk_known: true,
        review_risk_score: 7,
        review_risk_breakdown: { total_reviews: 25 },
        product_count: 14,
      };
      for (const { raw, expected, expectedOgLocale } of localeCases) {
        observedTranslationLocales.length = 0;
        const meta = await merchantDetailMod.generateMetadata({
          params: Promise.resolve({
            locale: raw,
            id: '11111111-1111-4111-8111-111111111111',
          }),
        });
        assert.deepEqual(observedTranslationLocales, [
          { namespace: 'merchants', locale: expected },
        ]);
        assert.equal(
          meta.alternates?.canonical,
          'https://rate.vn/merchants/11111111-1111-4111-8111-111111111111'
        );
        assert.equal(
          (meta.openGraph as { locale?: string } | undefined)?.locale,
          expectedOgLocale
        );
        assert.equal(meta.robots, undefined);
      }

      // 2. merchants/page.tsx: normalizes locale across vi/en/cs/unknown
      for (const { raw, expected, expectedOgLocale } of localeCases) {
        observedTranslationLocales.length = 0;
        const meta = await merchantsDirMod.generateMetadata({
          params: Promise.resolve({ locale: raw }),
        });
        assert.deepEqual(observedTranslationLocales, [
          { namespace: 'merchants', locale: expected },
        ]);
        assert.equal(meta.alternates?.canonical, 'https://rate.vn/merchants');
        assert.equal(
          (meta.openGraph as { locale?: string } | undefined)?.locale,
          expectedOgLocale
        );
        assert.ok(
          typeof (meta.twitter as { title?: string } | undefined)?.title ===
            'string'
        );
      }

      // 3. chains/page.tsx: normalizes locale across vi/en/cs/unknown
      for (const { raw, expected, expectedOgLocale } of localeCases) {
        observedTranslationLocales.length = 0;
        const meta = await chainsDirMod.generateMetadata({
          params: Promise.resolve({ locale: raw }),
          searchParams: Promise.resolve({}),
        });
        assert.deepEqual(observedTranslationLocales, [
          { namespace: 'catalog', locale: expected },
        ]);
        assert.equal(meta.alternates?.canonical, 'https://rate.vn/chains');
        assert.equal(
          (meta.openGraph as { locale?: string } | undefined)?.locale,
          expectedOgLocale
        );
      }

      // 4. chains/[slug]/page.tsx: twitter.title guard parity
      // 4a. Missing twitter.title falls back to openGraph.title
      mockChainMetadata = {
        title: 'Highlands Coffee | Rate',
        description: 'Verified chain reviews.',
        openGraph: {
          title: 'Highlands Coffee OG Title',
          description: 'Highlands Coffee OG Description',
          url: 'https://rate.vn/chains/highlands-coffee',
        },
        twitter: {
          card: 'summary_large_image',
        },
      };
      const fromOg = await chainDetailMod.generateMetadata({
        params: Promise.resolve({ locale: 'vi', slug: 'highlands-coffee' }),
      });
      assert.equal(
        (fromOg.twitter as { title?: string }).title,
        'Highlands Coffee OG Title'
      );
      assert.equal(
        (fromOg.twitter as { description?: string }).description,
        'Highlands Coffee OG Description'
      );

      // 4b. Empty twitter.title and missing openGraph.title falls back to metadata.title
      mockChainMetadata = {
        title: { absolute: 'Cong Ca Phe Absolute Title' },
        description: 'Cong Ca Phe description.',
        openGraph: {
          title: '   ',
          url: 'https://rate.vn/chains/cong-ca-phe',
        },
        twitter: {
          card: 'summary_large_image',
          title: '   ',
          description: '',
        },
      };
      const fromMetaTitle = await chainDetailMod.generateMetadata({
        params: Promise.resolve({ locale: 'en', slug: 'cong-ca-phe' }),
      });
      assert.equal(
        (fromMetaTitle.twitter as { title?: string }).title,
        'Cong Ca Phe Absolute Title'
      );
      assert.equal(
        (fromMetaTitle.twitter as { description?: string }).description,
        'Cong Ca Phe description.'
      );

      // 4c. Existing non-empty twitter.title is preserved
      mockChainMetadata = {
        title: 'Phuc Long | Rate',
        description: 'Phuc Long description.',
        openGraph: {
          title: 'Phuc Long OG',
          description: 'Phuc Long OG desc',
          url: 'https://rate.vn/chains/phuc-long',
        },
        twitter: {
          card: 'summary_large_image',
          title: 'Custom Phuc Long Twitter Title',
          description: 'Custom Phuc Long Twitter Desc',
        },
      };
      const preserved = await chainDetailMod.generateMetadata({
        params: Promise.resolve({ locale: 'cs', slug: 'phuc-long' }),
      });
      assert.equal(
        (preserved.twitter as { title?: string }).title,
        'Custom Phuc Long Twitter Title'
      );
      assert.equal(
        (preserved.twitter as { description?: string }).description,
        'Custom Phuc Long Twitter Desc'
      );

      // 4d. 404 metadata without openGraph passes through unchanged
      mockChainMetadata = {
        title: 'Not found',
        robots: { index: false, follow: false },
      };
      const notFoundMeta = await chainDetailMod.generateMetadata({
        params: Promise.resolve({ locale: 'vi', slug: 'missing-chain' }),
      });
      assert.deepEqual(notFoundMeta, mockChainMetadata);
    } finally {
      moduleInternals._load = origLoad;
    }
  });

  it('keeps all 7 touched files free of em-dashes and en-dashes', () => {
    const files = [
      'src/server/rate/reviewer-profiles.ts',
      'src/app/sitemap.ts',
      'src/app/[locale]/merchants/[id]/page.tsx',
      'src/app/[locale]/merchants/page.tsx',
      'src/app/[locale]/chains/page.tsx',
      'src/app/[locale]/chains/[slug]/page.tsx',
      'src/app/__tests__/sitemap-reviewers-and-metadata-parity.test.ts',
    ];
    for (const rel of files) {
      const content = readFileSync(join(WEB_ROOT, rel), 'utf8');
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(content),
        false,
        `${rel} must not contain em-dashes or en-dashes`
      );
    }
  });
});
