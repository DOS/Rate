import assert from 'node:assert/strict';
import type { ChainBranchesPayload } from '@repo/shared-data/rules';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const CHAIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BANK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab';
const BRANCH_CAFE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const BRANCH_TV_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';

interface ChainBranchesApiResponse {
  ok: boolean;
  error?: string;
  code?: string;
  chain?: {
    id: string;
    slug: string;
    name: string;
    display_name: string;
    category_slug: string;
  };
  data?: ChainBranchesPayload & {
    branches: Array<
      ChainBranchesPayload['branches'][number] & {
        display_name?: string;
      }
    >;
  };
}

function buildFrozenBranchesPayload(): ChainBranchesPayload {
  const cafeBranch = Object.freeze({
    item_id: BRANCH_CAFE_ID,
    slug: 'highlands-dong-khoi',
    name: 'Highlands Coffee Dong Khoi',
    category_slug: 'cafes',
    thumbnail_url: 'https://cdn.rate.vn/branches/dong-khoi.jpg',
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
  });

  // Include a display-title-formatted category so locale variations (vi/en/cs)
  // are exercised end-to-end while raw `name` stays untouched.
  const showroomBranch = Object.freeze({
    item_id: BRANCH_TV_ID,
    slug: 'samsung-qa65qn70h',
    name: 'Tivi Samsung QA65QN70H',
    category_slug: 'tvs',
    thumbnail_url: null,
    rating_score: 4.7,
    user_rating_weighted: 4.6,
    authentic_review_count: 12,
    expert_rating: 8.8,
    expert_source_count: 2,
    address: '200 Nguyen Hue, Quan 1',
    province_code: 'ho-chi-minh',
    district_code: 'quan-1',
    price_min: 25000000,
    price_max: 27000000,
    price_tier: null,
    price_unit: 'VND',
    opening_hours: '08:30-21:30',
    phone: null,
    star_rating: 4.7,
  });

  const branches = Object.freeze([cafeBranch, showroomBranch]);
  const provinces = Object.freeze([
    Object.freeze({ code: 'ho-chi-minh', count: 2 }),
  ]);
  const districts = Object.freeze([
    Object.freeze({
      code: 'quan-1',
      province_code: 'ho-chi-minh',
      count: 2,
    }),
  ]);

  return Object.freeze({
    total: 2,
    filtered_total: 2,
    limit: 24,
    offset: 0,
    provinces,
    districts,
    branches,
  });
}

async function main() {
  const { handleChainBranchesGet } =
    await import('@/server/rate/chain-branches-api');
  const { formatProductDisplayTitle } =
    await import('@/lib/product-display-title');
  const { normalizeRateLocale } = await import('@/lib/rate-i18n');

  const cachedData = buildFrozenBranchesPayload();
  const cachedSnapshot = JSON.stringify(cachedData);

  const localeCases = [
    { queryLocale: 'vi', expectedLocale: 'vi' },
    { queryLocale: 'en', expectedLocale: 'en' },
    { queryLocale: 'cs', expectedLocale: 'cs' },
    { queryLocale: undefined, expectedLocale: 'vi' },
    { queryLocale: 'fr-FR', expectedLocale: 'vi' },
  ] as const;

  for (const testCase of localeCases) {
    const querySuffix = testCase.queryLocale
      ? `?locale=${encodeURIComponent(testCase.queryLocale)}`
      : '';
    const res = await handleChainBranchesGet(
      new Request(
        `https://rate.vn/api/v1/rate/chains/highlands-coffee/branches${querySuffix}`
      ),
      { params: Promise.resolve({ slug: 'highlands-coffee' }) },
      {
        resolveChain: async (slug) => ({
          id: CHAIN_ID,
          slug,
          name: 'Highlands Coffee',
          categorySlug: 'chains',
        }),
        readBranches: async () => cachedData,
      }
    );

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
    assert.ok(res.headers.get('Cache-Control'));

    const body = (await res.json()) as ChainBranchesApiResponse;
    assert.equal(body.ok, true);
    assert.ok(body.chain);
    assert.ok(body.data);

    const normalizedLocale = normalizeRateLocale(testCase.queryLocale);
    assert.equal(normalizedLocale, testCase.expectedLocale);

    assert.equal(body.chain.name, 'Highlands Coffee');
    assert.equal(
      body.chain.display_name,
      formatProductDisplayTitle(
        {
          name: 'Highlands Coffee',
          slug: 'highlands-coffee',
          category_slug: 'chains',
        },
        normalizedLocale,
        { categorySlug: 'chains' }
      )
    );
    assert.equal(body.chain.category_slug, 'chains');

    assert.equal(body.data.branches.length, 2);
    const cafeOut = body.data.branches[0];
    const tvOut = body.data.branches[1];
    assert.ok(cafeOut);
    assert.ok(tvOut);

    assert.equal(cafeOut.name, 'Highlands Coffee Dong Khoi');
    assert.equal(cafeOut.display_name, 'Highlands Coffee Dong Khoi');

    const expectedTvDisplay = formatProductDisplayTitle(
      {
        name: 'Tivi Samsung QA65QN70H',
        slug: 'samsung-qa65qn70h',
        category_slug: 'tvs',
      },
      normalizedLocale,
      { categorySlug: 'tvs' }
    );
    assert.equal(tvOut.name, 'Tivi Samsung QA65QN70H');
    assert.equal(tvOut.display_name, expectedTvDisplay);
    assert.notEqual(tvOut.display_name, tvOut.name);
    if (normalizedLocale === 'en') {
      assert.match(tvOut.display_name ?? '', /65" TV/);
    } else if (normalizedLocale === 'cs') {
      assert.match(tvOut.display_name ?? '', /Televize.*65"|65".*Televize/);
    } else {
      assert.match(tvOut.display_name ?? '', /Tivi.*65 inch|65 inch.*Tivi/);
    }
  }

  // Verify cached payload and its branch objects were never mutated.
  assert.equal(JSON.stringify(cachedData), cachedSnapshot);
  assert.equal('display_name' in cachedData.branches[0]!, false);
  assert.equal('display_name' in cachedData.branches[1]!, false);

  // Verify bank category chain (`categorySlug: 'banks'`) sets display_name and category_slug cleanly.
  const bankRes = await handleChainBranchesGet(
    new Request(
      'https://rate.vn/api/v1/rate/chains/vietcombank/branches?locale=en'
    ),
    { params: Promise.resolve({ slug: 'vietcombank' }) },
    {
      resolveChain: async (slug) => ({
        id: BANK_ID,
        slug,
        name: 'Vietcombank',
        categorySlug: 'banks',
      }),
      readBranches: async () => cachedData,
    }
  );
  assert.equal(bankRes.status, 200);
  const bankBody = (await bankRes.json()) as ChainBranchesApiResponse;
  assert.equal(bankBody.ok, true);
  assert.equal(bankBody.chain?.name, 'Vietcombank');
  assert.equal(bankBody.chain?.display_name, 'Vietcombank');
  assert.equal(bankBody.chain?.category_slug, 'banks');

  // Verify 400 invalid slug preserves CORS headers.
  const badSlugRes = await handleChainBranchesGet(
    new Request('https://rate.vn/api/v1/rate/chains/..bad/branches?locale=en'),
    { params: Promise.resolve({ slug: '..bad' }) }
  );
  assert.equal(badSlugRes.status, 400);
  assert.equal(badSlugRes.headers.get('Access-Control-Allow-Origin'), '*');
  const badSlugBody = (await badSlugRes.json()) as ChainBranchesApiResponse;
  assert.equal(badSlugBody.ok, false);

  // Verify 400 invalid query preserves CORS headers.
  const badQueryRes = await handleChainBranchesGet(
    new Request(
      'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches?sort=invalid&locale=en'
    ),
    { params: Promise.resolve({ slug: 'highlands-coffee' }) }
  );
  assert.equal(badQueryRes.status, 400);
  assert.equal(badQueryRes.headers.get('Access-Control-Allow-Origin'), '*');
  const badQueryBody = (await badQueryRes.json()) as ChainBranchesApiResponse;
  assert.equal(badQueryBody.ok, false);

  // Verify 404 missing chain preserves CORS headers.
  const missingRes = await handleChainBranchesGet(
    new Request(
      'https://rate.vn/api/v1/rate/chains/missing-chain/branches?locale=cs'
    ),
    { params: Promise.resolve({ slug: 'missing-chain' }) },
    { resolveChain: async () => null }
  );
  assert.equal(missingRes.status, 404);
  assert.equal(missingRes.headers.get('Access-Control-Allow-Origin'), '*');
  const missingBody = (await missingRes.json()) as ChainBranchesApiResponse;
  assert.equal(missingBody.ok, false);
  assert.equal(missingBody.code, 'NOT_FOUND');

  // Verify 500 thrown error preserves CORS headers.
  const errRes = await handleChainBranchesGet(
    new Request(
      'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches?locale=en'
    ),
    { params: Promise.resolve({ slug: 'highlands-coffee' }) },
    {
      resolveChain: async () => ({
        id: CHAIN_ID,
        slug: 'highlands-coffee',
        name: 'Highlands Coffee',
        categorySlug: 'chains',
      }),
      readBranches: async () => {
        throw new Error('Synthetic branch read failure');
      },
    }
  );
  assert.equal(errRes.status, 500);
  assert.equal(errRes.headers.get('Access-Control-Allow-Origin'), '*');
  const errBody = (await errRes.json()) as ChainBranchesApiResponse;
  assert.equal(errBody.ok, false);

  console.warn(
    '✅ Chain branches locale & display_name unit suite passed (#2504)'
  );
}

main();
