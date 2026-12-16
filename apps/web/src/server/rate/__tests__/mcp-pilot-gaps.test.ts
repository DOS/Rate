import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, test } from 'node:test';

import {
  buildAlphanumericSearchVariants,
  candidateMatchesMillimeterFallback,
  extractMillimeterCaseSizeFallback,
  filterOffersForMillimeterFallback,
  matchesAlphanumericSearchQuery,
  normalizeAlphanumericSearchText,
  sanitizeBoundedSearchText,
} from '@/lib/alphanumeric-search';
import { selectEffectivePriceBaseOffers } from '@/lib/effective-price';
import { getMasterProducts } from '@/lib/rate-api';
import {
  DATA_FRESHNESS_HEADER,
  DATA_FRESHNESS_UNKNOWN,
  extractMcpPayloadFreshness,
} from '@/server/rate/agent-telemetry';
import { BoundedSlidingWindowRateLimiter } from '@/server/rate/api-handler';
import { handleMcpHttpPost, type McpDataReaders } from '@/server/rate/mcp';

function modelSlug(value: string): string {
  return value;
}

function makeMcpPostRequest(body: unknown, ip = '198.51.100.41'): Request {
  return new Request('https://rate.vn/api/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'User-Agent': 'ModelContextProtocol/1.0',
      'x-forwarded-for': ip,
    },
    body: JSON.stringify(body),
  });
}

function jsonStubResponse(
  status: number,
  body: unknown,
  totalCount?: number
): Response {
  const count =
    totalCount ?? (Array.isArray(body) ? body.length : body !== null ? 1 : 0);
  const contentRange =
    Array.isArray(body) && body.length > 0
      ? `0-${body.length - 1}/${Math.max(count, body.length)}`
      : `*/${count}`;
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Content-Range': contentRange,
    },
  });
}

describe('MCP pilot benchmark alphanumeric search tokenization & offer verification freshness (DOS/Rate#4165)', () => {
  test('alphanumeric boundary normalization and variant generation cover spaced and concatenated model names without corrupting units or tiers', () => {
    const budsSpaced = buildAlphanumericSearchVariants(
      'Samsung Galaxy Buds 3 Pro'
    );
    assert.equal(budsSpaced[0], 'Samsung Galaxy Buds 3 Pro');
    assert.ok(
      budsSpaced.includes('Samsung Galaxy Buds3 Pro'),
      `expected Buds3 variant in ${JSON.stringify(budsSpaced)}`
    );

    const budsGlued = buildAlphanumericSearchVariants(
      'Samsung Galaxy Buds3 Pro'
    );
    assert.equal(budsGlued[0], 'Samsung Galaxy Buds3 Pro');
    assert.ok(
      budsGlued.includes('Samsung Galaxy Buds 3 Pro'),
      `expected Buds 3 variant in ${JSON.stringify(budsGlued)}`
    );

    const watchSpaced = buildAlphanumericSearchVariants(
      'Samsung Galaxy Watch 8'
    );
    assert.ok(watchSpaced.includes('Samsung Galaxy Watch8'));

    const watchGlued = buildAlphanumericSearchVariants('Samsung Galaxy Watch8');
    assert.ok(watchGlued.includes('Samsung Galaxy Watch 8'));

    const tabGlued = buildAlphanumericSearchVariants(
      'Samsung Galaxy TabS10 FE',
      6
    );
    assert.ok(
      tabGlued.includes('Samsung Galaxy Tab S10 FE'),
      `expected Tab S10 variant in ${JSON.stringify(tabGlued)}`
    );
    assert.ok(
      tabGlued.includes('Samsung Galaxy Tab S 10 FE'),
      `expected Tab S 10 variant in ${JSON.stringify(tabGlued)}`
    );

    const tabTripleSpaced = buildAlphanumericSearchVariants(
      'Samsung Galaxy Tab S 10 FE',
      6
    );
    assert.ok(tabTripleSpaced.includes('Samsung Galaxy Tab S10 FE'));

    const aSeriesSpaced = buildAlphanumericSearchVariants(
      'Samsung Galaxy A 56'
    );
    assert.ok(aSeriesSpaced.includes('Samsung Galaxy A56'));

    const aSeriesGlued = buildAlphanumericSearchVariants('Samsung Galaxy A56');
    assert.ok(aSeriesGlued.includes('Samsung Galaxy A 56'));

    // Trailing '+' models ("TabS10+", "S 25+") generate spaced, joined, and "Plus" variants under default cap.
    const tabPlusGlued = buildAlphanumericSearchVariants(
      'Samsung Galaxy TabS10+'
    );
    assert.ok(tabPlusGlued.includes('Samsung Galaxy Tab S10+'));
    assert.ok(tabPlusGlued.includes('Samsung Galaxy Tab S10 Plus'));

    const s25PlusSpaced = buildAlphanumericSearchVariants(
      'Samsung Galaxy S 25+'
    );
    assert.ok(s25PlusSpaced.includes('Samsung Galaxy S25+'));
    assert.ok(s25PlusSpaced.includes('Samsung Galaxy S25 Plus'));

    // Units and non-digit camelCase brand tokens must never be corrupted.
    const iphoneVariants = buildAlphanumericSearchVariants(
      'Apple iPhone 16e 128GB 5G'
    );
    assert.equal(iphoneVariants[0], 'Apple iPhone 16e 128GB 5G');
    for (const variant of iphoneVariants) {
      assert.ok(variant.includes('iPhone'));
      assert.ok(variant.includes('16e'));
      assert.ok(variant.includes('128GB'));
      assert.ok(variant.includes('5G'));
    }

    assert.equal(
      normalizeAlphanumericSearchText('Samsung Galaxy Buds 3 Pro'),
      normalizeAlphanumericSearchText('Samsung Galaxy Buds3 Pro')
    );
    assert.equal(
      normalizeAlphanumericSearchText('Samsung Galaxy Watch 8 44mm'),
      normalizeAlphanumericSearchText('Samsung Galaxy Watch8 44 mm')
    );
    assert.equal(
      normalizeAlphanumericSearchText('Samsung Galaxy TabS10 FE'),
      normalizeAlphanumericSearchText('Samsung Galaxy Tab S10 FE')
    );
    assert.equal(
      normalizeAlphanumericSearchText('Samsung Galaxy A 56'),
      normalizeAlphanumericSearchText('Samsung Galaxy A56')
    );
  });

  test('matchesAlphanumericSearchQuery and millimeter fallback enforce strict model and variant boundaries', () => {
    assert.equal(
      matchesAlphanumericSearchQuery('Samsung Galaxy Buds 3 Pro', [
        'Samsung',
        'Samsung Galaxy Buds3 Pro',
      ]),
      true
    );
    assert.equal(
      matchesAlphanumericSearchQuery('Samsung Galaxy Buds3 Pro', [
        'Samsung',
        'Samsung Galaxy Buds 3 Pro',
      ]),
      true
    );
    assert.equal(
      matchesAlphanumericSearchQuery('Samsung Galaxy TabS10 FE', [
        'Samsung',
        'Samsung Galaxy Tab S10 FE 128GB',
      ]),
      true
    );
    assert.equal(
      matchesAlphanumericSearchQuery('Samsung Galaxy A 56', [
        'Samsung',
        'Samsung Galaxy A56 5G 128GB',
      ]),
      true
    );

    // Must never cross-match adjacent numbers across unrelated tokens ("Watch 8" != "Watch6 8GB").
    assert.equal(
      matchesAlphanumericSearchQuery('Samsung Galaxy Watch 8', [
        'Samsung',
        'Samsung Galaxy Watch6 8GB',
      ]),
      false
    );
    assert.equal(
      matchesAlphanumericSearchQuery('Samsung Galaxy Buds 3', [
        'Samsung',
        'Samsung Galaxy Buds32',
      ]),
      false
    );
    assert.equal(
      matchesAlphanumericSearchQuery('Samsung Galaxy Buds 3', [
        'Samsung',
        'Samsung Galaxy Buds4',
      ]),
      false
    );

    // Strict token boundaries prevent prefix false-positives ("SE" != "Series", "Pro" != "Processor").
    assert.equal(
      matchesAlphanumericSearchQuery('Apple Watch SE', [
        'Apple',
        'Apple Watch Series 11 46mm GPS',
      ]),
      false
    );
    assert.equal(
      matchesAlphanumericSearchQuery('Apple Watch SE', [
        'Apple',
        'Apple Watch SE 2024 40mm GPS',
      ]),
      true
    );
    assert.equal(
      matchesAlphanumericSearchQuery('Samsung Galaxy Buds 3 Pro', [
        'Samsung',
        'Samsung Galaxy Buds3 Octa-core Processor',
      ]),
      false
    );

    const mmParsed = extractMillimeterCaseSizeFallback(
      'Samsung Galaxy Watch 8 44mm'
    );
    assert.deepEqual(mmParsed, {
      baseQuery: 'Samsung Galaxy Watch 8',
      requiredMmSizes: ['44'],
    });
    assert.deepEqual(
      extractMillimeterCaseSizeFallback('Samsung Galaxy Watch 8 44 mm'),
      {
        baseQuery: 'Samsung Galaxy Watch 8',
        requiredMmSizes: ['44'],
      }
    );
    assert.deepEqual(
      extractMillimeterCaseSizeFallback('Samsung Galaxy Watch 8 44mm GPS'),
      {
        baseQuery: 'Samsung Galaxy Watch 8',
        requiredMmSizes: ['44'],
      }
    );
    assert.deepEqual(
      extractMillimeterCaseSizeFallback(
        'Samsung Galaxy Watch 8 44mm Bluetooth'
      ),
      {
        baseQuery: 'Samsung Galaxy Watch 8',
        requiredMmSizes: ['44'],
      }
    );

    const watch8Master = {
      brand: 'Samsung',
      name: 'Samsung Galaxy Watch8',
      model: 'Galaxy Watch8',
      model_key: modelSlug('samsung-galaxy-watch8'),
      slug: 'samsung-galaxy-watch8-32gb',
      variant_name: '32GB',
    };

    // Parent smartwatch cluster without 44mm in master title matches when plausible offer confirms 44mm.
    assert.equal(
      candidateMatchesMillimeterFallback({
        fullQuery: 'Samsung Galaxy Watch 8 44mm',
        baseQuery: 'Samsung Galaxy Watch 8',
        requiredMmSizes: ['44'],
        product: watch8Master,
        plausibleOffers: [
          { title: 'Đồng hồ thông minh Samsung Galaxy Watch8 44mm Chính hãng' },
        ],
      }),
      true
    );

    // Rejects when offers only carry 40mm, accessory straps, or unrequested Classic/LTE tiers.
    assert.equal(
      candidateMatchesMillimeterFallback({
        fullQuery: 'Samsung Galaxy Watch 8 40mm',
        baseQuery: 'Samsung Galaxy Watch 8',
        requiredMmSizes: ['40'],
        product: watch8Master,
        plausibleOffers: [
          { title: 'Đồng hồ thông minh Samsung Galaxy Watch8 44mm Chính hãng' },
        ],
      }),
      false
    );
    assert.equal(
      candidateMatchesMillimeterFallback({
        fullQuery: 'Samsung Galaxy Watch 8 44mm',
        baseQuery: 'Samsung Galaxy Watch 8',
        requiredMmSizes: ['44'],
        product: watch8Master,
        plausibleOffers: [{ title: 'Dây đeo Samsung Galaxy Watch8 44mm' }],
      }),
      false
    );
    assert.equal(
      candidateMatchesMillimeterFallback({
        fullQuery: 'Samsung Galaxy Watch 8 44mm',
        baseQuery: 'Samsung Galaxy Watch 8',
        requiredMmSizes: ['44'],
        product: watch8Master,
        plausibleOffers: [
          { title: 'Đồng hồ Samsung Galaxy Watch8 Classic 44mm' },
        ],
      }),
      false
    );

    // Rejects conflicting case size on the master product itself (42mm query vs 46mm product).
    assert.equal(
      candidateMatchesMillimeterFallback({
        fullQuery: 'Apple Watch Series 11 42mm GPS',
        baseQuery: 'Apple Watch Series 11 GPS',
        requiredMmSizes: ['42'],
        product: {
          brand: 'Apple',
          name: 'Apple Watch Series 11 46mm GPS 64GB',
          model: 'Watch Series 11',
          model_key: modelSlug('apple-watch-series-11-46mm-gps'),
          slug: 'apple-watch-series-11-46mm-gps-64gb',
          variant_name: '46mm GPS',
        },
        plausibleOffers: [{ title: 'Apple Watch Series 11 46mm GPS' }],
      }),
      false
    );
  });

  test('alphanumeric helpers run in linear O(n) time on adversarial inputs and isolate hostile objects', () => {
    const adversarialInputs = [
      'A 1 '.repeat(5000),
      'Buds   3   '.repeat(5000),
      'TabS10 '.repeat(5000),
      '99mm '.repeat(5000),
      `\uD800${'Watch 8 '.repeat(4000)}\uDC00`,
    ];

    const startedAt = performance.now();
    for (const input of adversarialInputs) {
      const sanitized = sanitizeBoundedSearchText(input);
      assert.ok(sanitized.length <= 256);
      const normalized = normalizeAlphanumericSearchText(input);
      assert.ok(normalized.length <= 4096);
      const variants = buildAlphanumericSearchVariants(input, 8);
      assert.ok(variants.length <= 8);
      extractMillimeterCaseSizeFallback(input);
      matchesAlphanumericSearchQuery(input, [input]);
    }
    const elapsedMs = performance.now() - startedAt;
    assert.ok(
      elapsedMs < 150,
      `expected linear-time execution < 150ms, took ${elapsedMs.toFixed(2)}ms`
    );

    const revoked = Proxy.revocable({ name: 'Watch8' }, {});
    revoked.revoke();
    const throwingLengthArray = new Proxy([] as unknown[], {
      get(_target, prop) {
        if (prop === 'length') {
          throw new Error('hostile length getter');
        }
        return undefined;
      },
    });
    assert.doesNotThrow(() => {
      assert.equal(
        matchesAlphanumericSearchQuery('Watch 8', [revoked.proxy]),
        false
      );
      assert.equal(
        matchesAlphanumericSearchQuery('Watch 8', throwingLengthArray),
        false
      );
      assert.equal(
        candidateMatchesMillimeterFallback({
          fullQuery: 'Watch 8 44mm',
          baseQuery: 'Watch 8',
          requiredMmSizes: ['44'],
          product: revoked.proxy,
          plausibleOffers: [revoked.proxy],
        }),
        false
      );
      assert.deepEqual(
        filterOffersForMillimeterFallback({
          fullQuery: 'Watch 8 44mm',
          baseQuery: 'Watch 8',
          requiredMmSizes: throwingLengthArray as string[],
          product: { name: 'Watch8' },
          offers: throwingLengthArray,
        }),
        { matches: false, scopedOffers: [] }
      );
    });
  });

  test('getMasterProducts resolves alphanumeric boundary variants in both SQL RPC and PostgREST fallback paths', async () => {
    const originalFetch = globalThis.fetch;
    const originalSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const originalSupabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

    const buds3Row = {
      id: '11111111-1111-4111-8111-111111114165',
      slug: 'samsung-galaxy-buds3-pro',
      name: 'Samsung Galaxy Buds3 Pro',
      brand: 'Samsung',
      model: 'Galaxy Buds3 Pro',
      model_key: modelSlug('samsung-galaxy-buds3-pro'),
      status: 'published',
      category_id: 'cat-earbuds',
      min_price: 3_490_000,
      max_price: 4_990_000,
      merchant_count: 4,
      rating_score: 4.7,
      metadata: { category_slug: 'earbuds' },
      specifications: { category_slug: 'earbuds' },
      key_specs: {},
      images: [],
    };
    const tabS10Row = {
      ...buds3Row,
      id: '22222222-2222-4222-8222-222222224165',
      slug: 'samsung-galaxy-tab-s10-fe-128gb',
      name: 'Samsung Galaxy Tab S10 FE 128GB',
      model: 'Galaxy Tab S10 FE',
      model_key: modelSlug('samsung-galaxy-tab-s10-fe'),
      category_id: 'cat-tablets',
      metadata: { category_slug: 'tablets' },
      specifications: { category_slug: 'tablets' },
    };
    const watch6Row = {
      ...buds3Row,
      id: '33333333-3333-4333-8333-333333334165',
      slug: 'samsung-galaxy-watch6-8gb',
      name: 'Samsung Galaxy Watch6 8GB',
      model: 'Galaxy Watch6',
      model_key: modelSlug('samsung-galaxy-watch6'),
      category_id: 'cat-smartwatches',
      metadata: { category_slug: 'smartwatches' },
      specifications: { category_slug: 'smartwatches' },
    };
    const buds3BaseRow = {
      ...buds3Row,
      id: '44444444-4444-4444-8444-444444444165',
      slug: 'samsung-galaxy-buds3',
      name: 'Samsung Galaxy Buds3',
      model: 'Galaxy Buds3',
      model_key: modelSlug('samsung-galaxy-buds3'),
      min_price: 2_490_000,
    };

    const catalogRows = [buds3Row, buds3BaseRow, tabS10Row, watch6Row];
    let rpcDisabled = false;
    const rpcSearchCalls: string[] = [];

    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub-4165.supabase.test';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-4165-key';

    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit
    ) => {
      const url = new URL(
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      );
      if (url.pathname === '/rest/v1/categories') {
        return jsonStubResponse(200, [
          { id: 'cat-earbuds', slug: 'earbuds', name: 'Earbuds' },
          { id: 'cat-tablets', slug: 'tablets', name: 'Tablets' },
          {
            id: 'cat-smartwatches',
            slug: 'smartwatches',
            name: 'Smartwatches',
          },
        ]);
      }
      if (url.pathname === '/rest/v1/rpc/search_master_products') {
        if (rpcDisabled) {
          return jsonStubResponse(
            404,
            { message: 'RPC unavailable', code: 'PGRST202' },
            0
          );
        }
        const parsed =
          typeof init?.body === 'string' && init.body.length > 0
            ? (JSON.parse(init.body) as {
                p_search?: string;
                p_limit?: number;
                p_offset?: number;
              })
            : {};
        const search = (parsed.p_search ?? '').trim();
        const rpcOffset = parsed.p_offset ?? 0;
        const rpcLimit = parsed.p_limit ?? 20;
        rpcSearchCalls.push(search);
        // Simulate Postgres ILIKE '%<p_search>%' against raw canonical names with SQL LIMIT/OFFSET.
        const allMatched = search
          ? catalogRows.filter((row) =>
              `${row.brand} ${row.name} ${row.model}`
                .toLowerCase()
                .includes(search.toLowerCase())
            )
          : catalogRows;
        const sliced = allMatched.slice(rpcOffset, rpcOffset + rpcLimit);
        return jsonStubResponse(200, sliced, allMatched.length);
      }
      if (url.pathname === '/rest/v1/master_products') {
        const rangeHeader = new Headers(init?.headers).get('range') ?? '';
        const rangeMatch = /^(\d+)-/.exec(rangeHeader);
        const offset =
          Number(url.searchParams.get('offset') ?? 0) ||
          (rangeMatch ? Number(rangeMatch[1]) : 0);
        const rows = offset > 0 ? [] : catalogRows;
        return jsonStubResponse(200, rows, catalogRows.length);
      }
      return jsonStubResponse(200, [], 0);
    }) as typeof globalThis.fetch;

    try {
      // 1. SQL RPC path: spaced query "Samsung Galaxy Buds 3 Pro" retries joined "Samsung Galaxy Buds3 Pro".
      rpcSearchCalls.length = 0;
      const rpcBuds = await getMasterProducts({
        search: 'Samsung Galaxy Buds 3 Pro',
        limit: 5,
      });
      assert.equal(rpcBuds.length, 1);
      assert.equal(rpcBuds[0]!.slug, 'samsung-galaxy-buds3-pro');
      assert.ok(rpcSearchCalls.includes('Samsung Galaxy Buds 3 Pro'));
      assert.ok(rpcSearchCalls.includes('Samsung Galaxy Buds3 Pro'));

      // Paginated SQL RPC variant fallback (offset > 0) ranks the full window consistently.
      const page1Buds = await getMasterProducts({
        search: 'Samsung Galaxy Buds 3',
        limit: 1,
        offset: 0,
      });
      const page2Buds = await getMasterProducts({
        search: 'Samsung Galaxy Buds 3',
        limit: 1,
        offset: 1,
      });
      assert.equal(page1Buds.length, 1);
      assert.equal(page2Buds.length, 1);
      assert.equal(page1Buds[0]!.slug, 'samsung-galaxy-buds3');
      assert.equal(page2Buds[0]!.slug, 'samsung-galaxy-buds3-pro');

      // Direct hit makes only 1 RPC call without variant retries.
      rpcSearchCalls.length = 0;
      const directBuds = await getMasterProducts({
        search: 'Samsung Galaxy Buds3 Pro',
        limit: 5,
      });
      assert.equal(directBuds.length, 1);
      assert.deepEqual(rpcSearchCalls, ['Samsung Galaxy Buds3 Pro']);

      // 2. PostgREST JS fallback path when RPC is unavailable.
      rpcDisabled = true;
      const fallbackBuds = await getMasterProducts({
        search: 'Samsung Galaxy Buds 3 Pro',
        limit: 5,
      });
      assert.deepEqual(
        fallbackBuds.map((p) => p.slug),
        ['samsung-galaxy-buds3-pro']
      );

      const fallbackTab = await getMasterProducts({
        search: 'Samsung Galaxy TabS10 FE',
        limit: 5,
      });
      assert.deepEqual(
        fallbackTab.map((p) => p.slug),
        ['samsung-galaxy-tab-s10-fe-128gb']
      );

      // Must NOT false-match Watch6 8GB when querying Watch 8.
      const fallbackWatch8Miss = await getMasterProducts({
        search: 'Samsung Galaxy Watch 8',
        limit: 5,
      });
      assert.deepEqual(fallbackWatch8Miss, []);
    } finally {
      globalThis.fetch = originalFetch;
      if (originalSupabaseUrl === undefined) {
        delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      } else {
        process.env.NEXT_PUBLIC_SUPABASE_URL = originalSupabaseUrl;
      }
      if (originalSupabaseAnonKey === undefined) {
        delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      } else {
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = originalSupabaseAnonKey;
      }
    }
  });

  test('search_verified_catalog resolves pilot alphanumeric & case-size queries while rejecting wrong variants', async () => {
    const nowMs = Date.now();
    const recentCrawlIso = new Date(nowMs - 2 * 3_600_000).toISOString();
    const productUpdatedIso = new Date(nowMs - 3 * 3_600_000).toISOString();

    const catalog = [
      {
        id: 'prod-buds3-pro',
        slug: 'samsung-galaxy-buds3-pro',
        name: 'Samsung Galaxy Buds3 Pro',
        brand: 'Samsung',
        model: 'Galaxy Buds3 Pro',
        model_key: modelSlug('samsung-galaxy-buds3-pro'),
        status: 'published',
        min_price: 3_490_000,
        max_price: 4_990_000,
        merchant_count: 2,
        rating_score: 4.7,
        authentic_review_count: 24,
        updated_at: productUpdatedIso,
        metadata: { category_slug: 'earbuds' },
        specifications: { category_slug: 'earbuds' },
        key_specs: {},
      },
      {
        id: 'prod-watch8',
        slug: 'samsung-galaxy-watch8-32gb',
        name: 'Samsung Galaxy Watch8',
        brand: 'Samsung',
        model: 'Galaxy Watch8',
        model_key: modelSlug('samsung-galaxy-watch8'),
        variant_name: '32GB',
        status: 'published',
        min_price: 5_490_000,
        max_price: 5_990_000,
        merchant_count: 2,
        rating_score: 4.6,
        authentic_review_count: 11,
        updated_at: productUpdatedIso,
        metadata: { category_slug: 'smartwatches' },
        specifications: { category_slug: 'smartwatches' },
        key_specs: {
          screen: '1.34 inches (40 mm) or 1.47 inches (44 mm)',
        },
      },
      {
        id: 'prod-apple-watch-11-46',
        slug: 'apple-watch-series-11-46mm-gps-64gb',
        name: 'Apple Watch Series 11 46mm GPS 64GB',
        brand: 'Apple',
        model: 'Watch Series 11',
        model_key: modelSlug('apple-watch-series-11-46mm-gps'),
        variant_name: '46mm GPS',
        status: 'published',
        min_price: 11_490_000,
        max_price: 11_990_000,
        merchant_count: 2,
        rating_score: 4.8,
        authentic_review_count: 19,
        updated_at: productUpdatedIso,
        metadata: { category_slug: 'smartwatches' },
        specifications: { category_slug: 'smartwatches' },
        key_specs: {},
      },
      {
        id: 'prod-tab-s10-fe',
        slug: 'samsung-galaxy-tab-s10-fe-128gb',
        name: 'Samsung Galaxy Tab S10 FE 128GB',
        brand: 'Samsung',
        model: 'Galaxy Tab S10 FE',
        model_key: modelSlug('samsung-galaxy-tab-s10-fe'),
        status: 'published',
        min_price: 9_990_000,
        max_price: 10_990_000,
        merchant_count: 2,
        rating_score: 4.6,
        authentic_review_count: 15,
        updated_at: productUpdatedIso,
        metadata: { category_slug: 'tablets' },
        specifications: { category_slug: 'tablets' },
        key_specs: {},
      },
      {
        id: 'prod-a56',
        slug: 'samsung-galaxy-a56-5g-128gb',
        name: 'Samsung Galaxy A56 5G 128GB',
        brand: 'Samsung',
        model: 'Galaxy A56 5G',
        model_key: modelSlug('samsung-galaxy-a56-5g'),
        status: 'published',
        min_price: 8_490_000,
        max_price: 9_290_000,
        merchant_count: 2,
        rating_score: 4.5,
        authentic_review_count: 31,
        updated_at: productUpdatedIso,
        metadata: { category_slug: 'smartphones' },
        specifications: { category_slug: 'smartphones' },
        key_specs: {},
      },
    ];

    const offersByProductId: Record<string, unknown[]> = {
      'prod-buds3-pro': [
        {
          id: 'off-buds3-cps',
          platform: 'cellphones',
          title: 'Tai nghe Samsung Galaxy Buds3 Pro Chính hãng',
          price_current: 3_490_000,
          price_original: 4_990_000,
          currency: 'VND',
          stock: 10,
          availability: 'in_stock',
          observed_at: recentCrawlIso,
          url: 'https://cellphones.com.vn/tai-nghe-samsung-galaxy-buds-3-pro.html',
          merchant: {
            id: 'm-cps',
            name: 'CellphoneS Official',
            platform: 'cellphones',
            is_official: true,
            risk_score: 5,
            dosafe_risk_score: 5,
            review_risk_score: 5,
            review_risk_breakdown: { total_reviews: 18 },
          },
        },
      ],
      'prod-watch8': [
        {
          id: 'off-watch8-40-cheaper',
          platform: 'shopee',
          title: 'Đồng hồ thông minh Samsung Galaxy Watch8 40mm Bluetooth',
          price_current: 4_790_000,
          price_original: 5_990_000,
          currency: 'VND',
          stock: 8,
          availability: 'in_stock',
          observed_at: recentCrawlIso,
          url: 'https://shopee.vn/product/88201679/41650040',
          merchant: {
            id: 'm-shopee-ss',
            name: 'Samsung Official Store',
            platform: 'shopee',
            is_official: true,
            risk_score: 4,
            dosafe_risk_score: 4,
            review_risk_score: 4,
            review_risk_breakdown: { total_reviews: 14 },
          },
        },
        {
          id: 'off-watch8-44',
          platform: 'tgdd',
          title: 'Đồng hồ thông minh Samsung Galaxy Watch8 44mm',
          price_current: 5_490_000,
          price_original: 6_490_000,
          currency: 'VND',
          stock: 6,
          availability: 'in_stock',
          observed_at: recentCrawlIso,
          url: 'https://www.thegioididong.com/dong-ho-thong-minh/samsung-galaxy-watch8-44mm',
          merchant: {
            id: 'm-tgdd',
            name: 'The Gioi Di Dong',
            platform: 'tgdd',
            is_official: true,
            risk_score: 4,
            dosafe_risk_score: 4,
            review_risk_score: 4,
            review_risk_breakdown: { total_reviews: 12 },
          },
        },
        {
          id: 'off-watch8-44-lte',
          platform: 'cellphones',
          title: 'Đồng hồ thông minh Samsung Galaxy Watch8 LTE 44mm',
          price_current: 6_490_000,
          price_original: 7_490_000,
          currency: 'VND',
          stock: 4,
          availability: 'in_stock',
          observed_at: recentCrawlIso,
          url: 'https://cellphones.com.vn/samsung-galaxy-watch-8-44mm-lte.html',
          merchant: {
            id: 'm-cps',
            name: 'CellphoneS Official',
            platform: 'cellphones',
            is_official: true,
            risk_score: 5,
            dosafe_risk_score: 5,
            review_risk_score: 5,
            review_risk_breakdown: { total_reviews: 18 },
          },
        },
        {
          id: 'off-watch8-44-esim',
          platform: 'fptshop',
          title: 'Samsung Galaxy Watch8 44mm eSIM 4G',
          price_current: 6_590_000,
          price_original: 7_490_000,
          currency: 'VND',
          stock: 3,
          availability: 'in_stock',
          observed_at: recentCrawlIso,
          url: 'https://fptshop.com.vn/dong-ho-thong-minh/samsung-galaxy-watch8-44mm-esim',
          merchant: {
            id: 'm-fpt',
            name: 'FPT Shop',
            platform: 'fptshop',
            is_official: true,
            risk_score: 5,
            dosafe_risk_score: 5,
            review_risk_score: 5,
            review_risk_breakdown: { total_reviews: 11 },
          },
        },
      ],
      'prod-apple-watch-11-46': [
        {
          id: 'off-aw11-46',
          platform: 'topzone',
          title: 'Apple Watch Series 11 46mm GPS Viền nhôm',
          price_current: 11_490_000,
          price_original: 11_990_000,
          currency: 'VND',
          stock: 5,
          availability: 'in_stock',
          observed_at: recentCrawlIso,
          url: 'https://www.topzone.vn/apple-watch/apple-watch-series-11-46mm',
          merchant: {
            id: 'm-tz',
            name: 'TopZone',
            platform: 'topzone',
            is_official: true,
            risk_score: 4,
            dosafe_risk_score: 4,
            review_risk_score: 4,
            review_risk_breakdown: { total_reviews: 9 },
          },
        },
      ],
      'prod-tab-s10-fe': [],
      'prod-a56': [],
    };

    // Simulate Postgres search_master_products raw ILIKE '%<search>%' without pre-tokenization.
    const readers = {
      nowIso: () => new Date(nowMs).toISOString(),
      getCachedMasterProducts: async (params: {
        categorySlug?: string;
        search?: string;
        limit?: number;
      }) => {
        const q = (params.search ?? '').trim().toLowerCase();
        return catalog
          .filter((item) => {
            if (
              params.categorySlug &&
              params.categorySlug !== 'all' &&
              item.metadata.category_slug !== params.categorySlug
            ) {
              return false;
            }
            if (!q) return true;
            return `${item.brand} ${item.name} ${item.model}`
              .toLowerCase()
              .includes(q);
          })
          .slice(0, params.limit ?? 10) as never;
      },
      getCachedMasterProductOffers: async (id: string) =>
        (offersByProductId[id] ?? []) as never,
    } as unknown as McpDataReaders;

    const limiter = new BoundedSlidingWindowRateLimiter({
      maxRequests: 100,
      windowMs: 60_000,
    });
    const auditLimiter = new BoundedSlidingWindowRateLimiter({
      maxRequests: 100,
      windowMs: 60_000,
    });

    const callSearch = async (query: string, category = 'all') => {
      const res = await handleMcpHttpPost(
        makeMcpPostRequest({
          jsonrpc: '2.0',
          id: `search-${query}`,
          method: 'tools/call',
          params: {
            name: 'search_verified_catalog',
            arguments: { query, category, limit: 5 },
          },
        }),
        { readers, rateLimiter: limiter, auditUrlRateLimiter: auditLimiter }
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        result: {
          structuredContent: {
            ok: boolean;
            items: Array<{
              slug: string;
              verified_min_price_vnd: number | null;
              verified_max_price_vnd: number | null;
              in_stock_offer_count: number;
              price_observed_at: string | null;
            }>;
          };
        };
      };
      assert.equal(body.result.structuredContent.ok, true);
      return {
        freshnessHeader: res.headers.get(DATA_FRESHNESS_HEADER),
        items: body.result.structuredContent.items,
      };
    };

    const budsSearch = await callSearch('Samsung Galaxy Buds 3 Pro', 'earbuds');
    assert.equal(budsSearch.items.length, 1);
    assert.equal(budsSearch.items[0]!.slug, 'samsung-galaxy-buds3-pro');
    assert.equal(budsSearch.items[0]!.verified_min_price_vnd, 3_490_000);
    assert.equal(budsSearch.freshnessHeader, recentCrawlIso);

    // Mixed parent cluster (40mm 4.79M + 44mm 5.49M + 44mm LTE 6.49M + 44mm eSIM 6.59M):
    // 44mm query scopes offers strictly to 44mm non-cellular (floor = 5.49M, max = 5.49M, count = 1).
    const watch44Search = await callSearch(
      'Samsung Galaxy Watch 8 44mm',
      'smartwatches'
    );
    assert.equal(watch44Search.items.length, 1);
    assert.equal(watch44Search.items[0]!.slug, 'samsung-galaxy-watch8-32gb');
    assert.equal(watch44Search.items[0]!.verified_min_price_vnd, 5_490_000);
    assert.equal(watch44Search.items[0]!.verified_max_price_vnd, 5_490_000);
    assert.equal(watch44Search.items[0]!.in_stock_offer_count, 1);

    // Explicit non-cellular "GPS" or "Bluetooth" qualifiers still resolve the parent Watch8 44mm cluster.
    const watch44GpsSearch = await callSearch(
      'Samsung Galaxy Watch 8 44mm GPS',
      'smartwatches'
    );
    assert.equal(watch44GpsSearch.items.length, 1);
    assert.equal(watch44GpsSearch.items[0]!.verified_min_price_vnd, 5_490_000);

    // 40mm query on the same mixed parent cluster scopes strictly to the 40mm offer (4.79M).
    const watch40Search = await callSearch(
      'Samsung Galaxy Watch 8 40mm',
      'smartwatches'
    );
    assert.equal(watch40Search.items.length, 1);
    assert.equal(watch40Search.items[0]!.verified_min_price_vnd, 4_790_000);
    assert.equal(watch40Search.items[0]!.in_stock_offer_count, 1);

    // 42mm must NOT false-match when only 40mm and 44mm offers exist, and empty response emits X-Rate-Data-Freshness: unknown.
    const watch42Search = await callSearch(
      'Samsung Galaxy Watch 8 42mm',
      'smartwatches'
    );
    assert.deepEqual(watch42Search.items, []);
    assert.equal(watch42Search.freshnessHeader, DATA_FRESHNESS_UNKNOWN);

    // Apple Watch Series 11 42mm GPS must NOT false-match 46mm GPS.
    const appleWatch42Search = await callSearch(
      'Apple Watch Series 11 42mm GPS',
      'smartwatches'
    );
    assert.deepEqual(appleWatch42Search.items, []);

    const tabSearch = await callSearch('Samsung Galaxy TabS10 FE', 'tablets');
    assert.equal(tabSearch.items.length, 1);
    assert.equal(tabSearch.items[0]!.slug, 'samsung-galaxy-tab-s10-fe-128gb');

    const a56Search = await callSearch('Samsung Galaxy A 56', 'smartphones');
    assert.equal(a56Search.items.length, 1);
    assert.equal(a56Search.items[0]!.slug, 'samsung-galaxy-a56-5g-128gb');
  });

  test('get_22_store_offers_and_price_truth, audit_listing_url, and calculate_effective_price resolve per-offer freshness without parent or sibling leaks', async () => {
    const nowMs = Date.now();
    const snapshotIso = new Date(nowMs).toISOString();
    const newestUpdatedIso = new Date(nowMs - 1 * 3_600_000).toISOString();
    const freshCrawlIso = new Date(nowMs - 2 * 3_600_000).toISOString();
    const productUpdatedIso = new Date(nowMs - 4 * 3_600_000).toISOString();
    const olderPriceHistoryIso = new Date(nowMs - 72 * 3_600_000).toISOString();
    const newerPriceHistoryIso = new Date(nowMs - 30 * 60_000).toISOString();

    const phoneMaster = {
      id: 'prod-iphone-16-128',
      slug: 'apple-iphone-16-128gb',
      name: 'Apple iPhone 16 128GB',
      brand: 'Apple',
      model: 'iPhone 16',
      model_key: modelSlug('apple-iphone-16'),
      status: 'published',
      min_price: 19_490_000,
      max_price: 21_990_000,
      merchant_count: 4,
      rating_score: 4.8,
      authentic_review_count: 42,
      updated_at: productUpdatedIso,
      metadata: { category_slug: 'smartphones' },
      specifications: { category_slug: 'smartphones' },
      key_specs: {},
    };

    const offers = [
      // Offer 1: unchanged price re-crawled 2h ago while last price_history change was 72h ago.
      {
        id: 'off-recrawled',
        platform: 'cellphones',
        title: 'Apple iPhone 16 128GB Chính hãng VN/A',
        price_current: 19_490_000,
        price_original: 22_990_000,
        currency: 'VND',
        stock: 8,
        availability: 'in_stock',
        observed_at: freshCrawlIso,
        url: 'https://cellphones.com.vn/iphone-16.html',
        merchant: {
          id: 'm-cps',
          name: 'CellphoneS Official',
          platform: 'cellphones',
          is_official: true,
          risk_score: 5,
          dosafe_risk_score: 5,
          review_risk_score: 5,
          review_risk_breakdown: { total_reviews: 20 },
        },
      },
      // Offer 2: explicit updated_at (1h ago) newer than last_crawled_at (4h ago).
      {
        id: 'off-updated',
        platform: 'fptshop',
        title: 'Apple iPhone 16 128GB VN/A',
        price_current: 19_790_000,
        price_original: 22_990_000,
        currency: 'VND',
        stock: 5,
        availability: 'in_stock',
        last_crawled_at: productUpdatedIso,
        updated_at: newestUpdatedIso,
        url: 'https://fptshop.com.vn/dien-thoai/iphone-16',
        merchant: {
          id: 'm-fpt',
          name: 'FPT Shop',
          platform: 'fptshop',
          is_official: true,
          risk_score: 5,
          dosafe_risk_score: 5,
          review_risk_score: 5,
          review_risk_breakdown: { total_reviews: 15 },
        },
      },
      // Offer 3: price_history recorded_at (30m ago) newer than observed_at (2h ago).
      {
        id: 'off-price-changed',
        platform: 'tgdd',
        title: 'Điện thoại iPhone 16 128GB',
        price_current: 19_990_000,
        price_original: 22_990_000,
        currency: 'VND',
        stock: 12,
        availability: 'in_stock',
        observed_at: freshCrawlIso,
        url: 'https://www.thegioididong.com/dtdd/iphone-16',
        merchant: {
          id: 'm-tgdd',
          name: 'The Gioi Di Dong',
          platform: 'tgdd',
          is_official: true,
          risk_score: 4,
          dosafe_risk_score: 4,
          review_risk_score: 4,
          review_risk_breakdown: { total_reviews: 30 },
        },
      },
      // Offer 4: unverified listing (missing all offer timestamps and no price_history).
      {
        id: 'off-unverified',
        platform: 'shopee',
        title: 'Apple iPhone 16 128GB Mall',
        price_current: 20_490_000,
        price_original: 22_990_000,
        currency: 'VND',
        stock: 3,
        availability: 'in_stock',
        url: 'https://shopee.vn/product/88201679/41650004',
        merchant: {
          id: 'm-shopee',
          name: 'Apple Flagship Mall',
          platform: 'shopee',
          is_official: true,
          risk_score: 6,
          dosafe_risk_score: 6,
          review_risk_score: 0,
          review_risk_breakdown: {},
        },
      },
    ];

    const limiter = new BoundedSlidingWindowRateLimiter({
      maxRequests: 100,
      windowMs: 60_000,
    });
    const auditLimiter = new BoundedSlidingWindowRateLimiter({
      maxRequests: 100,
      windowMs: 60_000,
    });

    const baseReaders = {
      nowIso: () => snapshotIso,
      resolveCompareTokenTarget: async () => null,
      getCachedMasterProductBySlug: async (slug: string) =>
        slug === phoneMaster.slug ? (phoneMaster as never) : null,
      getCachedMasterProductOffers: async () => offers as never,
      getCachedMasterProductReviews: async () => [],
      getCachedMasterProductReviewSummary: async () => ({
        total_analyzed: 10,
        authentic_pct: 90,
        suspicious_pct: 5,
        fake_pct: 5,
        pros: ['Clean OLED screen'],
        cons: ['60Hz refresh rate'],
        ai_summary: 'Verified buyer consensus.',
      }),
      getCachedMasterProductPriceHistory: async () => ({
        lowestEverPrice: 19_290_000,
        lowestEverDate: olderPriceHistoryIso,
        highestEverPrice: 22_990_000,
        fakeDiscountCount: 0,
        genuineDealCount: 2,
        byOffer: {},
        points: [
          {
            id: 101,
            product_id: 'off-recrawled',
            recorded_at: olderPriceHistoryIso,
            price: 19_490_000,
          },
          {
            id: 102,
            product_id: 'off-price-changed',
            recorded_at: newerPriceHistoryIso,
            price: 19_990_000,
          },
          // Synthetic live_listing point (id < 0) must always be ignored!
          {
            id: -1,
            source: 'live_listing',
            product_id: 'off-unverified',
            recorded_at: snapshotIso,
            price: 20_490_000,
          },
        ],
      }),
      getCachedInspectProductOrShopUrl: async (rawQuery: string) => ({
        query: rawQuery,
        matchedType: 'product_listing',
        parsedUrl: {
          platform: 'shopee',
          canonicalUrl: 'https://shopee.vn/product/88201679/41650004',
        },
        masterProduct: phoneMaster,
        matchedOffer: offers[3], // off-unverified
        merchantProfile: null,
        allOffers: offers,
        discountAnalysis: null,
        priceHistory: {
          points: [
            {
              id: 101,
              product_id: 'off-recrawled',
              recorded_at: olderPriceHistoryIso,
              price: 19_490_000,
            },
          ],
          byOffer: {},
        },
        reviewSummary: null,
        suggestions: [],
      }),
    } as unknown as McpDataReaders;

    // 1. Mixed offers with newer price_history on off-price-changed (30m ago).
    const offersRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'offers-mixed',
        method: 'tools/call',
        params: {
          name: 'get_22_store_offers_and_price_truth',
          arguments: { slug: phoneMaster.slug, limit: 10 },
        },
      }),
      {
        readers: baseReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    assert.equal(offersRes.status, 200);
    assert.equal(
      offersRes.headers.get(DATA_FRESHNESS_HEADER),
      newerPriceHistoryIso
    );
    const offersBody = (await offersRes.json()) as {
      result: {
        structuredContent: {
          ok: boolean;
          observed_at: string;
          price_observed_at: string | null;
          freshness_source: string;
          offers: Array<{
            id: string;
            price_observed_at: string | null;
            observed_at: string | null;
          }>;
        };
      };
    };
    const sc = offersBody.result.structuredContent;
    assert.equal(sc.ok, true);
    assert.equal(sc.observed_at, productUpdatedIso);
    assert.equal(sc.price_observed_at, newerPriceHistoryIso);
    assert.equal(sc.freshness_source, 'price_history');

    const byId = new Map(sc.offers.map((o) => [o.id, o]));
    assert.equal(byId.get('off-recrawled')?.price_observed_at, freshCrawlIso);
    assert.equal(byId.get('off-recrawled')?.observed_at, freshCrawlIso);
    assert.equal(byId.get('off-updated')?.price_observed_at, newestUpdatedIso);
    assert.equal(byId.get('off-updated')?.observed_at, newestUpdatedIso);
    assert.equal(
      byId.get('off-price-changed')?.price_observed_at,
      newerPriceHistoryIso
    );
    // Unverified offer must NEVER inherit parent product.updated_at or sibling timestamps!
    assert.equal(byId.get('off-unverified')?.price_observed_at, null);
    assert.equal(byId.get('off-unverified')?.observed_at, null);

    // 2. When unchanged-price re-crawls are newer than all price_history points, freshness_source is 'offer_verification'.
    const recrawlOnlyReaders = {
      ...baseReaders,
      getCachedMasterProductOffers: async () =>
        [offers[0]!, offers[1]!] as never,
      getCachedMasterProductPriceHistory: async () => ({
        lowestEverPrice: 19_290_000,
        lowestEverDate: olderPriceHistoryIso,
        highestEverPrice: 22_990_000,
        fakeDiscountCount: 0,
        genuineDealCount: 1,
        byOffer: {},
        points: [
          {
            id: 101,
            product_id: 'off-recrawled',
            recorded_at: olderPriceHistoryIso,
            price: 19_490_000,
          },
        ],
      }),
    } as unknown as McpDataReaders;

    const recrawlRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'offers-recrawl',
        method: 'tools/call',
        params: {
          name: 'get_22_store_offers_and_price_truth',
          arguments: { slug: phoneMaster.slug, limit: 10 },
        },
      }),
      {
        readers: recrawlOnlyReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    assert.equal(
      recrawlRes.headers.get(DATA_FRESHNESS_HEADER),
      newestUpdatedIso
    );
    const recrawlBody = (await recrawlRes.json()) as {
      result: {
        structuredContent: {
          price_observed_at: string | null;
          freshness_source: string;
        };
      };
    };
    assert.equal(
      recrawlBody.result.structuredContent.price_observed_at,
      newestUpdatedIso
    );
    assert.equal(
      recrawlBody.result.structuredContent.freshness_source,
      'offer_verification'
    );

    // 3. Missing product.updated_at AND only unverified offers -> null price_observed_at and X-Rate-Data-Freshness: unknown.
    const unverifiedProduct = {
      ...phoneMaster,
      updated_at: undefined,
    };
    const unverifiedReaders = {
      ...baseReaders,
      getCachedMasterProductBySlug: async () => unverifiedProduct as never,
      getCachedMasterProductOffers: async () => [offers[3]!] as never,
      getCachedMasterProductPriceHistory: async () => ({
        points: [],
        byOffer: {},
      }),
    } as unknown as McpDataReaders;

    const unverifiedRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'offers-unverified',
        method: 'tools/call',
        params: {
          name: 'get_22_store_offers_and_price_truth',
          arguments: { slug: phoneMaster.slug, limit: 10 },
        },
      }),
      {
        readers: unverifiedReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    assert.equal(unverifiedRes.status, 200);
    assert.equal(
      unverifiedRes.headers.get(DATA_FRESHNESS_HEADER),
      DATA_FRESHNESS_UNKNOWN
    );
    const unverifiedBody = (await unverifiedRes.json()) as {
      result: {
        structuredContent: {
          price_observed_at: string | null;
          freshness_source: string;
          offers: Array<{
            id: string;
            price_observed_at: string | null;
            observed_at: string | null;
          }>;
        };
      };
    };
    assert.equal(
      unverifiedBody.result.structuredContent.price_observed_at,
      null
    );
    assert.equal(
      unverifiedBody.result.structuredContent.freshness_source,
      'cache_snapshot'
    );
    assert.equal(
      unverifiedBody.result.structuredContent.offers[0]?.price_observed_at,
      null
    );
    assert.equal(
      unverifiedBody.result.structuredContent.offers[0]?.observed_at,
      null
    );
    assert.equal(
      extractMcpPayloadFreshness(unverifiedBody.result.structuredContent),
      DATA_FRESHNESS_UNKNOWN
    );

    // 4. audit_listing_url and calculate_effective_price do not copy parent product.updated_at onto unverified offers.
    const auditRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'audit-offer-freshness',
        method: 'tools/call',
        params: {
          name: 'audit_listing_url',
          arguments: {
            url: 'https://shopee.vn/product/88201679/41650004',
            observedPriceVnd: 20_490_000,
          },
        },
      }),
      {
        readers: baseReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const auditBody = (await auditRes.json()) as {
      result: {
        structuredContent: {
          matched_offer: {
            id: string;
            price_observed_at: string | null;
            observed_at: string | null;
          };
          top_competing_offers: Array<{
            id: string;
            price_observed_at: string | null;
            observed_at: string | null;
          }>;
        };
      };
    };
    assert.equal(
      auditBody.result.structuredContent.matched_offer.id,
      'off-unverified'
    );
    assert.equal(
      auditBody.result.structuredContent.matched_offer.price_observed_at,
      null
    );
    const competingMap = new Map(
      auditBody.result.structuredContent.top_competing_offers.map((o) => [
        o.id,
        o,
      ])
    );
    assert.equal(
      competingMap.get('off-recrawled')?.price_observed_at,
      freshCrawlIso
    );
    assert.equal(competingMap.get('off-unverified')?.price_observed_at, null);

    const effRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'eff-offer-freshness',
        method: 'tools/call',
        params: {
          name: 'calculate_effective_price',
          arguments: { slug: phoneMaster.slug },
        },
      }),
      {
        readers: baseReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    const effBody = (await effRes.json()) as {
      result: {
        structuredContent: {
          price_observed_at: string | null;
          freshness_source: string;
          best_plausible_offer: {
            id: string;
            price_observed_at: string | null;
            observed_at: string | null;
          } | null;
        };
      };
    };
    assert.equal(effRes.headers.get(DATA_FRESHNESS_HEADER), freshCrawlIso);
    assert.equal(
      effBody.result.structuredContent.price_observed_at,
      freshCrawlIso
    );
    assert.equal(
      effBody.result.structuredContent.freshness_source,
      'offer_verification'
    );
    assert.equal(
      effBody.result.structuredContent.best_plausible_offer?.id,
      'off-recrawled'
    );
    assert.equal(
      effBody.result.structuredContent.best_plausible_offer?.price_observed_at,
      freshCrawlIso
    );

    // 5. Stale last_crawled_at (>30 days old) with missing observed_at is excluded across MCP and effective-price selection.
    const staleLastCrawledIso = new Date(
      nowMs - 45 * 24 * 3_600_000
    ).toISOString();
    const staleOnlyLastCrawledOffer = {
      id: 'off-stale-last-crawled',
      platform: 'shopee',
      title: 'Apple iPhone 16 128GB Mall',
      price_current: 17_000_000,
      availability: 'in_stock' as const,
      last_crawled_at: staleLastCrawledIso,
      merchant: {
        id: 'm-stale',
        name: 'Stale Shop',
        platform: 'shopee',
        is_official: true,
        risk_score: 5,
      },
    };
    const effSelection = selectEffectivePriceBaseOffers(
      [staleOnlyLastCrawledOffer, offers[0]! as never],
      19_490_000
    );
    assert.equal(effSelection.bestPlausibleOffer?.offer.id, 'off-recrawled');
    assert.equal(effSelection.bestPlausiblePriceVnd, 19_490_000);

    // 6. Unverified audit_listing_url (sold-out matched_offer, no competing offers, no product.updated_at) emits X-Rate-Data-Freshness: unknown.
    const soldOutAuditReaders = {
      ...unverifiedReaders,
      getCachedInspectProductOrShopUrl: async (rawQuery: string) => ({
        query: rawQuery,
        matchedType: 'product_listing',
        parsedUrl: {
          platform: 'shopee',
          canonicalUrl: 'https://shopee.vn/product/88201679/41650004',
        },
        masterProduct: unverifiedProduct,
        matchedOffer: {
          ...offers[0]!,
          availability: 'out_of_stock',
        },
        merchantProfile: null,
        allOffers: [],
        discountAnalysis: null,
        priceHistory: { points: [], byOffer: {} },
        reviewSummary: null,
        suggestions: [],
      }),
    } as unknown as McpDataReaders;
    const soldOutAuditRes = await handleMcpHttpPost(
      makeMcpPostRequest({
        jsonrpc: '2.0',
        id: 'audit-sold-out-unverified',
        method: 'tools/call',
        params: {
          name: 'audit_listing_url',
          arguments: {
            url: 'https://shopee.vn/product/88201679/41650004',
          },
        },
      }),
      {
        readers: soldOutAuditReaders,
        rateLimiter: limiter,
        auditUrlRateLimiter: auditLimiter,
      }
    );
    assert.equal(
      soldOutAuditRes.headers.get(DATA_FRESHNESS_HEADER),
      DATA_FRESHNESS_UNKNOWN
    );
  });
});
