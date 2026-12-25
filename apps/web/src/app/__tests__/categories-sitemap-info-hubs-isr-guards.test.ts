import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import {
  handleIsrPlatformStatsError,
  isBuildOrUnconfiguredRateEnv,
  isMissingSchemaTableError,
  isRateDataUnavailableError,
  isSupabaseEnvConfigured,
  shouldRethrowRuntimeRateDataError,
} from '@/lib/isr-guards';
import {
  EMPTY_RATE_PLATFORM_STATS,
  RateDataUnavailableError,
  resetRateClientForTests,
  type RatePlatformStats,
} from '@/lib/rate-api';
import {
  listPublicBusinessSitemapRows,
  resetBusinessesTestOverrides,
  setBusinessesTestOverrides,
  type BusinessesClient,
} from '@/server/rate/businesses';
import {
  listPublicReviewerSitemapRows,
  resetReviewerProfilesTestOverrides,
  setReviewerProfilesTestOverrides,
} from '@/server/rate/reviewer-profiles';
import sitemap from '../sitemap';

const testDir = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(testDir, '..', '..');

type ModuleLoader = {
  _load: (req: string, parent: unknown, isMain: boolean) => unknown;
};

type LocalePageFn = (props: {
  params: Promise<{ locale: string }>;
}) => Promise<React.ReactNode>;

const ENV_KEYS = [
  'NEXT_PHASE',
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'SUPABASE_URL',
  'SUPABASE_ANON_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'RATE_ITEM_MODEL',
] as const;

type EnvKey = (typeof ENV_KEYS)[number];

async function withEnv<T>(
  overrides: Partial<Record<EnvKey, string | undefined>>,
  fn: () => Promise<T> | T
): Promise<T> {
  const saved = new Map<EnvKey, string | undefined>();
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
  }
  try {
    for (const [key, value] of Object.entries(overrides) as Array<
      [EnvKey, string | undefined]
    >) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    resetRateClientForTests();
    return await fn();
  } finally {
    for (const key of ENV_KEYS) {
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

const RUNTIME_CONFIGURED_ENV: Partial<Record<EnvKey, string | undefined>> = {
  NEXT_PHASE: undefined,
  NEXT_PUBLIC_SUPABASE_URL: 'https://isr-guard-test.supabase.test',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'test-anon-key',
  SUPABASE_URL: undefined,
  SUPABASE_ANON_KEY: undefined,
  SUPABASE_SERVICE_ROLE_KEY: undefined,
  RATE_ITEM_MODEL: undefined,
};

const BUILD_PHASE_ENV: Partial<Record<EnvKey, string | undefined>> = {
  NEXT_PHASE: 'phase-production-build',
  NEXT_PUBLIC_SUPABASE_URL: 'https://isr-guard-test.supabase.test',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'test-anon-key',
  SUPABASE_URL: undefined,
  SUPABASE_ANON_KEY: undefined,
  SUPABASE_SERVICE_ROLE_KEY: undefined,
  RATE_ITEM_MODEL: undefined,
};

const UNCONFIGURED_ENV: Partial<Record<EnvKey, string | undefined>> = {
  NEXT_PHASE: undefined,
  NEXT_PUBLIC_SUPABASE_URL: undefined,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: undefined,
  SUPABASE_URL: undefined,
  SUPABASE_ANON_KEY: undefined,
  SUPABASE_SERVICE_ROLE_KEY: undefined,
  RATE_ITEM_MODEL: undefined,
};

function createBusinessClient(
  pages: readonly {
    readonly data?: unknown;
    readonly error?: unknown;
    readonly throwError?: Error;
  }[]
): BusinessesClient {
  let idx = 0;
  const builder = {
    select: () => builder,
    eq: () => builder,
    order: () => builder,
    range: async () => {
      const page = pages[idx] ?? { data: [], error: null };
      idx += 1;
      if (page.throwError) {
        throw page.throwError;
      }
      return {
        data: page.data !== undefined ? page.data : [],
        error: page.error ?? null,
      };
    },
  };
  return {
    schema: () => ({
      from: () => builder,
    }),
  } as unknown as BusinessesClient;
}

function createReviewerClient(spec: {
  profiles?: { data?: unknown; error?: unknown; throwError?: Error };
  sources?: { data?: unknown; error?: unknown; throwError?: Error };
}) {
  return {
    from(table: string) {
      const tableSpec =
        table === 'reviewer_profiles'
          ? spec.profiles
          : table === 'expert_sources'
            ? spec.sources
            : undefined;
      return {
        select() {
          const builder = {
            eq() {
              return builder;
            },
            order() {
              return builder;
            },
            async range() {
              if (tableSpec?.throwError) {
                throw tableSpec.throwError;
              }
              return {
                data: tableSpec && 'data' in tableSpec ? tableSpec.data : [],
                error: tableSpec?.error ?? null,
              };
            },
          };
          return builder;
        },
      };
    },
  };
}

describe('ISR guard helpers (DOS/Rate#4896)', () => {
  it('classifies pre-rollout missing-table errors vs runtime DB outages', () => {
    // Missing schema errors -> true
    assert.equal(
      isMissingSchemaTableError({ code: 'PGRST205', message: 'table missing' }),
      true
    );
    assert.equal(
      isMissingSchemaTableError({
        code: '42P01',
        message: 'relation "rate.businesses" does not exist',
      }),
      true
    );
    assert.equal(isMissingSchemaTableError({ status: 404 }), true);
    assert.equal(
      isMissingSchemaTableError({
        message:
          'Could not find the table rate.reviewer_profiles in the schema cache',
      }),
      true
    );
    assert.equal(
      isMissingSchemaTableError({
        message: 'relation "rate.businesses" does not exist',
      }),
      true
    );

    // Runtime outages -> false
    assert.equal(
      isMissingSchemaTableError({
        code: 'PGRST002',
        status: 503,
        message: 'Could not query the database for the schema cache. Retrying.',
      }),
      false
    );
    assert.equal(
      isMissingSchemaTableError({
        code: '57014',
        message: 'canceling statement due to statement timeout',
      }),
      false
    );
    assert.equal(
      isMissingSchemaTableError({
        code: '26000',
        message: 'prepared statement "pgrst_1" does not exist',
      }),
      false
    );
    assert.equal(
      isMissingSchemaTableError({
        code: '42703',
        message: 'column "logo_url" does not exist',
      }),
      false
    );
    assert.equal(
      isMissingSchemaTableError({
        status: 503,
        message: 'service unavailable',
      }),
      false
    );
    assert.equal(
      isMissingSchemaTableError(new Error('fetch failed: ECONNRESET')),
      false
    );
    assert.equal(isMissingSchemaTableError(null), false);

    // Hostile throwing / revoked proxy objects do not throw
    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    assert.equal(isMissingSchemaTableError(revoked), false);
    const hostile = Object.defineProperty({}, 'code', {
      enumerable: true,
      get() {
        throw new Error('hostile getter');
      },
    });
    assert.equal(isMissingSchemaTableError(hostile), false);

    // Object.prototype.name pollution must not spoof RateDataUnavailableError
    const proto = Object.prototype as Record<string, unknown>;
    const prevNameDesc = Object.getOwnPropertyDescriptor(proto, 'name');
    try {
      Object.defineProperty(proto, 'name', {
        configurable: true,
        writable: true,
        enumerable: true,
        value: 'RateDataUnavailableError',
      });
      assert.equal(isRateDataUnavailableError({}), false);
      assert.equal(
        isRateDataUnavailableError(
          new RateDataUnavailableError('test', { message: 'outage' })
        ),
        true
      );
    } finally {
      if (prevNameDesc) {
        Object.defineProperty(proto, 'name', prevNameDesc);
      } else {
        delete proto.name;
      }
    }
  });

  it('distinguishes build phase, unconfigured env, and configured runtime env', async () => {
    await withEnv(UNCONFIGURED_ENV, () => {
      assert.equal(isBuildOrUnconfiguredRateEnv(), true);
      assert.equal(
        shouldRethrowRuntimeRateDataError(
          new Error('rate-api: NEXT_PUBLIC_SUPABASE_URL not configured')
        ),
        false
      );
      assert.equal(
        handleIsrPlatformStatsError(
          'test stats',
          new Error('unconfigured'),
          EMPTY_RATE_PLATFORM_STATS
        ),
        EMPTY_RATE_PLATFORM_STATS
      );
    });

    await withEnv(BUILD_PHASE_ENV, () => {
      assert.equal(isBuildOrUnconfiguredRateEnv(), true);
      assert.equal(
        shouldRethrowRuntimeRateDataError(
          new RateDataUnavailableError('platform stats', { message: 'timeout' })
        ),
        false
      );
      assert.equal(
        handleIsrPlatformStatsError(
          'test stats',
          new RateDataUnavailableError('platform stats', {
            message: 'timeout',
          }),
          null
        ),
        null
      );
    });

    await withEnv(RUNTIME_CONFIGURED_ENV, () => {
      assert.equal(isBuildOrUnconfiguredRateEnv(), false);
      assert.equal(
        shouldRethrowRuntimeRateDataError(new Error('socket hang up')),
        true
      );
      assert.throws(
        () =>
          handleIsrPlatformStatsError(
            'test stats',
            new Error('socket hang up'),
            EMPTY_RATE_PLATFORM_STATS
          ),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
    });

    // Service-role-only env must NOT be treated as configured for public anon
    // ISR reads because getRateClient() strictly requires an anon key
    // (DOS/Rate#4918).
    await withEnv(
      {
        ...UNCONFIGURED_ENV,
        SUPABASE_URL: 'https://server-only.supabase.test',
        SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
      },
      () => {
        assert.equal(isSupabaseEnvConfigured(), false);
        assert.equal(isBuildOrUnconfiguredRateEnv(), true);
        assert.equal(
          shouldRethrowRuntimeRateDataError(new Error('socket hang up')),
          false
        );
      }
    );

    await withEnv(
      {
        ...UNCONFIGURED_ENV,
        NEXT_PUBLIC_SUPABASE_URL: 'https://server-only.supabase.test',
        SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
      },
      () => {
        assert.equal(isSupabaseEnvConfigured(), false);
        assert.equal(isBuildOrUnconfiguredRateEnv(), true);
        assert.equal(
          shouldRethrowRuntimeRateDataError(new Error('socket hang up')),
          false
        );
      }
    );

    await withEnv(
      {
        ...UNCONFIGURED_ENV,
        SUPABASE_URL: 'https://server-only.supabase.test',
        SUPABASE_ANON_KEY: 'test-server-anon-key',
      },
      () => {
        assert.equal(isSupabaseEnvConfigured(), true);
        assert.equal(isBuildOrUnconfiguredRateEnv(), false);
        assert.equal(
          shouldRethrowRuntimeRateDataError(new Error('socket hang up')),
          true
        );
      }
    );

    await withEnv(
      {
        ...UNCONFIGURED_ENV,
        SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
      },
      () => {
        assert.equal(isSupabaseEnvConfigured(), false);
        assert.equal(isBuildOrUnconfiguredRateEnv(), true);
      }
    );

    await withEnv(
      {
        ...UNCONFIGURED_ENV,
        SUPABASE_URL: 'https://server-only.supabase.test',
        SUPABASE_ANON_KEY: '   ',
      },
      () => {
        assert.equal(isSupabaseEnvConfigured(), false);
        assert.equal(isBuildOrUnconfiguredRateEnv(), true);
      }
    );

    await withEnv(
      {
        ...UNCONFIGURED_ENV,
        NEXT_PHASE: 'phase-production-build',
        SUPABASE_URL: 'https://server-only.supabase.test',
        SUPABASE_ANON_KEY: 'test-server-anon-key',
      },
      () => {
        assert.equal(isSupabaseEnvConfigured(), true);
        assert.equal(isBuildOrUnconfiguredRateEnv(), true);
        assert.equal(
          shouldRethrowRuntimeRateDataError(new Error('build outage')),
          false
        );
      }
    );
  });
});

describe('/categories and 1h ISR info hubs fail-closed runtime guards (DOS/Rate#4896)', () => {
  const mod = Module as unknown as ModuleLoader;
  const origLoad = mod._load;

  const healthyStats: RatePlatformStats = {
    ...EMPTY_RATE_PLATFORM_STATS,
    masterProductsCount: 1200,
    priceObservationsCount: 48000,
    merchantsCount: 22,
    totalReviewsCount: 9500,
    authenticRatioPct: 92,
    categoriesWithCounts: [
      {
        id: 'cat-1',
        parent_id: null,
        slug: 'smartphones',
        name: 'Smartphones',
        icon: null,
        display_order: 1,
        routeHref: '/smartphones',
        productCount: 420,
      },
      {
        id: 'cat-2',
        parent_id: null,
        slug: 'laptops',
        name: 'Laptops',
        icon: null,
        display_order: 2,
        routeHref: '/laptops',
        productCount: 310,
      },
    ],
  };

  let statsHandler: () => Promise<RatePlatformStats> = async () => healthyStats;
  let CategoriesPage: LocalePageFn;
  let DevelopersPage: LocalePageFn;
  let McpServerPage: LocalePageFn;
  let MethodologyPage: LocalePageFn;
  let AboutUsPage: LocalePageFn;

  const passThrough = {
    __esModule: true,
    default: ({ children }: { children?: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
  };

  before(async () => {
    mod._load = function patchedLoad(req, parent, isMain) {
      if (req.endsWith('.css') || req.endsWith('.scss')) {
        return {};
      }
      if (req === 'next-intl/server') {
        const translator = Object.assign((key: string) => key, {
          rich: (key: string) => key,
          has: () => true,
        });
        return {
          setRequestLocale: () => {},
          getTranslations: async () => translator,
        };
      }
      if (
        req === '../components/page-shell' ||
        req === '@/components/providers/ClientMessages' ||
        req === '@/components/categories/LazyCategoriesDirectoryClient' ||
        req === '@/components/categories/CategoriesDirectorySsrFacade' ||
        req === '@/components/developers/LazyApiPlaygroundClient' ||
        req === '@/components/seo/JsonLd' ||
        req === '@/components/seo/StaticPageJsonLd' ||
        req === '@/components/elementary/ScrollReadingProgress'
      ) {
        return passThrough;
      }
      if (req === '@/server/rate') {
        return {
          getCachedRatePlatformStats: () => statsHandler(),
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    const [catMod, devMod, mcpMod, methMod, aboutMod] = await Promise.all([
      import('../[locale]/categories/page'),
      import('../[locale]/developers/page'),
      import('../[locale]/mcp/page'),
      import('../[locale]/methodology/page'),
      import('../[locale]/about-us/page'),
    ]);

    assert.equal(catMod.revalidate, 300);
    assert.equal(devMod.revalidate, 3600);
    assert.equal(mcpMod.revalidate, 3600);
    assert.equal(methMod.revalidate, 3600);
    assert.equal(aboutMod.revalidate, 3600);

    CategoriesPage = catMod.default as LocalePageFn;
    DevelopersPage = devMod.default as LocalePageFn;
    McpServerPage = mcpMod.default as LocalePageFn;
    MethodologyPage = methMod.default as LocalePageFn;
    AboutUsPage = aboutMod.default as LocalePageFn;
  });

  after(() => {
    mod._load = origLoad;
  });

  const targetPages = () =>
    [
      { name: '/categories', render: CategoriesPage },
      { name: '/developers', render: DevelopersPage },
      { name: '/mcp', render: McpServerPage },
      { name: '/methodology', render: MethodologyPage },
      { name: '/about-us', render: AboutUsPage },
    ] as const;

  it('renders cleanly when platform stats succeed', async () => {
    statsHandler = async () => healthyStats;
    await withEnv(RUNTIME_CONFIGURED_ENV, async () => {
      for (const page of targetPages()) {
        for (const locale of ['vi', 'en']) {
          const el = await page.render({ params: Promise.resolve({ locale }) });
          assert.ok(
            React.isValidElement(el),
            `${page.name} [${locale}] should render cleanly on healthy stats`
          );
        }
      }
    });
  });

  it('throws RateDataUnavailableError on runtime DB outage instead of caching zero fallbacks', async () => {
    for (const simulatedError of [
      new RateDataUnavailableError('platform stats', {
        message: 'canceling statement due to statement timeout',
      }),
      new Error('fetch failed: upstream 503'),
    ]) {
      statsHandler = async () => {
        throw simulatedError;
      };
      await withEnv(RUNTIME_CONFIGURED_ENV, async () => {
        for (const page of targetPages()) {
          for (const locale of ['vi', 'en']) {
            await assert.rejects(
              () => page.render({ params: Promise.resolve({ locale }) }),
              (err: unknown) => err instanceof RateDataUnavailableError,
              `${page.name} [${locale}] must throw RateDataUnavailableError on runtime DB outage`
            );
          }
        }
      });
    }
  });

  it('fails open when Supabase env is unconfigured or during next build phase', async () => {
    statsHandler = async () => {
      throw new Error(
        'rate-api: NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY are not configured'
      );
    };
    await withEnv(UNCONFIGURED_ENV, async () => {
      for (const page of targetPages()) {
        const el = await page.render({
          params: Promise.resolve({ locale: 'vi' }),
        });
        assert.ok(
          React.isValidElement(el),
          `${page.name} must fail open when DB env is unconfigured`
        );
      }
    });

    statsHandler = async () => {
      throw new RateDataUnavailableError('platform stats', {
        message: 'build-time transient error',
      });
    };
    await withEnv(BUILD_PHASE_ENV, async () => {
      for (const page of targetPages()) {
        const el = await page.render({
          params: Promise.resolve({ locale: 'en' }),
        });
        assert.ok(
          React.isValidElement(el),
          `${page.name} must fail open during NEXT_PHASE=phase-production-build`
        );
      }
    });
  });
});

describe('Sitemap business, reviewer, and /sitemap.xml ISR outage protection (DOS/Rate#4896)', () => {
  it('listPublicBusinessSitemapRows fails closed on runtime DB outage and fails open on missing schema or build/unconfigured env', async () => {
    try {
      await withEnv(RUNTIME_CONFIGURED_ENV, async () => {
        // Statement timeout -> throws RateDataUnavailableError
        setBusinessesTestOverrides({
          readClient: createBusinessClient([
            {
              data: null,
              error: {
                code: '57014',
                message: 'canceling statement due to statement timeout',
              },
            },
          ]),
        });
        await assert.rejects(
          () => listPublicBusinessSitemapRows(100),
          (err: unknown) => err instanceof RateDataUnavailableError
        );

        // PGRST002 503 schema-cache outage -> throws RateDataUnavailableError
        setBusinessesTestOverrides({
          readClient: createBusinessClient([
            {
              data: null,
              error: {
                code: 'PGRST002',
                status: 503,
                message:
                  'Could not query the database for the schema cache. Retrying.',
              },
            },
          ]),
        });
        await assert.rejects(
          () => listPublicBusinessSitemapRows(100),
          (err: unknown) => err instanceof RateDataUnavailableError
        );

        // Page 2 runtime timeout -> throws instead of returning truncated list
        const page1 = Array.from({ length: 1_000 }, (_, i) => ({
          slug: `biz-${i}`,
          updated_at: null,
        }));
        setBusinessesTestOverrides({
          readClient: createBusinessClient([
            { data: page1, error: null },
            { throwError: new Error('page 2 connection reset') },
          ]),
        });
        await assert.rejects(
          () => listPublicBusinessSitemapRows(2_000),
          (err: unknown) => err instanceof RateDataUnavailableError
        );

        // Malformed null data with null error -> throws RateDataUnavailableError
        setBusinessesTestOverrides({
          readClient: createBusinessClient([{ data: null, error: null }]),
        });
        await assert.rejects(
          () => listPublicBusinessSitemapRows(100),
          (err: unknown) => err instanceof RateDataUnavailableError
        );

        // Pre-rollout missing schema (PGRST205 / 42P01) -> fails open to []
        for (const missingErr of [
          {
            code: 'PGRST205',
            message: 'Could not find the table rate.businesses',
          },
          {
            code: '42P01',
            message: 'relation "rate.businesses" does not exist',
          },
        ]) {
          setBusinessesTestOverrides({
            readClient: createBusinessClient([
              { data: null, error: missingErr },
            ]),
          });
          assert.deepEqual(await listPublicBusinessSitemapRows(100), []);
        }
      });

      // Build phase -> fails open to [] even on runtime error
      await withEnv(BUILD_PHASE_ENV, async () => {
        setBusinessesTestOverrides({
          readClient: createBusinessClient([
            {
              data: null,
              error: { code: '57014', message: 'timeout during build' },
            },
          ]),
        });
        assert.deepEqual(await listPublicBusinessSitemapRows(100), []);
      });
    } finally {
      resetBusinessesTestOverrides();
    }
  });

  it('listPublicReviewerSitemapRows fails closed on runtime DB outage and preserves PGRST205/42P01 fallback', async () => {
    await withEnv(RUNTIME_CONFIGURED_ENV, async () => {
      // reviewer_profiles timeout -> throws RateDataUnavailableError
      const profilesTimeout = createReviewerClient({
        profiles: {
          data: null,
          error: { code: '57014', message: 'statement timeout' },
        },
        sources: { data: [{ slug: 'rtings' }], error: null },
      });
      await assert.rejects(
        () => listPublicReviewerSitemapRows(100, { client: profilesTimeout }),
        (err: unknown) => err instanceof RateDataUnavailableError
      );

      // reviewer_profiles PGRST002 503 outage -> throws RateDataUnavailableError
      const profiles503 = createReviewerClient({
        profiles: {
          data: null,
          error: {
            code: 'PGRST002',
            status: 503,
            message: 'Could not query the database for the schema cache.',
          },
        },
        sources: { data: [{ slug: 'rtings' }], error: null },
      });
      await assert.rejects(
        () => listPublicReviewerSitemapRows(100, { client: profiles503 }),
        (err: unknown) => err instanceof RateDataUnavailableError
      );

      // reviewer_profiles missing schema (PGRST205) + expert_sources runtime outage -> throws
      const missingProfilesThenSourcesTimeout = createReviewerClient({
        profiles: {
          data: null,
          error: { code: 'PGRST205', message: 'table missing' },
        },
        sources: {
          data: null,
          error: { code: '57014', message: 'expert_sources timeout' },
        },
      });
      await assert.rejects(
        () =>
          listPublicReviewerSitemapRows(100, {
            client: missingProfilesThenSourcesTimeout,
          }),
        (err: unknown) => err instanceof RateDataUnavailableError
      );

      // reviewer_profiles missing schema (PGRST205) + healthy expert_sources -> returns expert_sources
      const missingProfilesHealthySources = createReviewerClient({
        profiles: {
          data: null,
          error: { code: 'PGRST205', message: 'table missing' },
        },
        sources: {
          data: [{ slug: 'rtings' }, { slug: 'notebookcheck' }],
          error: null,
        },
      });
      assert.deepEqual(
        await listPublicReviewerSitemapRows(100, {
          client: missingProfilesHealthySources,
        }),
        [
          { slug: 'rtings', created_at: null },
          { slug: 'notebookcheck', created_at: null },
        ]
      );

      // Both missing schema (PGRST205 / 42P01) -> fails open to []
      const bothMissingSchema = createReviewerClient({
        profiles: {
          data: null,
          error: { code: 'PGRST205', message: 'table missing' },
        },
        sources: {
          data: null,
          error: { code: '42P01', message: 'relation does not exist' },
        },
      });
      assert.deepEqual(
        await listPublicReviewerSitemapRows(100, {
          client: bothMissingSchema,
        }),
        []
      );

      // Page 2+ runtime outage on reviewer_profiles throws instead of truncating
      const page1Profiles = Array.from({ length: 1_000 }, (_, idx) => ({
        slug: `reviewer-${String(idx + 1).padStart(4, '0')}`,
        created_at: '2026-12-20T00:00:00Z',
      }));
      let profilePageCalls = 0;
      const pagedProfilesTimeoutClient = {
        from(table: string) {
          return {
            select() {
              const builder = {
                eq() {
                  return builder;
                },
                order() {
                  return builder;
                },
                async range() {
                  if (table === 'reviewer_profiles') {
                    profilePageCalls += 1;
                    if (profilePageCalls === 1) {
                      return { data: page1Profiles, error: null };
                    }
                    return {
                      data: null,
                      error: {
                        code: '57014',
                        message: 'page 2 reviewer_profiles timeout',
                      },
                    };
                  }
                  return { data: [], error: null };
                },
              };
              return builder;
            },
          };
        },
      };
      await assert.rejects(
        () =>
          listPublicReviewerSitemapRows(2_000, {
            client: pagedProfilesTimeoutClient,
          }),
        (err: unknown) => err instanceof RateDataUnavailableError
      );

      // Page 2+ runtime outage on expert_sources throws instead of truncating
      const page1Sources = Array.from({ length: 1_000 }, (_, idx) => ({
        slug: `expert-${String(idx + 1).padStart(4, '0')}`,
      }));
      let sourcePageCalls = 0;
      const pagedSourcesTimeoutClient = {
        from(table: string) {
          return {
            select() {
              const builder = {
                eq() {
                  return builder;
                },
                order() {
                  return builder;
                },
                async range() {
                  if (table === 'expert_sources') {
                    sourcePageCalls += 1;
                    if (sourcePageCalls === 1) {
                      return { data: page1Sources, error: null };
                    }
                    throw new Error('page 2 expert_sources reset');
                  }
                  return { data: [], error: null };
                },
              };
              return builder;
            },
          };
        },
      };
      await assert.rejects(
        () =>
          listPublicReviewerSitemapRows(2_000, {
            client: pagedSourcesTimeoutClient,
          }),
        (err: unknown) => err instanceof RateDataUnavailableError
      );
    });

    // Build phase -> fails open to [] even on query throw
    await withEnv(BUILD_PHASE_ENV, async () => {
      const throwingDuringBuild = createReviewerClient({
        profiles: { throwError: new Error('network unreachable during build') },
        sources: { throwError: new Error('network unreachable during build') },
      });
      assert.deepEqual(
        await listPublicReviewerSitemapRows(100, {
          client: throwingDuringBuild,
        }),
        []
      );
    });
  });

  it('sitemap() rethrows runtime DB outages across catalog, businesses, and reviewers while staying fail-open on missing schema, build phase, and unconfigured env', async () => {
    const prevFetch = globalThis.fetch;
    const CAT_ID = 'aaaaaaaa-0000-4000-8000-000000004896';

    const makeJsonResponse = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: {
          'content-type': 'application/json',
          'content-range': '0-0/*',
        },
      });

    const installHealthyCatalogFetch = () => {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = new URL(
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url
        );
        if (Number(url.searchParams.get('offset') ?? 0) > 0) {
          return makeJsonResponse([]);
        }
        if (url.pathname === '/rest/v1/categories') {
          return makeJsonResponse([{ id: CAT_ID, slug: 'smartphones' }]);
        }
        if (url.pathname === '/rest/v1/merchants') {
          return makeJsonResponse([
            { id: 'cellphones', updated_at: '2026-12-20T00:00:00Z' },
          ]);
        }
        if (url.pathname === '/rest/v1/master_products') {
          return makeJsonResponse([
            {
              slug: 'apple-iphone-16-128gb',
              name: 'iPhone 16',
              model: 'iPhone 16',
              category_id: CAT_ID,
              metadata: { category_slug: 'smartphones' },
              specifications: null,
              updated_at: '2026-12-20T00:00:00Z',
            },
          ]);
        }
        if (url.pathname === '/rest/v1/rpc/search_master_products') {
          return makeJsonResponse([]);
        }
        return makeJsonResponse([]);
      }) as typeof fetch;
    };

    try {
      // 1. Catalog 500 timeout outage at runtime -> sitemap() throws RateDataUnavailableError
      await withEnv(RUNTIME_CONFIGURED_ENV, async () => {
        setBusinessesTestOverrides({
          readClient: createBusinessClient([{ data: [], error: null }]),
        });
        setReviewerProfilesTestOverrides({
          publicClient: createReviewerClient({
            profiles: { data: [], error: null },
            sources: { data: [], error: null },
          }),
        });
        globalThis.fetch = (async () =>
          makeJsonResponse(
            { code: '57014', message: 'statement timeout' },
            500
          )) as typeof fetch;

        await assert.rejects(
          () => sitemap(),
          (err: unknown) => err instanceof RateDataUnavailableError,
          'sitemap() must throw RateDataUnavailableError on runtime catalog outage'
        );
      });

      // 2. Healthy catalog + businesses runtime outage -> sitemap() throws RateDataUnavailableError
      await withEnv(RUNTIME_CONFIGURED_ENV, async () => {
        installHealthyCatalogFetch();
        setBusinessesTestOverrides({
          readClient: createBusinessClient([
            {
              data: null,
              error: { code: '57014', message: 'businesses timeout' },
            },
          ]),
        });
        setReviewerProfilesTestOverrides({
          publicClient: createReviewerClient({
            profiles: { data: [], error: null },
            sources: { data: [], error: null },
          }),
        });

        await assert.rejects(
          () => sitemap(),
          (err: unknown) => err instanceof RateDataUnavailableError,
          'sitemap() must throw RateDataUnavailableError on runtime businesses outage'
        );
      });

      // 3. Healthy catalog + reviewers runtime outage -> sitemap() throws RateDataUnavailableError
      await withEnv(RUNTIME_CONFIGURED_ENV, async () => {
        installHealthyCatalogFetch();
        setBusinessesTestOverrides({
          readClient: createBusinessClient([{ data: [], error: null }]),
        });
        setReviewerProfilesTestOverrides({
          publicClient: createReviewerClient({
            profiles: {
              data: null,
              error: {
                code: 'PGRST002',
                status: 503,
                message: 'schema cache outage',
              },
            },
            sources: { data: [], error: null },
          }),
        });

        await assert.rejects(
          () => sitemap(),
          (err: unknown) => err instanceof RateDataUnavailableError,
          'sitemap() must throw RateDataUnavailableError on runtime reviewer outage'
        );
      });

      // 4. Healthy catalog + starved-category backfill runtime outage -> throws RateDataUnavailableError
      await withEnv(RUNTIME_CONFIGURED_ENV, async () => {
        setBusinessesTestOverrides({
          readClient: createBusinessClient([{ data: [], error: null }]),
        });
        setReviewerProfilesTestOverrides({
          publicClient: createReviewerClient({
            profiles: { data: [], error: null },
            sources: { data: [], error: null },
          }),
        });
        let categoryQueryCount = 0;
        globalThis.fetch = (async (input: RequestInfo | URL) => {
          const url = new URL(
            typeof input === 'string'
              ? input
              : input instanceof URL
                ? input.href
                : input.url
          );
          if (Number(url.searchParams.get('offset') ?? 0) > 0) {
            return makeJsonResponse([]);
          }
          if (url.pathname === '/rest/v1/categories') {
            categoryQueryCount += 1;
            // First categories call is from getSitemapRows(); second is from starved backfill getMasterProducts(smartphones).
            if (categoryQueryCount >= 2) {
              return makeJsonResponse(
                { code: '57014', message: 'starved backfill category timeout' },
                500
              );
            }
            return makeJsonResponse([{ id: CAT_ID, slug: 'smartphones' }]);
          }
          if (url.pathname === '/rest/v1/merchants') {
            return makeJsonResponse([]);
          }
          if (url.pathname === '/rest/v1/master_products') {
            return makeJsonResponse([
              {
                slug: 'apple-iphone-16-128gb',
                name: 'iPhone 16',
                model: 'iPhone 16',
                category_id: CAT_ID,
                metadata: { category_slug: 'smartphones' },
                specifications: null,
                updated_at: '2026-12-20T00:00:00Z',
              },
              {
                slug: 'samsung-galaxy-s25-ultra',
                name: 'Galaxy S25 Ultra',
                model: 'Galaxy S25 Ultra',
                category_id: CAT_ID,
                metadata: { category_slug: 'smartphones' },
                specifications: null,
                updated_at: '2026-12-20T00:00:00Z',
              },
            ]);
          }
          if (url.pathname === '/rest/v1/rpc/search_master_products') {
            // Global top-500 returns empty, starving smartphones (2 catalog items, 0 fetched)
            return makeJsonResponse([]);
          }
          return makeJsonResponse([]);
        }) as typeof fetch;

        await assert.rejects(
          () => sitemap(),
          (err: unknown) => err instanceof RateDataUnavailableError,
          'sitemap() must throw RateDataUnavailableError when starved-category backfill fails at runtime'
        );
      });

      // 5. Healthy catalog + pre-rollout missing optional tables (PGRST205 / 42P01) -> succeeds
      await withEnv(RUNTIME_CONFIGURED_ENV, async () => {
        installHealthyCatalogFetch();
        setBusinessesTestOverrides({
          readClient: createBusinessClient([
            {
              data: null,
              error: { code: 'PGRST205', message: 'businesses missing' },
            },
          ]),
        });
        setReviewerProfilesTestOverrides({
          publicClient: createReviewerClient({
            profiles: {
              data: null,
              error: { code: '42P01', message: 'reviewer_profiles missing' },
            },
            sources: {
              data: [{ slug: 'rtings' }],
              error: null,
            },
          }),
        });

        const entries = await sitemap();
        assert.ok(
          entries.some(
            (e) => e.url === 'https://rate.vn/smartphones/apple-iphone-16-128gb'
          ),
          'sitemap() must include catalog product URLs when optional tables are missing'
        );
        assert.ok(
          entries.some((e) => e.url === 'https://rate.vn/reviewers/rtings'),
          'sitemap() must include active expert_sources when reviewer_profiles is PGRST205/42P01'
        );
      });

      // 5. Build phase with DB outage -> fails open to static sitemap
      await withEnv(BUILD_PHASE_ENV, async () => {
        setBusinessesTestOverrides({ readClient: null });
        setReviewerProfilesTestOverrides({ publicClient: null });
        globalThis.fetch = (async () =>
          makeJsonResponse(
            { code: '57014', message: 'build-time outage' },
            500
          )) as typeof fetch;

        const buildEntries = await sitemap();
        assert.ok(buildEntries.some((e) => e.url === 'https://rate.vn/'));
        assert.ok(
          buildEntries.some((e) => e.url === 'https://rate.vn/categories')
        );
      });

      // 6. Unconfigured DB env -> fails open to static sitemap
      await withEnv(UNCONFIGURED_ENV, async () => {
        setBusinessesTestOverrides({ readClient: null });
        setReviewerProfilesTestOverrides({ publicClient: null });

        const previewEntries = await sitemap();
        assert.ok(previewEntries.some((e) => e.url === 'https://rate.vn/'));
        assert.ok(
          previewEntries.some((e) => e.url === 'https://rate.vn/developers')
        );
      });
    } finally {
      globalThis.fetch = prevFetch;
      resetBusinessesTestOverrides();
      resetReviewerProfilesTestOverrides();
    }
  });
});

describe('Typography hygiene for #4896 touched files', () => {
  it('contains zero Unicode em-dashes, en-dashes, or HTML dash entities', () => {
    const files = [
      'lib/isr-guards.ts',
      'app/[locale]/categories/page.tsx',
      'app/[locale]/developers/page.tsx',
      'app/[locale]/mcp/page.tsx',
      'app/[locale]/methodology/page.tsx',
      'app/[locale]/about-us/page.tsx',
      'app/sitemap.ts',
      'server/rate/businesses.ts',
      'server/rate/reviewer-profiles.ts',
      'app/__tests__/categories-sitemap-info-hubs-isr-guards.test.ts',
    ];
    for (const rel of files) {
      const content = readFileSync(join(webSrcDir, rel), 'utf8');
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(content),
        false,
        `${rel} must not contain em-dashes or en-dashes`
      );
    }
  });
});
