import assert from 'node:assert/strict';
import type { ChainBranchesPayload } from '@repo/shared-data/rules';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const CHAIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BRANCH_ID_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const BRANCH_ID_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const BASE_PATH = '/api/v1/rate/chains/highlands-coffee/branches';

function buildUrl(pathAndQuery: string): string {
  return `https://rate.vn${pathAndQuery}`;
}

function makeNullProto<T extends Record<string, unknown>>(obj: T): T {
  return Object.assign(Object.create(null) as T, obj);
}

async function withPollutedPrototype(
  target: object,
  props: Record<string, unknown>,
  fn: () => Promise<void> | void
): Promise<void> {
  const protoRecord = target as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const keys = Object.keys(props);
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(target, key));
  }
  try {
    for (const key of keys) {
      Object.defineProperty(protoRecord, key, {
        value: props[key],
        configurable: true,
        writable: true,
      });
    }
    await fn();
  } finally {
    for (const key of keys) {
      const desc = saved.get(key);
      if (desc) {
        Object.defineProperty(protoRecord, key, desc);
      } else {
        delete protoRecord[key];
      }
    }
  }
}

function makeBranch(overrides?: Record<string, unknown>) {
  return {
    item_id: BRANCH_ID_1,
    slug: 'highlands-dong-khoi',
    name: 'Highlands Coffee Dong Khoi',
    category_slug: 'cafes',
    thumbnail_url: null,
    rating_score: 4.5,
    user_rating_weighted: 4.4,
    authentic_review_count: 18,
    expert_rating: 8.4,
    expert_source_count: 1,
    address: '100 Dong Khoi, Quan 1',
    province_code: 'ho-chi-minh',
    district_code: 'quan-1',
    price_min: 45000,
    price_max: 75000,
    price_tier: '$$',
    price_unit: 'VND',
    opening_hours: '07:00-22:30',
    phone: '02812345678',
    star_rating: 4.5,
    ...overrides,
  };
}

function makePayload(
  overrides?: Record<string, unknown>
): ChainBranchesPayload {
  return {
    total: 1,
    filtered_total: 1,
    limit: 24,
    offset: 0,
    provinces: [{ code: 'ho-chi-minh', count: 1 }],
    districts: [{ code: 'quan-1', province_code: 'ho-chi-minh', count: 1 }],
    branches: [makeBranch()],
    ...overrides,
  } as ChainBranchesPayload;
}

class CustomClassContainer {
  province = 'ha-noi';
  district = 'ba-dinh';
  sort = 'name_asc';
  limit = 10;
  offset = 5;
  slug = 'custom-class-slug';
  url = buildUrl(BASE_PATH);
  id = CHAIN_ID;
  name = 'Custom Chain';
  categorySlug = 'banks';
  branches = [makeBranch()];
  provinces = [{ code: 'ha-noi', count: 1 }];
  districts = [{ code: 'ba-dinh', province_code: 'ha-noi', count: 1 }];
  code = 'CUSTOM_CLASS_ERR';
  message = 'Custom class failure';
  status = 502;
}

async function testQueryParamParsing(
  parseChainBranchesQueryParams: typeof import('../chain-branches-api').parseChainBranchesQueryParams
): Promise<void> {
  // 1. Defaults on empty URLSearchParams, plain object, and null-prototype object
  const expectedDefaults = {
    ok: true,
    params: {
      provinceCode: null,
      districtCode: null,
      sort: 'rating_desc',
      limit: 24,
      offset: 0,
    },
  };
  assert.deepEqual(
    parseChainBranchesQueryParams(new URLSearchParams()),
    expectedDefaults
  );
  assert.deepEqual(parseChainBranchesQueryParams({}), expectedDefaults);
  assert.deepEqual(
    parseChainBranchesQueryParams(makeNullProto({})),
    expectedDefaults
  );

  // 2. Valid params across URLSearchParams, plain object, and Object.create(null)
  const validQueryInput = {
    province: '  Ho-Chi-Minh  ',
    district: '  Quan-1  ',
    sort: 'REVIEWS_DESC',
    limit: '15',
    offset: '30',
  };
  const expectedValid = {
    ok: true,
    params: {
      provinceCode: 'ho-chi-minh',
      districtCode: 'quan-1',
      sort: 'reviews_desc',
      limit: 15,
      offset: 30,
    },
  };
  assert.deepEqual(
    parseChainBranchesQueryParams(new URLSearchParams(validQueryInput)),
    expectedValid
  );
  assert.deepEqual(
    parseChainBranchesQueryParams(validQueryInput),
    expectedValid
  );
  assert.deepEqual(
    parseChainBranchesQueryParams(makeNullProto(validQueryInput)),
    expectedValid
  );
  assert.deepEqual(
    parseChainBranchesQueryParams(
      makeNullProto({
        province: 'ha-noi',
        district: 'hoan-kiem',
        sort: 'name_asc',
        limit: 100,
        offset: 100_000,
      })
    ),
    {
      ok: true,
      params: {
        provinceCode: 'ha-noi',
        districtCode: 'hoan-kiem',
        sort: 'name_asc',
        limit: 100,
        offset: 100_000,
      },
    }
  );

  // 3. District without province is ignored when valid, rejected when invalid
  assert.deepEqual(
    parseChainBranchesQueryParams(makeNullProto({ district: 'quan-1' })),
    expectedDefaults
  );
  assert.equal(
    parseChainBranchesQueryParams(makeNullProto({ district: '../bad' })).ok,
    false
  );

  // 4. Empty/whitespace string values fall back to defaults
  assert.deepEqual(
    parseChainBranchesQueryParams({
      province: '   ',
      district: '',
      sort: '  ',
      limit: '   ',
      offset: '',
    }),
    expectedDefaults
  );

  // 5. Invalid field values
  for (const invalidInput of [
    { province: '../bad' },
    { province: 123 },
    { province: ['ho-chi-minh'] },
    { district: 456 },
    { district: ['quan-1'] },
    { sort: 'unknown_sort' },
    { sort: 123 },
    { sort: ['rating_desc'] },
    { limit: '0' },
    { limit: 0 },
    { limit: -1 },
    { limit: '101' },
    { limit: 101 },
    { limit: '1.5' },
    { limit: 1.5 },
    { limit: '0x10' },
    { limit: 'NaN' },
    { limit: Number.NaN },
    { limit: Number.POSITIVE_INFINITY },
    { limit: true },
    { limit: ['10'] },
    { offset: '-1' },
    { offset: -1 },
    { offset: '100001' },
    { offset: 100001 },
    { offset: '2.5' },
    { offset: 2.5 },
    { offset: '0x10' },
    { offset: false },
    { offset: {} },
  ]) {
    const plainRes = parseChainBranchesQueryParams(invalidInput);
    const nullProtoRes = parseChainBranchesQueryParams(
      makeNullProto(invalidInput)
    );
    assert.equal(plainRes.ok, false);
    assert.equal(nullProtoRes.ok, false);
  }

  // 6. Non-plain-record query containers (arrays, primitives, class instances) are safely ignored
  for (const malformedBag of [
    null,
    undefined,
    'province=ha-noi',
    123,
    true,
    [],
    Object.assign(['ho-chi-minh'], { province: 'ho-chi-minh', limit: '5' }),
    new Date(),
    new Map([['province', 'ha-noi']]),
    new CustomClassContainer(),
  ]) {
    assert.deepEqual(
      parseChainBranchesQueryParams(
        malformedBag as unknown as Parameters<
          typeof parseChainBranchesQueryParams
        >[0]
      ),
      expectedDefaults
    );
  }

  // 7. Object.prototype pollution is ignored across all query input shapes
  await withPollutedPrototype(
    Object.prototype,
    {
      province: 'polluted-province',
      district: 'polluted-district',
      sort: 'invalid-polluted-sort',
      limit: '999',
      offset: '999',
    },
    () => {
      assert.deepEqual(
        parseChainBranchesQueryParams(new URLSearchParams()),
        expectedDefaults
      );
      assert.deepEqual(parseChainBranchesQueryParams({}), expectedDefaults);
      assert.deepEqual(
        parseChainBranchesQueryParams(makeNullProto({})),
        expectedDefaults
      );
      assert.deepEqual(
        parseChainBranchesQueryParams([] as unknown as Record<string, unknown>),
        expectedDefaults
      );
    }
  );
}

async function testHandleChainBranchesGetGuards(
  handleChainBranchesGet: typeof import('../chain-branches-api').handleChainBranchesGet
): Promise<void> {
  // 1. Parity between plain objects and Object.create(null) for context, params, deps, chain, payload, rows
  const plainReq = new Request(
    buildUrl(`${BASE_PATH}?province=ho-chi-minh&district=quan-1&locale=en`)
  );
  const plainRes = await handleChainBranchesGet(
    plainReq,
    { params: Promise.resolve({ slug: 'highlands-coffee' }) },
    {
      resolveChain: async (slug) => ({
        id: CHAIN_ID,
        slug,
        name: 'Highlands Coffee',
        categorySlug: 'chains',
      }),
      readBranches: async () =>
        makePayload({
          branches: [
            makeBranch({
              item_id: BRANCH_ID_2,
              slug: 'samsung-qa65qn70h',
              name: 'Tivi Samsung QA65QN70H',
              category_slug: 'tvs',
            }),
          ],
        }),
    }
  );
  assert.equal(plainRes.status, 200);
  const plainBody = (await plainRes.json()) as Record<string, unknown>;

  const nullProtoReq = makeNullProto({
    url: buildUrl(
      `${BASE_PATH}?province=ho-chi-minh&district=quan-1&locale=en`
    ),
  }) as unknown as Request;
  const nullProtoRes = await handleChainBranchesGet(
    nullProtoReq,
    makeNullProto({
      params: Promise.resolve(makeNullProto({ slug: 'highlands-coffee' })),
    }),
    makeNullProto({
      resolveChain: async (slug: string) =>
        makeNullProto({
          id: CHAIN_ID,
          slug,
          name: 'Highlands Coffee',
          categorySlug: 'chains' as const,
        }),
      readBranches: async () =>
        makeNullProto({
          total: 1,
          filtered_total: 1,
          limit: 24,
          offset: 0,
          provinces: [makeNullProto({ code: 'ho-chi-minh', count: 1 })],
          districts: [
            makeNullProto({
              code: 'quan-1',
              province_code: 'ho-chi-minh',
              count: 1,
            }),
          ],
          branches: [
            makeNullProto(
              makeBranch({
                item_id: BRANCH_ID_2,
                slug: 'samsung-qa65qn70h',
                name: 'Tivi Samsung QA65QN70H',
                category_slug: 'tvs',
              })
            ),
          ],
        }) as unknown as ChainBranchesPayload,
    })
  );
  assert.equal(nullProtoRes.status, 200);
  const nullProtoBody = (await nullProtoRes.json()) as Record<string, unknown>;
  assert.deepEqual(nullProtoBody, plainBody);

  // 2. Slug, context, and request validation & prototype pollution guards
  for (const badSlug of [
    '',
    '  ',
    '..bad',
    'bad.',
    '__proto__',
    'constructor',
    'prototype',
    'null',
    'undefined',
    'nan',
    'none',
    'a'.repeat(121),
  ]) {
    const res = await handleChainBranchesGet(new Request(buildUrl(BASE_PATH)), {
      params: Promise.resolve({ slug: badSlug }),
    });
    assert.equal(res.status, 400);
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
  }

  await withPollutedPrototype(
    Object.prototype,
    {
      params: Promise.resolve({ slug: 'highlands-coffee' }),
      slug: 'highlands-coffee',
      url: buildUrl(BASE_PATH),
    },
    async () => {
      for (const badContext of [
        null,
        undefined,
        [],
        'highlands-coffee',
        {},
        makeNullProto({}),
        { params: Promise.resolve([]) },
        { params: Promise.resolve(null) },
        { params: Promise.resolve(new CustomClassContainer()) },
        new CustomClassContainer(),
      ]) {
        const res = await handleChainBranchesGet(
          new Request(buildUrl(BASE_PATH)),
          badContext as unknown as { params: Promise<{ slug: string }> }
        );
        assert.equal(res.status, 400);
        assert.equal(res.headers.get('Cache-Control'), 'no-store');
      }

      for (const badReq of [
        null,
        undefined,
        [],
        'not-a-request',
        {},
        makeNullProto({}),
        { url: 'not-a-valid-url' },
        new CustomClassContainer(),
      ]) {
        const res = await handleChainBranchesGet(badReq as unknown as Request, {
          params: Promise.resolve({ slug: 'highlands-coffee' }),
        });
        assert.equal(res.status, 400);
        assert.equal(res.headers.get('Cache-Control'), 'no-store');
      }
    }
  );

  // 3. Array/non-plain deps and inherited Object.prototype deps are safely ignored
  let pollutedResolveCalls = 0;
  let pollutedReadBranchesCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch;

  try {
    await withPollutedPrototype(
      Object.prototype,
      {
        resolveChain: async () => {
          pollutedResolveCalls += 1;
          return {
            id: CHAIN_ID,
            slug: 'polluted',
            name: 'Polluted',
            categorySlug: 'chains',
          };
        },
        readBranches: async () => {
          pollutedReadBranchesCalls += 1;
          return makePayload();
        },
      },
      async () => {
        const arrayDeps = Object.assign([], {
          resolveChain: async () => ({
            id: CHAIN_ID,
            slug: 'highlands-coffee',
            name: 'Array Deps Chain',
          }),
        });
        const arrayDepsRes = await handleChainBranchesGet(
          new Request(buildUrl(BASE_PATH)),
          { params: Promise.resolve({ slug: 'highlands-coffee' }) },
          arrayDeps as unknown as Parameters<typeof handleChainBranchesGet>[2]
        );
        assert.equal(arrayDepsRes.status, 404);
        assert.equal(pollutedResolveCalls, 0);

        const emptyDepsRes = await handleChainBranchesGet(
          new Request(buildUrl(BASE_PATH)),
          { params: Promise.resolve({ slug: 'highlands-coffee' }) },
          {}
        );
        assert.equal(emptyDepsRes.status, 404);
        assert.equal(pollutedResolveCalls, 0);

        const nonFnDepsRes = await handleChainBranchesGet(
          new Request(buildUrl(BASE_PATH)),
          { params: Promise.resolve({ slug: 'highlands-coffee' }) },
          {
            resolveChain: 'not-a-function',
            readBranches: 123,
          } as unknown as Parameters<typeof handleChainBranchesGet>[2]
        );
        assert.equal(nonFnDepsRes.status, 404);
        assert.equal(pollutedResolveCalls, 0);

        const noReadBranchesRes = await handleChainBranchesGet(
          new Request(buildUrl(BASE_PATH)),
          { params: Promise.resolve({ slug: 'highlands-coffee' }) },
          {
            resolveChain: async () => ({
              id: CHAIN_ID,
              slug: 'highlands-coffee',
              name: 'Highlands Coffee',
              categorySlug: 'chains',
            }),
          }
        );
        assert.equal(noReadBranchesRes.status, 200);
        assert.equal(pollutedReadBranchesCalls, 0);
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 4. Chain record guards (non-plain, missing fields, polluted prototype)
  await withPollutedPrototype(
    Object.prototype,
    {
      id: CHAIN_ID,
      slug: 'polluted-chain',
      name: 'Polluted Chain',
      categorySlug: 'banks',
    },
    async () => {
      for (const badChain of [
        null,
        undefined,
        [],
        'highlands-coffee',
        {},
        makeNullProto({}),
        { id: '', slug: 'a', name: 'A' },
        { id: CHAIN_ID, slug: 'a' },
        new CustomClassContainer(),
      ]) {
        const res = await handleChainBranchesGet(
          new Request(buildUrl(BASE_PATH)),
          { params: Promise.resolve({ slug: 'highlands-coffee' }) },
          {
            resolveChain: async () => badChain as never,
          }
        );
        assert.equal(res.status, 404);
        assert.equal(res.headers.get('Cache-Control'), 'no-store');
      }

      // Missing categorySlug must default to 'chains', ignoring Object.prototype.categorySlug
      const defaultCategoryRes = await handleChainBranchesGet(
        new Request(buildUrl(BASE_PATH)),
        { params: Promise.resolve({ slug: 'highlands-coffee' }) },
        {
          resolveChain: async () =>
            makeNullProto({
              id: CHAIN_ID,
              slug: 'highlands-coffee',
              name: 'Highlands Coffee',
            }),
          readBranches: async () => makePayload({ branches: [] }),
        }
      );
      assert.equal(defaultCategoryRes.status, 200);
      const defaultCategoryBody = (await defaultCategoryRes.json()) as {
        chain: { category_slug: string };
      };
      assert.equal(defaultCategoryBody.chain.category_slug, 'chains');
    }
  );

  // 5. Payload, sparse array, non-plain rows, and prototype pollution guards
  for (const badPayload of [
    null,
    undefined,
    [],
    'not-a-payload',
    123,
    new CustomClassContainer(),
  ]) {
    const res = await handleChainBranchesGet(
      new Request(buildUrl(`${BASE_PATH}?limit=12&offset=4`)),
      { params: Promise.resolve({ slug: 'highlands-coffee' }) },
      {
        resolveChain: async () => ({
          id: CHAIN_ID,
          slug: 'highlands-coffee',
          name: 'Highlands Coffee',
        }),
        readBranches: async () => badPayload as never,
      }
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      data: ChainBranchesPayload;
    };
    assert.deepEqual(body.data, {
      total: 0,
      filtered_total: 0,
      limit: 12,
      offset: 4,
      provinces: [],
      districts: [],
      branches: [],
    });
  }

  // Sparse array + polluted Array.prototype index + non-plain branch entries + Object.prototype pollution
  const sparseBranches: unknown[] = [];
  sparseBranches.length = 2;
  sparseBranches[1] = makeBranch({
    item_id: BRANCH_ID_2,
    slug: 'cafes-2',
    name: 'Cafe 2',
  });

  const frozenBranch = Object.freeze(
    makeNullProto(
      makeBranch({
        item_id: BRANCH_ID_1,
        slug: 'cafes-1',
        name: 'Cafe 1',
      })
    )
  );

  const mixedBranches: unknown[] = [
    null,
    'bad',
    ['array-row'],
    new CustomClassContainer(),
    frozenBranch,
  ];
  mixedBranches.length = 7;
  mixedBranches[6] = makeBranch({
    item_id: BRANCH_ID_2,
    slug: 'cafes-2',
    name: 'Cafe 2',
  });

  await withPollutedPrototype(
    Array.prototype,
    {
      0: makeBranch({
        item_id: BRANCH_ID_1,
        slug: 'polluted-array-index',
        name: 'Polluted Array Index',
      }),
      5: makeBranch({
        item_id: BRANCH_ID_1,
        slug: 'polluted-array-index-5',
        name: 'Polluted Array Index 5',
      }),
    },
    async () => {
      await withPollutedPrototype(
        Object.prototype,
        {
          total: 999,
          filtered_total: 999,
          limit: 99,
          offset: 99,
          provinces: [{ code: 'polluted', count: 99 }],
          districts: [
            { code: 'polluted', province_code: 'polluted', count: 99 },
          ],
          branches: [makeBranch({ name: 'Polluted Branch' })],
          name: 'Polluted Row Name',
          slug: 'polluted-row-slug',
          category_slug: 'tvs',
        },
        async () => {
          const emptyPayloadRes = await handleChainBranchesGet(
            new Request(buildUrl(`${BASE_PATH}?limit=10&offset=2`)),
            { params: Promise.resolve({ slug: 'highlands-coffee' }) },
            {
              resolveChain: async () => ({
                id: CHAIN_ID,
                slug: 'highlands-coffee',
                name: 'Highlands Coffee',
              }),
              readBranches: async () =>
                makeNullProto({}) as unknown as ChainBranchesPayload,
            }
          );
          assert.equal(emptyPayloadRes.status, 200);
          const emptyPayloadBody = (await emptyPayloadRes.json()) as {
            data: ChainBranchesPayload;
          };
          assert.deepEqual(emptyPayloadBody.data, {
            total: 0,
            filtered_total: 0,
            limit: 10,
            offset: 2,
            provinces: [],
            districts: [],
            branches: [],
          });

          const sparseRes = await handleChainBranchesGet(
            new Request(buildUrl(BASE_PATH)),
            { params: Promise.resolve({ slug: 'highlands-coffee' }) },
            {
              resolveChain: async () => ({
                id: CHAIN_ID,
                slug: 'highlands-coffee',
                name: 'Highlands Coffee',
              }),
              readBranches: async () =>
                ({
                  total: 1,
                  filtered_total: 1,
                  limit: 24,
                  offset: 0,
                  provinces: [],
                  districts: [],
                  branches: sparseBranches,
                }) as unknown as ChainBranchesPayload,
            }
          );
          assert.equal(sparseRes.status, 200);
          const sparseBody = (await sparseRes.json()) as {
            data: { branches: Array<{ slug: string }> };
          };
          assert.deepEqual(
            sparseBody.data.branches.map((b) => b.slug),
            ['cafes-2']
          );

          const mixedRes = await handleChainBranchesGet(
            new Request(buildUrl(BASE_PATH)),
            { params: Promise.resolve({ slug: 'highlands-coffee' }) },
            {
              resolveChain: async () => ({
                id: CHAIN_ID,
                slug: 'highlands-coffee',
                name: 'Highlands Coffee',
              }),
              readBranches: async () =>
                ({
                  total: -5,
                  filtered_total: 'bad',
                  limit: 0,
                  offset: -1,
                  provinces: [
                    null,
                    ['ho-chi-minh'],
                    new CustomClassContainer(),
                    makeNullProto({ code: 'ho-chi-minh', count: 1 }),
                  ],
                  districts: 'not-an-array',
                  branches: mixedBranches,
                }) as unknown as ChainBranchesPayload,
            }
          );
          assert.equal(mixedRes.status, 200);
          const mixedBody = (await mixedRes.json()) as {
            data: {
              total: number;
              filtered_total: number;
              limit: number;
              offset: number;
              provinces: Array<{ code: string; count: number }>;
              districts: unknown[];
              branches: Array<{ slug: string; display_name: string }>;
            };
          };
          assert.equal(mixedBody.data.total, 2);
          assert.equal(mixedBody.data.filtered_total, 2);
          assert.equal(mixedBody.data.limit, 24);
          assert.equal(mixedBody.data.offset, 0);
          assert.deepEqual(mixedBody.data.provinces, [
            { code: 'ho-chi-minh', count: 1 },
          ]);
          assert.deepEqual(mixedBody.data.districts, []);
          assert.deepEqual(
            mixedBody.data.branches.map((b) => b.slug),
            ['cafes-1', 'cafes-2']
          );
          assert.equal('display_name' in frozenBranch, false);

          // Missing name/slug/category_slug on a branch must not read Object.prototype
          const bareBranchRes = await handleChainBranchesGet(
            new Request(buildUrl(`${BASE_PATH}?locale=en`)),
            { params: Promise.resolve({ slug: 'highlands-coffee' }) },
            {
              resolveChain: async () => ({
                id: CHAIN_ID,
                slug: 'highlands-coffee',
                name: 'Highlands Coffee',
              }),
              readBranches: async () =>
                ({
                  total: 1,
                  filtered_total: 1,
                  limit: 24,
                  offset: 0,
                  provinces: [],
                  districts: [],
                  branches: [makeNullProto({ item_id: BRANCH_ID_1 })],
                }) as unknown as ChainBranchesPayload,
            }
          );
          assert.equal(bareBranchRes.status, 200);
          const bareBranchBody = (await bareBranchRes.json()) as {
            data: { branches: Array<{ display_name: string }> };
          };
          assert.equal(bareBranchBody.data.branches[0]?.display_name, '');
        }
      );
    }
  );
}

async function testErrorHandlingGuards(
  handleChainBranchesGet: typeof import('../chain-branches-api').handleChainBranchesGet
): Promise<void> {
  const capturedLogs: Array<Record<string, unknown>> = [];
  const originalConsoleError = console.error;
  console.error = (line: unknown) => {
    if (typeof line === 'string') {
      capturedLogs.push(JSON.parse(line) as Record<string, unknown>);
    }
  };

  try {
    // 1. Plain object vs Object.create(null) error parity
    const plainErrRes = await handleChainBranchesGet(
      new Request(buildUrl(BASE_PATH)),
      { params: Promise.resolve({ slug: 'highlands-coffee' }) },
      {
        resolveChain: async () => {
          throw {
            code: 'PGRST503',
            message: 'Upstream timeout',
            status: 503,
          };
        },
      }
    );
    assert.equal(plainErrRes.status, 500);
    assert.equal(plainErrRes.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(await plainErrRes.json(), {
      ok: false,
      error: 'Failed to load chain branches',
    });

    const nullProtoErrRes = await handleChainBranchesGet(
      new Request(buildUrl(BASE_PATH)),
      { params: Promise.resolve({ slug: 'highlands-coffee' }) },
      {
        resolveChain: async () => {
          throw makeNullProto({
            code: 'PGRST503',
            message: 'Upstream timeout',
            status: 503,
          });
        },
      }
    );
    assert.equal(nullProtoErrRes.status, 500);
    assert.equal(nullProtoErrRes.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(await nullProtoErrRes.json(), {
      ok: false,
      error: 'Failed to load chain branches',
    });

    assert.equal(capturedLogs.length, 2);
    assert.deepEqual(capturedLogs[0]?.err, {
      code: 'PGRST503',
      message: 'Upstream timeout',
      status: 503,
    });
    assert.deepEqual(capturedLogs[1]?.err, capturedLogs[0]?.err);

    // 2. Error instance with own status/code vs polluted Object.prototype, array, and class errors
    await withPollutedPrototype(
      Object.prototype,
      {
        code: 'POLLUTED_ERR_CODE',
        message: 'Polluted error message',
        status: 418,
      },
      async () => {
        capturedLogs.length = 0;

        const ownErr = Object.assign(new Error('Synthetic failure'), {
          code: 'E_SYNTH',
          status: 502,
        });
        const ownErrRes = await handleChainBranchesGet(
          new Request(buildUrl(BASE_PATH)),
          { params: Promise.resolve({ slug: 'highlands-coffee' }) },
          {
            resolveChain: async () => {
              throw ownErr;
            },
          }
        );
        assert.equal(ownErrRes.status, 500);
        assert.equal(ownErrRes.headers.get('Cache-Control'), 'no-store');
        const loggedOwnErr = capturedLogs[0]?.err as Record<string, unknown>;
        assert.equal(loggedOwnErr.code, 'E_SYNTH');
        assert.equal(loggedOwnErr.message, 'Synthetic failure');
        assert.equal(loggedOwnErr.status, 502);

        const bareErrRes = await handleChainBranchesGet(
          new Request(buildUrl(BASE_PATH)),
          { params: Promise.resolve({ slug: 'highlands-coffee' }) },
          {
            resolveChain: async () => {
              throw new Error('Bare failure');
            },
          }
        );
        assert.equal(bareErrRes.status, 500);
        const loggedBareErr = capturedLogs[1]?.err as Record<string, unknown>;
        assert.equal(
          Object.prototype.hasOwnProperty.call(loggedBareErr, 'code'),
          false
        );
        assert.equal(
          Object.prototype.hasOwnProperty.call(loggedBareErr, 'status'),
          false
        );

        const emptyObjErrRes = await handleChainBranchesGet(
          new Request(buildUrl(BASE_PATH)),
          { params: Promise.resolve({ slug: 'highlands-coffee' }) },
          {
            resolveChain: async () => {
              throw {};
            },
          }
        );
        assert.equal(emptyObjErrRes.status, 500);
        assert.deepEqual(capturedLogs[2]?.err, {});

        const arrayErrRes = await handleChainBranchesGet(
          new Request(buildUrl(BASE_PATH)),
          { params: Promise.resolve({ slug: 'highlands-coffee' }) },
          {
            resolveChain: async () => {
              throw Object.assign(['boom'], {
                code: 'ARRAY_CODE',
                message: 'array message',
                status: 400,
              });
            },
          }
        );
        assert.equal(arrayErrRes.status, 500);
        assert.deepEqual(capturedLogs[3]?.err, {
          message: 'Unexpected array error',
        });

        const classErrRes = await handleChainBranchesGet(
          new Request(buildUrl(BASE_PATH)),
          { params: Promise.resolve({ slug: 'highlands-coffee' }) },
          {
            resolveChain: async () => {
              throw new CustomClassContainer();
            },
          }
        );
        assert.equal(classErrRes.status, 500);
        assert.deepEqual(capturedLogs[4]?.err, {
          message: 'Unexpected error',
        });
      }
    );
  } finally {
    console.error = originalConsoleError;
  }
}

async function main(): Promise<void> {
  const { parseChainBranchesQueryParams, handleChainBranchesGet } =
    await import('../chain-branches-api');

  await testQueryParamParsing(parseChainBranchesQueryParams);
  await testHandleChainBranchesGetGuards(handleChainBranchesGet);
  await testErrorHandlingGuards(handleChainBranchesGet);

  console.warn(
    '✅ chain-branches-api plain-record, array, and own-property guard tests passed (#2813)'
  );
}

main();
