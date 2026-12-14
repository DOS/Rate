import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  parseBusinessRoleFilters,
  type PublicBusinessProfile,
} from '@/lib/business-directory';
import {
  CANONICAL_BUSINESS_DIRECTORY_PATH,
  DEFAULT_BUSINESS_DIRECTORY_URL_STATE,
  MAX_BUSINESS_DIRECTORY_QUERY_LENGTH,
  ROLE_FILTER_GROUPS,
  buildBusinessesDirectoryServerQuery,
  buildBusinessDirectoryHref,
  formatBusinessDirectoryUrlSearch,
  hasBusinessDirectoryUrlParams,
  isBusinessDirectoryPathname,
  isDefaultBusinessDirectoryUrlState,
  mergeBusinessDirectorySearchParams,
  normalizeBusinessDirectoryUrlState,
  parseBusinessDirectoryUrlState,
  resolveRoleFilterGroupBusinessTypes,
  sanitizeBusinessDirectoryPathname,
  sanitizeBusinessDirectoryQuery,
  sanitizeBusinessDirectoryRoleGroup,
  syncBusinessDirectoryHistory,
  type BusinessDirectoryHistoryLike,
  type BusinessDirectoryLocationLike,
} from '../business-directory-url';
import BusinessDirectoryView, {
  buildBusinessDirectoryApiUrl,
} from '../BusinessDirectoryView';
import {
  dynamic as directoryDynamic,
  generateMetadata as generateDirectoryMetadata,
  revalidate as directoryRevalidate,
} from '../../../app/[locale]/businesses/page';
import {
  listPublicBusinesses,
  resetBusinessesTestOverrides,
  setBusinessesTestOverrides,
  type BusinessesClient,
} from '../../../server/rate/businesses';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const businessCompDir = path.resolve(testDir, '..');
const webSrcDir = path.resolve(testDir, '../../..');

const SAMPLE_BUSINESSES: readonly PublicBusinessProfile[] = [
  {
    id: '11111111-1111-4111-8111-111111113816',
    slug: 'fptshop-com-vn',
    name: 'FPT Shop Vietnam',
    legal_name: 'FPT Digital Retail JSC',
    primary_type: 'seller',
    business_roles: ['seller', 'distributor', 'service_provider'],
    country_code: 'VN',
    website_url: 'https://fptshop.com.vn',
    primary_domain: 'fptshop.com.vn',
    additional_domains: [],
    logo_url: null,
    description: 'Nationwide electronics retail chain and warranty center.',
    verification_status: 'verified',
    domain_verified_at: '2026-12-01T00:00:00.000Z',
    verified_at: '2026-12-01T00:00:00.000Z',
    approved_listing_count: 9,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  },
  {
    id: '22222222-2222-4222-8222-222222223816',
    slug: 'vinfastauto-com',
    name: 'VinFast Auto',
    legal_name: 'VinFast Trading and Production JSC',
    primary_type: 'manufacturer',
    business_roles: ['manufacturer', 'brand'],
    country_code: 'VN',
    website_url: 'https://vinfastauto.com',
    primary_domain: 'vinfastauto.com',
    additional_domains: [],
    logo_url: null,
    description: 'Electric vehicle manufacturer and connected mobility brand.',
    verification_status: 'verified',
    domain_verified_at: '2026-12-02T00:00:00.000Z',
    verified_at: '2026-12-02T00:00:00.000Z',
    approved_listing_count: 4,
    created_at: '2026-12-02T00:00:00.000Z',
    updated_at: '2026-12-02T00:00:00.000Z',
  },
];

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

function renderWithIntl(
  locale: 'vi' | 'en' | 'cs',
  element: React.ReactElement
) {
  return renderToStaticMarkup(
    React.createElement(IntlProvider, { locale, messages: {} }, element)
  );
}

function testUrlParserAndRoleMapping() {
  // 1. Clean defaults across string, URLSearchParams, Record, null/undefined.
  assert.deepEqual(
    parseBusinessDirectoryUrlState(''),
    DEFAULT_BUSINESS_DIRECTORY_URL_STATE
  );
  assert.deepEqual(
    parseBusinessDirectoryUrlState(null),
    DEFAULT_BUSINESS_DIRECTORY_URL_STATE
  );
  assert.deepEqual(
    parseBusinessDirectoryUrlState(undefined),
    DEFAULT_BUSINESS_DIRECTORY_URL_STATE
  );
  assert.deepEqual(
    parseBusinessDirectoryUrlState({}),
    DEFAULT_BUSINESS_DIRECTORY_URL_STATE
  );
  assert.deepEqual(
    parseBusinessDirectoryUrlState(new URLSearchParams()),
    DEFAULT_BUSINESS_DIRECTORY_URL_STATE
  );

  // 2. Canonical parsing across all three input shapes.
  assert.deepEqual(
    parseBusinessDirectoryUrlState('?q=fpt&role=manufacturer_brand'),
    { q: 'fpt', role: 'manufacturer_brand' }
  );
  assert.deepEqual(
    parseBusinessDirectoryUrlState(
      new URLSearchParams('q=  fpt%20shop  &role=SELLER_DISTRIBUTOR')
    ),
    { q: 'fpt shop', role: 'seller_distributor' }
  );
  assert.deepEqual(
    parseBusinessDirectoryUrlState(
      '?q=%20fpt%20%20shop%20&role=service_provider'
    ),
    { q: 'fpt shop', role: 'service_provider' }
  );
  assert.deepEqual(
    parseBusinessDirectoryUrlState({
      q: ['  fptshop.com.vn  ', 'ignored-second'],
      role: 'place_operator',
    }),
    { q: 'fptshop.com.vn', role: 'place_operator' }
  );
  assert.deepEqual(
    parseBusinessDirectoryUrlState({
      q: 'VinFast',
      roles: 'manufacturer,brand',
    }),
    { q: 'VinFast', role: 'manufacturer_brand' }
  );

  // 3. Raw BusinessType aliases (single, repeated, comma-separated) map cleanly to groups.
  assert.equal(
    parseBusinessDirectoryUrlState('?role=manufacturer').role,
    'manufacturer_brand'
  );
  assert.equal(
    parseBusinessDirectoryUrlState('?role=brand').role,
    'manufacturer_brand'
  );
  assert.equal(
    parseBusinessDirectoryUrlState('?role=manufacturer&role=brand').role,
    'manufacturer_brand'
  );
  assert.equal(
    parseBusinessDirectoryUrlState('?roles=seller,distributor').role,
    'seller_distributor'
  );
  assert.equal(
    parseBusinessDirectoryUrlState({
      role: ['seller', 'distributor'],
    }).role,
    'seller_distributor'
  );
  assert.equal(
    parseBusinessDirectoryUrlState('?role=developer_contractor').role,
    'developer_contractor'
  );
  assert.equal(parseBusinessDirectoryUrlState('?role=all').role, 'all');

  // 4. Every ROLE_FILTER_GROUPS entry round-trips cleanly through URL and API parser.
  for (const group of ROLE_FILTER_GROUPS) {
    const href = buildBusinessDirectoryHref({ q: 'fpt', role: group.key });
    const parsedUrl = new URL(href, 'https://rate.vn');
    assert.equal(parsedUrl.pathname, CANONICAL_BUSINESS_DIRECTORY_PATH);
    assert.deepEqual(parseBusinessDirectoryUrlState(parsedUrl.search), {
      q: 'fpt',
      role: group.key,
    });
    assert.deepEqual(
      resolveRoleFilterGroupBusinessTypes(group.key),
      group.matches
    );

    const apiUrl = new URL(
      buildBusinessDirectoryApiUrl('fpt', group.key),
      'https://rate.vn'
    );
    const parsedApiRoles = parseBusinessRoleFilters(apiUrl.searchParams);
    assert.deepEqual(parsedApiRoles, { ok: true, roles: group.matches });
  }
}

function testAdversarialAndSecuritySanitization() {
  // 1. Control chars, BiDi override chars, zero-width chars, lone surrogates.
  assert.equal(
    sanitizeBusinessDirectoryQuery(
      '  \u0000\u0007fpt\u202Eshop\u2066\u2069\u200F\u200B\uFEFF\r\n\t.vn  '
    ),
    'fptshop .vn'
  );
  assert.equal(
    sanitizeBusinessDirectoryQuery('safe\uD800broken\uDC00text'),
    'safebrokentext'
  );
  // Bounded query length preserves UTF-16 surrogate pairs (no split surrogate halves).
  const overlongAscii = 'a'.repeat(MAX_BUSINESS_DIRECTORY_QUERY_LENGTH + 150);
  assert.equal(
    sanitizeBusinessDirectoryQuery(overlongAscii).length,
    MAX_BUSINESS_DIRECTORY_QUERY_LENGTH
  );
  const emojiBoundary = `${'a'.repeat(MAX_BUSINESS_DIRECTORY_QUERY_LENGTH - 1)}\uD83D\uDE80`;
  const clippedEmoji = sanitizeBusinessDirectoryQuery(emojiBoundary);
  assert.equal(clippedEmoji.length, MAX_BUSINESS_DIRECTORY_QUERY_LENGTH - 1);
  assert.equal(/[\uD800-\uDFFF]/.test(clippedEmoji), false);

  const massiveRaw = `${' '.repeat(5_000)}fpt`;
  assert.equal(sanitizeBusinessDirectoryQuery(massiveRaw), '');

  // 2. Hostile, unknown, conflicting, or oversized role params fail closed to 'all'.
  const invalidRoleUrls = [
    '?role=other',
    '?role=invalid_role',
    '?role=__proto__',
    '?role=constructor',
    '?role=prototype',
    '?role=manufacturer,evil',
    '?role=manufacturer,,brand',
    '?role=manufacturer&role=service_provider',
    '?role=all&role=brand',
    '?role=manufacturer&roles=seller',
    `?role=${'a'.repeat(300)}`,
    `?${Array.from({ length: 40 }, () => 'role=brand').join('&')}`,
  ];
  for (const qs of invalidRoleUrls) {
    assert.equal(
      parseBusinessDirectoryUrlState(qs).role,
      'all',
      `${qs} must fail closed to 'all'`
    );
  }
  assert.equal(sanitizeBusinessDirectoryRoleGroup('brand\uD800'), 'all');
  assert.equal(sanitizeBusinessDirectoryRoleGroup(['brand', 123]), 'all');

  // 3. Revoked Proxy, throwing getters, inherited prototype properties, non-plain objects.
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  assert.deepEqual(
    parseBusinessDirectoryUrlState(
      revoked.proxy as Record<string, string | undefined>
    ),
    DEFAULT_BUSINESS_DIRECTORY_URL_STATE
  );
  assert.deepEqual(
    normalizeBusinessDirectoryUrlState(
      revoked.proxy as Partial<typeof DEFAULT_BUSINESS_DIRECTORY_URL_STATE>
    ),
    DEFAULT_BUSINESS_DIRECTORY_URL_STATE
  );

  const throwingObj: Record<string, string | undefined> = {};
  Object.defineProperty(throwingObj, 'q', {
    enumerable: true,
    get() {
      throw new Error('q getter boom');
    },
  });
  Object.defineProperty(throwingObj, 'role', {
    enumerable: true,
    get() {
      throw new Error('role getter boom');
    },
  });
  assert.deepEqual(
    parseBusinessDirectoryUrlState(throwingObj),
    DEFAULT_BUSINESS_DIRECTORY_URL_STATE
  );

  const inheritedOnly = Object.create({
    q: 'inherited',
    role: 'manufacturer_brand',
  }) as Record<string, string | undefined>;
  assert.deepEqual(
    parseBusinessDirectoryUrlState(inheritedOnly),
    DEFAULT_BUSINESS_DIRECTORY_URL_STATE
  );
  assert.deepEqual(
    parseBusinessDirectoryUrlState(
      new Date() as unknown as Record<string, string | undefined>
    ),
    DEFAULT_BUSINESS_DIRECTORY_URL_STATE
  );

  // 4. Open-redirect and locale-prefix rejection on pathnames & hashes.
  for (const unsafePath of [
    '//evil.com/businesses',
    'https://evil.com/businesses',
    'javascript:alert(1)',
    '/businesses\\..\\admin',
    '/businesses/cellphones-com-vn',
    '/businesses?q=1',
    '/businesses#frag',
    '/business',
    '',
  ]) {
    assert.equal(
      isBusinessDirectoryPathname(unsafePath),
      false,
      `${unsafePath} must not be accepted as a directory pathname`
    );
    assert.equal(
      sanitizeBusinessDirectoryPathname(unsafePath),
      CANONICAL_BUSINESS_DIRECTORY_PATH
    );
  }
  assert.equal(isBusinessDirectoryPathname('/businesses'), true);
  assert.equal(isBusinessDirectoryPathname('/businesses/'), true);
  assert.equal(
    sanitizeBusinessDirectoryPathname('/en/businesses'),
    CANONICAL_BUSINESS_DIRECTORY_PATH
  );
  assert.equal(
    sanitizeBusinessDirectoryPathname('/vi/businesses'),
    CANONICAL_BUSINESS_DIRECTORY_PATH
  );
  assert.equal(
    sanitizeBusinessDirectoryPathname('/cs/businesses'),
    CANONICAL_BUSINESS_DIRECTORY_PATH
  );

  assert.equal(
    buildBusinessDirectoryHref(
      { q: 'fpt', role: 'manufacturer_brand' },
      { basePath: '//evil.com/phish', hash: 'javascript:alert(1)' }
    ),
    '/businesses?q=fpt&role=manufacturer_brand'
  );

  // 5. DoS / unbounded input bounds: 1M repeated '&', multi-MB query/preserved values,
  //    oversized dense role arrays, and mixed-type role arrays fail closed in bounded time.
  const ampFlood = `?${'&'.repeat(1_000_000)}q=fpt&role=brand`;
  assert.deepEqual(
    parseBusinessDirectoryUrlState(ampFlood),
    DEFAULT_BUSINESS_DIRECTORY_URL_STATE
  );
  assert.equal(
    mergeBusinessDirectorySearchParams(
      ampFlood,
      DEFAULT_BUSINESS_DIRECTORY_URL_STATE
    ).toString(),
    ''
  );

  const giantQuery = `?q=${'a'.repeat(500_000)}&role=brand`;
  const parsedGiant = parseBusinessDirectoryUrlState(giantQuery);
  assert.equal(parsedGiant.q.length, MAX_BUSINESS_DIRECTORY_QUERY_LENGTH);
  assert.equal(parsedGiant.role, 'all');

  const giantPreserved = mergeBusinessDirectorySearchParams(
    `?utm_source=ok&blob=${'x'.repeat(500_000)}`,
    { q: 'fpt', role: 'all' }
  );
  assert.equal(giantPreserved.get('utm_source'), 'ok');
  assert.equal(giantPreserved.has('blob'), false);
  assert.equal(giantPreserved.get('q'), 'fpt');

  const denseRoleFlood = Array.from({ length: 100_000 }, () => 'brand');
  assert.deepEqual(parseBusinessDirectoryUrlState({ role: denseRoleFlood }), {
    q: '',
    role: 'all',
  });
  assert.deepEqual(
    parseBusinessDirectoryUrlState({
      role: ['brand', 123] as unknown as string[],
    }),
    { q: '', role: 'all' }
  );
}

function testSerializationAndHistorySync() {
  // 1. Clean empty defaults omit params, preserve tracking params & valid hash.
  assert.equal(
    buildBusinessDirectoryHref(DEFAULT_BUSINESS_DIRECTORY_URL_STATE),
    '/businesses'
  );
  assert.equal(formatBusinessDirectoryUrlSearch({ q: '   ', role: 'all' }), '');
  assert.equal(
    isDefaultBusinessDirectoryUrlState({ q: '  ', role: 'all' }),
    true
  );
  assert.equal(
    isDefaultBusinessDirectoryUrlState({ q: 'fpt', role: 'all' }),
    false
  );
  assert.equal(hasBusinessDirectoryUrlParams('?utm_source=fb'), false);
  assert.equal(hasBusinessDirectoryUrlParams('?q=fpt'), true);
  assert.equal(hasBusinessDirectoryUrlParams('?role=brand'), true);
  assert.equal(
    hasBusinessDirectoryUrlParams('?roles=seller,distributor'),
    true
  );

  assert.equal(
    buildBusinessDirectoryHref(
      { q: '  fpt   shop  ', role: 'seller_distributor' },
      {
        currentSearch: '?utm_source=fb&roles=seller,distributor&role=old',
        hash: '#directory',
      }
    ),
    '/businesses?utm_source=fb&q=fpt+shop&role=seller_distributor#directory'
  );

  const clearedParams = mergeBusinessDirectorySearchParams(
    '?utm_campaign=launch&q=fpt&role=manufacturer_brand&roles=brand',
    DEFAULT_BUSINESS_DIRECTORY_URL_STATE
  );
  assert.equal(clearedParams.toString(), 'utm_campaign=launch');

  // 2. history.replaceState sync: no-op on clean default or non-directory route;
  //    updates cleanly preserving history.state, tracking params, and hash.
  const replaceCalls: Array<{
    state: unknown;
    url: string | URL | null | undefined;
  }> = [];
  const mockHistory: BusinessDirectoryHistoryLike = {
    state: { scrollY: 42 },
    replaceState(state, _unused, url) {
      replaceCalls.push({ state, url });
    },
  };

  assert.equal(
    syncBusinessDirectoryHistory(
      { pathname: '/businesses', search: '?utm_source=fb', hash: '' },
      mockHistory,
      DEFAULT_BUSINESS_DIRECTORY_URL_STATE
    ),
    false
  );
  assert.equal(replaceCalls.length, 0);

  // Never clobber another route (e.g. /businesses/[slug] or open redirect path)
  assert.equal(
    syncBusinessDirectoryHistory(
      { pathname: '/businesses/fptshop-com-vn', search: '', hash: '' },
      mockHistory,
      { q: 'fpt', role: 'all' }
    ),
    false
  );
  assert.equal(
    syncBusinessDirectoryHistory(
      { pathname: '//evil.com/businesses', search: '', hash: '' },
      mockHistory,
      { q: 'fpt', role: 'all' }
    ),
    false
  );
  assert.equal(replaceCalls.length, 0);

  // Apply filter updates URL and preserves tracking param + hash + history.state
  assert.equal(
    syncBusinessDirectoryHistory(
      { pathname: '/businesses', search: '?utm_source=fb', hash: '#list' },
      mockHistory,
      { q: 'fpt', role: 'manufacturer_brand' }
    ),
    true
  );
  assert.deepEqual(replaceCalls[0], {
    state: { scrollY: 42 },
    url: '/businesses?utm_source=fb&q=fpt&role=manufacturer_brand#list',
  });

  // Identical canonical URL is a no-op
  assert.equal(
    syncBusinessDirectoryHistory(
      {
        pathname: '/businesses',
        search: '?utm_source=fb&q=fpt&role=manufacturer_brand',
        hash: '#list',
      },
      mockHistory,
      { q: 'fpt', role: 'manufacturer_brand' }
    ),
    false
  );
  assert.equal(replaceCalls.length, 1);

  // Canonicalize legacy raw role alias (?roles=seller,distributor -> ?role=seller_distributor)
  assert.equal(
    syncBusinessDirectoryHistory(
      {
        pathname: '/businesses',
        search: '?roles=seller,distributor',
        hash: '',
      },
      mockHistory,
      { q: '', role: 'seller_distributor' }
    ),
    true
  );
  assert.equal(replaceCalls[1]?.url, '/businesses?role=seller_distributor');

  // Clear empty defaults back to clean /businesses
  assert.equal(
    syncBusinessDirectoryHistory(
      { pathname: '/businesses', search: '?q=&role=invalid', hash: '' },
      mockHistory,
      DEFAULT_BUSINESS_DIRECTORY_URL_STATE
    ),
    true
  );
  assert.equal(replaceCalls[2]?.url, '/businesses');

  // Throwing replaceState fails closed cleanly
  const throwingHistory: BusinessDirectoryHistoryLike = {
    state: null,
    replaceState() {
      throw new Error('SecurityError');
    },
  };
  assert.equal(
    syncBusinessDirectoryHistory(
      { pathname: '/businesses', search: '', hash: '' },
      throwingHistory,
      { q: 'fpt', role: 'all' }
    ),
    false
  );

  // Invalid location host object fails closed cleanly
  assert.equal(
    syncBusinessDirectoryHistory(
      null as unknown as BusinessDirectoryLocationLike,
      mockHistory,
      { q: 'fpt', role: 'all' }
    ),
    false
  );
}

async function testSsrHydrationMetadataAndServerFiltering() {
  // 1. BusinessDirectoryView hydrates initialQuery & initialRoleGroup cleanly in SSR across locales.
  for (const locale of ['vi', 'en', 'cs'] as const) {
    const html = renderWithIntl(
      locale,
      React.createElement(BusinessDirectoryView, {
        locale,
        initialBusinesses: [SAMPLE_BUSINESSES[1]!],
        initialTotal: 1,
        initialQuery: '  VinFast  ',
        initialRoleGroup: 'manufacturer_brand',
      })
    );
    assert.ok(
      html.includes('value="VinFast"'),
      `${locale}: SSR search input must hydrate initialQuery`
    );
    assert.match(
      html,
      /aria-pressed="true"[^>]*data-testid="business-role-filter-manufacturer_brand"|data-testid="business-role-filter-manufacturer_brand"[^>]*aria-pressed="true"/,
      `${locale}: SSR active role filter pill must render aria-pressed="true"`
    );
    assert.match(
      html,
      /aria-pressed="false"[^>]*data-testid="business-role-filter-all"|data-testid="business-role-filter-all"[^>]*aria-pressed="false"/,
      `${locale}: SSR default 'all' pill must render aria-pressed="false" when another role is active`
    );
    assert.ok(
      html.includes('data-testid="business-card-vinfastauto-com"'),
      `${locale}: SSR must render filtered business card`
    );
    assert.doesNotMatch(
      html,
      /\/10(?:\.0)?\b|\bout of 10\b|thang 10/i,
      `${locale}: SSR HTML must preserve 5-star ratings only`
    );
    assert.doesNotMatch(
      html,
      /[\u2013\u2014]|&[mn]dash;/i,
      `${locale}: SSR HTML must contain zero em/en-dashes`
    );
    assert.doesNotMatch(
      html,
      /(?:^|[\s"'`])(?:row|col-lg-\d+|col-md-\d+|d-flex|form-control|bg-white|bg-light|text-dark|rounded-3)(?=[\s"'`]|$)/,
      `${locale}: SSR HTML must not contain legacy Bootstrap classes`
    );
  }

  // 2. generateMetadata keeps cookie-only canonical /businesses and sets noindex on filtered queries.
  assert.equal(directoryDynamic, 'force-dynamic');
  assert.equal(directoryRevalidate, 300);
  const cleanMeta = await generateDirectoryMetadata({
    params: Promise.resolve({ locale: 'en' }),
  });
  assert.equal(cleanMeta.alternates?.canonical, 'https://rate.vn/businesses');
  assert.equal(
    typeof cleanMeta.robots === 'object' && cleanMeta.robots !== null
      ? cleanMeta.robots.index
      : undefined,
    true
  );

  const filteredMeta = await generateDirectoryMetadata({
    params: Promise.resolve({ locale: 'en' }),
    searchParams: Promise.resolve({ q: 'fpt', role: 'manufacturer_brand' }),
  });
  assert.equal(
    filteredMeta.alternates?.canonical,
    'https://rate.vn/businesses'
  );
  assert.deepEqual(filteredMeta.robots, { index: false, follow: true });

  // 3. BusinessesDirectoryPage passes validated q and roles into listPublicBusinesses on SSR.
  const recordedFilters: Array<{
    overlaps?: readonly string[];
    orExpr?: string;
  }> = [];

  const mockClient = {
    schema() {
      return {
        from(table: string) {
          const state: { overlaps?: readonly string[]; orExpr?: string } = {};
          const builder = {
            select() {
              return builder;
            },
            eq() {
              return builder;
            },
            in() {
              return Promise.resolve({ data: [], error: null });
            },
            overlaps(_col: string, values: readonly string[]) {
              state.overlaps = values;
              return builder;
            },
            or(expr: string) {
              state.orExpr = expr;
              return builder;
            },
            order() {
              return builder;
            },
            range() {
              if (table === 'businesses') {
                recordedFilters.push(state);
                const rows = SAMPLE_BUSINESSES.filter((biz) => {
                  const roleMatch =
                    !state.overlaps ||
                    biz.business_roles.some((r) => state.overlaps!.includes(r));
                  const qMatch = !state.orExpr
                    ? true
                    : state.orExpr.toLowerCase().includes('vinfast')
                      ? biz.slug.includes('vinfast')
                      : state.orExpr.toLowerCase().includes('fpt')
                        ? biz.slug.includes('fpt')
                        : true;
                  return roleMatch && qMatch;
                });
                return Promise.resolve({
                  data: rows,
                  count: rows.length,
                  error: null,
                });
              }
              return Promise.resolve({ data: [], count: 0, error: null });
            },
          };
          return builder;
        },
      };
    },
  } as unknown as BusinessesClient;

  setBusinessesTestOverrides({ readClient: mockClient });
  try {
    const firstQuery = buildBusinessesDirectoryServerQuery({
      q: '  VinFast\u202E  ',
      role: 'manufacturer_brand',
    });
    const directory = await listPublicBusinesses({
      q: firstQuery.q,
      roles: firstQuery.roles,
      limit: firstQuery.limit,
      offset: firstQuery.offset,
    });
    assert.deepEqual(firstQuery.initialUrlState, {
      q: 'VinFast',
      role: 'manufacturer_brand',
    });
    assert.equal(recordedFilters.length, 1);
    assert.deepEqual(recordedFilters[0]?.overlaps, ['manufacturer', 'brand']);
    assert.ok(
      recordedFilters[0]?.orExpr?.includes('VinFast'),
      'SSR query must pass sanitized q into listPublicBusinesses'
    );
    assert.deepEqual(
      directory.businesses.map((b) => b.slug),
      ['vinfastauto-com']
    );
    assert.equal(directory.total, 1);

    const aliasQuery = buildBusinessesDirectoryServerQuery({
      q: 'fpt',
      roles: 'seller,distributor',
    });
    const aliasDir = await listPublicBusinesses({
      q: aliasQuery.q,
      roles: aliasQuery.roles,
      limit: aliasQuery.limit,
      offset: aliasQuery.offset,
    });
    assert.deepEqual(aliasQuery.initialUrlState, {
      q: 'fpt',
      role: 'seller_distributor',
    });
    assert.deepEqual(recordedFilters[1]?.overlaps, ['seller', 'distributor']);
    assert.deepEqual(
      aliasDir.businesses.map((b) => b.slug),
      ['fptshop-com-vn']
    );
  } finally {
    resetBusinessesTestOverrides();
  }
}

function testSourceHygiene() {
  const files = [
    [
      'business-directory-url.ts',
      path.join(businessCompDir, 'business-directory-url.ts'),
    ],
    [
      'BusinessDirectoryView.tsx',
      path.join(businessCompDir, 'BusinessDirectoryView.tsx'),
    ],
    [
      'businesses/page.tsx',
      path.join(webSrcDir, 'app/[locale]/businesses/page.tsx'),
    ],
  ] as const;

  for (const [label, filePath] of files) {
    const src = readFileSync(filePath, 'utf8');
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${label} must contain zero em-dashes or en-dashes`
    );
    assert.doesNotMatch(
      src,
      /\blocalStorage\b|\bsessionStorage\b/,
      `${label} must not access Web Storage`
    );
    assert.doesNotMatch(
      src,
      /\/10(?:\.0)?\b|\bout of 10\b|thang 10/i,
      `${label} must not contain 10-point score text`
    );
  }
}

async function main() {
  testUrlParserAndRoleMapping();
  testAdversarialAndSecuritySanitization();
  testSerializationAndHistorySync();
  await testSsrHydrationMetadataAndServerFiltering();
  testSourceHygiene();
  console.log('✅ business directory URL & SSR state suite passed');
}

void main();
